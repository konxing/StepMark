import {
  constrainRateProposal,
  personalHabitTrainingThrough,
  preparePersonalHabitFit,
  resolveShrinkagePrior,
  type AdaptationVerdict,
  type EvidenceWeightClass,
  type HabitRateKey,
  type HabitRateProposal,
  type HabitStateParameters,
  type HabitTrainingSummary,
  type ShrinkageLayer
} from "@stepmark/core";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { ApiError } from "./security";
import { QUANT_MODELS } from "./quant-models";
import { loadSourcedHabitObservations } from "./quant-snapshots";
import {
  planHabitFitPersistence,
  writeHabitFit,
  type HabitFitAiStatus,
  type HabitFitDecision
} from "./habit-model-fit-persistence";

export type { HabitRateProposal } from "@stepmark/core";
export type { HabitFitAiStatus, HabitFitDecision } from "./habit-model-fit-persistence";

export type HabitModelFitResult = {
  source: "ai" | "math";
  aiStatus: HabitFitAiStatus;
  decision: HabitFitDecision;
  reason: string;
  scoredDays: number;
  applied: boolean;
  changedKeys: string[];
};

type HabitFitInput = { userId: string; habitId: string };
type ProposeRates = (
  summary: HabitTrainingSummary
) => Promise<HabitRateProposal | null | undefined>;
type AdaptRunner = (summary: HabitTrainingSummary) => Promise<{
  rates: HabitRateProposal;
  verdict: AdaptationVerdict;
  modelId: string;
  promptVersion: string;
  durationMs: number;
}>;
export type FitProposer = ProposeRates | { adapt: AdaptRunner };
type ReadClient = Pick<
  Prisma.TransactionClient,
  "habit" | "habitReflection" | "personalModelParameter" | "modelValidationRun"
>;
/** Parameters and prior windows belong to one exact model version, not its code alone. */
type ModelRef = { code: string; version: string };
export type HabitLayerRecord = {
  mean: number;
  sd: number;
  weights: Record<ShrinkageLayer, number>;
  source: ShrinkageLayer;
};
const RATE_KEYS: readonly HabitRateKey[] = ["alpha", "beta", "rho"];
/** Conservative registry-level uncertainty for the three fitted rates. */
const GLOBAL_RATE_SD: Record<HabitRateKey, number> = { alpha: 0.15, beta: 0.15, rho: 0.15 };

async function readInputs(db: ReadClient, input: HabitFitInput, model: ModelRef) {
  const [owned, sourced, active, userEstimates, previous] = await Promise.all([
    db.habit.findFirst({
      where: { id: input.habitId, userId: input.userId, archivedAt: null },
      select: { id: true }
    }),
    loadSourcedHabitObservations(db, input.userId, input.habitId, 500),
    db.personalModelParameter.findMany({
      where: {
        userId: input.userId,
        scopeType: "habit",
        scopeId: input.habitId,
        status: "ACTIVE",
        modelVersion: model
      },
      orderBy: [{ parameterKey: "asc" }, { id: "asc" }],
      select: { id: true, parameterKey: true, value: true, posteriorSd: true, evidenceCount: true }
    }),
    db.personalModelParameter.findMany({
      where: {
        userId: input.userId,
        scopeType: "habit",
        scopeId: { not: input.habitId },
        status: "ACTIVE",
        modelVersion: model,
        parameterKey: { in: ["alpha", "beta", "rho"] }
      },
      orderBy: [{ parameterKey: "asc" }, { id: "asc" }],
      select: {
        parameterKey: true,
        value: true,
        posteriorSd: true,
        evidenceCount: true,
        createdAt: true
      }
    }),
    db.modelValidationRun.findFirst({
      where: {
        userId: input.userId,
        subjectType: "habit",
        subjectId: input.habitId,
        candidateModelVersion: model,
        testThrough: { not: null },
        NOT: { reason: { startsWith: "shadow_chat_coded:" } }
      },
      // Tie-break identical windows so the optimistic re-read stays deterministic.
      orderBy: [{ testThrough: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      select: { id: true, testThrough: true }
    })
  ]);
  if (!owned) throw new ApiError(404, "NOT_FOUND");
  return {
    observations: sourced.self_rating,
    chatObservations: sourced.chat_coded,
    active,
    userEstimates,
    previous
  };
}

/** Builds the three-level prior used for both the grid prior and new habits. */
function buildLayers(
  inputs: Awaited<ReturnType<typeof readInputs>>,
  prior: HabitStateParameters,
  trainingThrough: number | null,
  weight: EvidenceWeightClass = "balanced",
  maxLayer: ShrinkageLayer = "subject"
) {
  const layers = {} as Record<HabitRateKey, HabitLayerRecord>;
  const fitPrior = { ...prior };
  for (const key of RATE_KEYS) {
    const userEstimates = inputs.userEstimates
      .filter(
        (row) =>
          maxLayer !== "global" &&
          row.parameterKey === key &&
          (row.posteriorSd ?? 0) > 0 &&
          trainingThrough !== null &&
          row.createdAt.getTime() <= trainingThrough
      )
      .map((row) => ({ mean: row.value, sd: row.posteriorSd!, count: row.evidenceCount }));
    const active = inputs.active.find((row) => row.parameterKey === key);
    const subjectEstimate =
      maxLayer === "subject" && active && (active.posteriorSd ?? 0) > 0
        ? { mean: active.value, sd: active.posteriorSd!, count: active.evidenceCount }
        : null;
    const layer = resolveShrinkagePrior({
      globalPrior: { mean: prior[key], sd: GLOBAL_RATE_SD[key] },
      userEstimates,
      subjectEstimate,
      evidenceWeight: weight
    });
    layers[key] = layer;
    fitPrior[key] = layer.mean;
  }
  return { layers, fitPrior };
}

export async function runHabitModelFit(
  db: PrismaClient,
  input: HabitFitInput,
  proposer?: FitProposer
): Promise<HabitModelFitResult> {
  const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  const baseline = QUANT_MODELS.find((model) => model.code === "habit-evidence-baseline-v1");
  if (!definition || !baseline) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const model: ModelRef = { code: definition.code, version: definition.version };

  const initial = await readInputs(db, input, model);
  const prior = definition.config as unknown as HabitStateParameters;
  const testedThrough = initial.previous?.testThrough?.getTime() ?? null;
  const trainingThrough = personalHabitTrainingThrough(initial.observations, testedThrough);
  const initialLayers = buildLayers(initial, prior, trainingThrough);
  // The incumbent must match the parameters the running shadow actually uses.
  const incumbent = { ...prior };
  for (const row of initial.active) {
    if (row.parameterKey === "alpha" || row.parameterKey === "beta" || row.parameterKey === "rho") {
      incumbent[row.parameterKey] = row.value;
    }
  }
  const prepared = preparePersonalHabitFit(initial.observations, initialLayers.fitPrior, {
    incumbent,
    testedThrough
  });

  let aiStatus: HabitFitAiStatus = "insufficient_evidence";
  let proposal: HabitRateProposal | undefined;
  let adaptation:
    | {
        verdict: AdaptationVerdict;
        modelId: string;
        promptVersion: string;
        durationMs: number;
      }
    | undefined;
  if (prepared.canPropose) {
    aiStatus = "unavailable";
    const proposeRates = typeof proposer === "function" ? proposer : undefined;
    const adapt = typeof proposer === "object" ? proposer.adapt : undefined;
    if (proposeRates || adapt) {
      try {
        if (adapt) {
          const training = prepared.trainingSummary();
          const outcome = await adapt(training);
          adaptation = {
            verdict: outcome.verdict,
            modelId: outcome.modelId,
            promptVersion: outcome.promptVersion,
            durationMs: outcome.durationMs
          };
          const request = outcome.verdict.request;
          if (request.refit) {
            const fine = request.strategy === "fine";
            const recalculated =
              fine || request.evidenceWeight !== "balanced" || request.priorLayer !== "subject"
                ? preparePersonalHabitFit(
                    initial.observations,
                    buildLayers(
                      initial,
                      prior,
                      trainingThrough,
                      request.evidenceWeight,
                      request.priorLayer
                    ).fitPrior,
                    { incumbent, testedThrough, fitOptions: { fineGrid: fine } }
                  ).trainingSummary().rates
                : [];
            const mathRates = Object.fromEntries(
              training.rates.map(({ key, math }) => [key, math])
            );
            const newRates = recalculated.filter(
              ({ key, math }) => Math.abs(math - (mathRates[key] ?? math)) >= 0.005
            );
            proposal = constrainRateProposal(
              {
                ...Object.fromEntries(newRates.map(({ key, math }) => [key, math])),
                ...outcome.rates
              },
              {
                targetKeys: request.targetKeys.filter((key) =>
                  training.rates.some((row) => row.key === key)
                ),
                mathRates,
                searchRadius: request.searchRadius
              }
            );
          }
        } else {
          proposal = (await proposeRates!(prepared.trainingSummary())) ?? undefined;
        }
        aiStatus = "no_change";
      } catch {
        proposal = undefined;
      }
    }
  }

  let result;
  try {
    result = prepared.evaluate(proposal);
  } catch (error) {
    if (!proposal || !(error instanceof RangeError)) throw error;
    result = prepared.evaluate();
    aiStatus = "unavailable";
  }
  if (result.source === "ai") aiStatus = "proposed";
  const plan = planHabitFitPersistence(result, incumbent);
  const persist = plan.persist;
  // Use an independent series and the registry prior for the chat-only benchmark.
  const chatPrepared = persist ? preparePersonalHabitFit(initial.chatObservations, prior) : null;
  const chatShadow = chatPrepared?.canPropose
    ? (() => {
        const shadowResult = chatPrepared.evaluate();
        const scoredDays = new Set(
          shadowResult.predictions.map((row) => Math.floor(row.atMs / 86_400_000))
        ).size;
        return scoredDays >= 8 ? { result: shadowResult, scoredDays } : null;
      })()
    : null;
  if (persist) {
    await db
      .$transaction(
        async (tx) => {
          const current = await readInputs(tx, input, model);
          if (JSON.stringify(current) !== JSON.stringify(initial)) {
            throw new ApiError(409, "FIT_INPUTS_CHANGED_RETRY");
          }
          await writeHabitFit(tx, {
            userId: input.userId,
            habitId: input.habitId,
            definition,
            baseline,
            result,
            plan: persist,
            scoredDays: plan.scoredDays,
            aiStatus,
            incumbent,
            ...(chatShadow ? { shadow: chatShadow } : {}),
            ...(adaptation ? { adaptation } : {}),
            layers: initialLayers.layers
          });
        },
        { isolationLevel: "Serializable" }
      )
      .catch((error: unknown) => {
        if ((error as { code?: string })?.code === "P2034")
          throw new ApiError(409, "FIT_INPUTS_CHANGED_RETRY");
        throw error;
      });
  }

  return {
    source: result.source,
    aiStatus,
    decision: result.validation.decision,
    reason: result.validation.reason,
    scoredDays: plan.scoredDays,
    applied: plan.persist?.applied ?? false,
    changedKeys:
      plan.persist?.changedKeys ??
      result.candidateKeys.filter(
        (key) => Math.abs(result.parameters[key] - incumbent[key]) >= 0.005
      )
  };
}
