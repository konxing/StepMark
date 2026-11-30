import { createHash } from "node:crypto";
import {
  constrainRateProposal,
  forecastHabitNextDay,
  personalHabitTrainingThrough,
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
import { prepareHabitModelFit } from "./habit-fit-engine";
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
export type FitFeedbackEntry = {
  decision: string;
  reason: string;
  testThroughMs: number;
  candidateLoss: number | null;
  incumbentLoss: number | null;
  naiveLoss: number | null;
};
/** Aggregated diagnostics from already-closed windows only; never current labels. */
export type HabitFitFeedback = { recent: FitFeedbackEntry[] };
type ProposeRates = (
  summary: HabitTrainingSummary,
  feedback?: HabitFitFeedback
) => Promise<HabitRateProposal | null | undefined>;
type AdaptRunner = (
  summary: HabitTrainingSummary,
  feedback?: HabitFitFeedback
) => Promise<{
  rates: HabitRateProposal;
  verdict: AdaptationVerdict;
  modelId: string;
  promptVersion: string;
  durationMs: number;
}>;
export type FitProposer = ProposeRates | { adapt: AdaptRunner };
/**
 * Attempt-scoped lease identity. A fit may only commit while this exact attempt
 * still owns the job; an expired or re-claimed attempt is rejected.
 * `consentScope` records whether this job may call the AI at execution time.
 */
export type FitJobFence = {
  jobId: string;
  leaseToken: string;
  attempt: number;
  consentScope?: "persistent" | "one_shot" | null;
};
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
  const [owned, sourced, active, userEstimates, previous, recentValidations] = await Promise.all([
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
        id: true,
        scopeId: true,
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
    }),
    db.modelValidationRun.findMany({
      where: {
        userId: input.userId,
        subjectType: "habit",
        subjectId: input.habitId,
        candidateModelVersion: model,
        testThrough: { not: null },
        NOT: { reason: { startsWith: "shadow_chat_coded:" } }
      },
      orderBy: [{ testThrough: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      take: 3,
      select: { id: true, testThrough: true, decision: true, reason: true, metrics: true }
    })
  ]);
  if (!owned) throw new ApiError(404, "NOT_FOUND");
  return {
    observations: sourced.self_rating,
    chatObservations: sourced.chat_coded,
    active,
    userEstimates,
    previous,
    recentValidations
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
    // One habit contributes at most once per rate: superseded or duplicated
    // history rows must not double-weight that habit in the user layer.
    const freshest = new Map<string, (typeof inputs.userEstimates)[number]>();
    for (const row of inputs.userEstimates) {
      if (
        maxLayer === "global" ||
        row.parameterKey !== key ||
        !((row.posteriorSd ?? 0) > 0) ||
        trainingThrough === null ||
        row.createdAt.getTime() > trainingThrough
      )
        continue;
      const group = row.scopeId ?? row.id;
      const current = freshest.get(group);
      if (
        !current ||
        row.createdAt.getTime() > current.createdAt.getTime() ||
        (row.createdAt.getTime() === current.createdAt.getTime() && row.id > current.id)
      )
        freshest.set(group, row);
    }
    const userEstimates = [...freshest.values()].map((row) => ({
      mean: row.value,
      sd: row.posteriorSd!,
      count: row.evidenceCount
    }));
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

function buildFitFeedback(
  rows: readonly {
    testThrough: Date | null;
    decision: string;
    reason: string;
    metrics: unknown;
  }[]
): HabitFitFeedback | undefined {
  if (!rows.length) return undefined;
  const lossOf = (metrics: unknown, path: readonly string[]): number | null => {
    let current: unknown = metrics;
    for (const key of path) {
      if (!current || typeof current !== "object") return null;
      current = (current as Record<string, unknown>)[key];
    }
    return typeof current === "number" && Number.isFinite(current) ? current : null;
  };
  return {
    recent: rows.map((row) => ({
      decision: row.decision,
      reason: row.reason.slice(0, 80),
      testThroughMs: row.testThrough?.getTime() ?? 0,
      candidateLoss: lossOf(row.metrics, ["candidate", "ordinalLogLoss"]),
      incumbentLoss: lossOf(row.metrics, ["baselines", "incumbent", "ordinalLogLoss"]),
      naiveLoss: lossOf(row.metrics, ["baselines", "last", "ordinalLogLoss"])
    }))
  };
}

export async function runHabitModelFit(
  db: PrismaClient,
  input: HabitFitInput,
  proposer?: FitProposer,
  fence?: FitJobFence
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
  const prepared = prepareHabitModelFit(initial.observations, initialLayers.fitPrior, {
    incumbent,
    testedThrough
  });

  let aiStatus: HabitFitAiStatus = "insufficient_evidence";
  let proposal: HabitRateProposal | undefined;
  let aiFailure: { errorCode: "timeout" | "error"; durationMs: number } | null = null;
  // Layers actually used by the candidate that is evaluated and persisted, not
  // merely the initial math layers, so AI prior/weight requests stay auditable.
  let usedLayers = initialLayers.layers;
  let usedFitPrior = initialLayers.fitPrior;
  let adaptation:
    | {
        verdict: AdaptationVerdict;
        modelId: string;
        promptVersion: string;
        durationMs: number;
        requestedRates: HabitRateProposal;
        candidateModelStatus: "requested_current" | "unsupported_not_executed" | null;
      }
    | undefined;
  if (prepared.canPropose) {
    aiStatus = "unavailable";
    const feedback = buildFitFeedback(initial.recentValidations);
    const proposeRates = typeof proposer === "function" ? proposer : undefined;
    const adapt = typeof proposer === "object" ? proposer.adapt : undefined;
    if (proposeRates || adapt) {
      const aiStartedAt = Date.now();
      try {
        if (adapt) {
          const training = prepared.trainingSummary();
          const outcome = await adapt(training, feedback);
          const request = outcome.verdict.request;
          adaptation = {
            verdict: outcome.verdict,
            modelId: outcome.modelId,
            promptVersion: outcome.promptVersion,
            durationMs: outcome.durationMs,
            requestedRates: outcome.rates,
            // Only the model this fitter can actually evaluate is executable.
            candidateModelStatus:
              request.candidateModelCode === null || request.candidateModelCode === undefined
                ? null
                : request.candidateModelCode === definition.code
                  ? "requested_current"
                  : "unsupported_not_executed"
          };
          if (request.refit) {
            const fine = request.strategy === "fine";
            const recalculate =
              fine || request.evidenceWeight !== "balanced" || request.priorLayer !== "subject";
            if (recalculate) {
              const adjusted = buildLayers(
                initial,
                prior,
                trainingThrough,
                request.evidenceWeight,
                request.priorLayer
              );
              usedLayers = adjusted.layers;
              usedFitPrior = adjusted.fitPrior;
            }
            const recalculated = recalculate
              ? prepareHabitModelFit(initial.observations, usedFitPrior, {
                  incumbent,
                  testedThrough,
                  fitOptions: { fineGrid: fine }
                }).trainingSummary().rates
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
          proposal = (await proposeRates!(prepared.trainingSummary(), feedback)) ?? undefined;
        }
        aiStatus = "no_change";
      } catch (error) {
        // A failed or timed-out proposal is bounded audit evidence, never raw error text.
        const failureCode = (error as { code?: string })?.code;
        const failureName = (error as { name?: string })?.name;
        aiFailure = {
          errorCode:
            failureCode === "ETIMEDOUT" ||
            failureCode === "ECONNABORTED" ||
            failureCode === "ABORT_ERR" ||
            failureName === "AbortError" ||
            failureName === "TimeoutError"
              ? "timeout"
              : "error",
          durationMs: Math.max(0, Math.min(600_000, Math.round(Date.now() - aiStartedAt)))
        };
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
  const chatPrepared = persist ? prepareHabitModelFit(initial.chatObservations, prior) : null;
  const chatShadow = chatPrepared?.canPropose
    ? (() => {
        const shadowResult = chatPrepared.evaluate();
        const scoredDays = new Set(
          shadowResult.predictions.map((row) => Math.floor(row.atMs / 86_400_000))
        ).size;
        return scoredDays >= 8 ? { result: shadowResult, scoredDays } : null;
      })()
    : null;
  const resultSummary: HabitModelFitResult = {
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
  const inputHash = createHash("sha256")
    .update(
      JSON.stringify({
        rates: prepared.trainingSummary().rates,
        incumbent,
        testedThrough
      })
    )
    .digest("hex");
  const adaptationRecord = adaptation
    ? {
        ...adaptation,
        ...(fence ? { jobId: fence.jobId, attempt: fence.attempt } : {}),
        inputHash
      }
    : undefined;
  // Forward forecasts are recorded only for parameters that actually go live,
  // and only from observations available now (never the scored holdout labels).
  const prediction =
    persist?.applied && initial.observations.length
      ? forecastHabitNextDay(
          initial.observations,
          result.parameters,
          Math.max(...initial.observations.map((row) => row.atMs)) + 1
        )
      : null;

  if (persist || fence) {
    await db
      .$transaction(
        async (tx) => {
          // The attempt that owns the lease may commit; an expired or re-claimed
          // attempt is rejected before any parameter write.
          if (fence) {
            const leased = await tx.modelFitJob.findFirst({
              where: {
                id: fence.jobId,
                userId: input.userId,
                status: "CLAIMED",
                leaseToken: fence.leaseToken,
                attempts: fence.attempt,
                claimExpiresAt: { gt: new Date() },
                cancelRequestedAt: null
              },
              select: { id: true }
            });
            if (!leased) throw new ApiError(409, "JOB_LEASE_LOST");
          }
          if (persist) {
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
              ...(adaptationRecord ? { adaptation: adaptationRecord } : {}),
              ...(prediction ? { prediction } : {}),
              layers: usedLayers
            });
          }
          if (fence) {
            await tx.modelFitJob.updateMany({
              where: {
                id: fence.jobId,
                status: "CLAIMED",
                leaseToken: fence.leaseToken,
                attempts: fence.attempt
              },
              data: {
                status: "DONE",
                claimExpiresAt: null,
                leaseToken: null,
                lastError: null,
                result: resultSummary as unknown as Prisma.InputJsonValue
              }
            });
          }
        },
        { isolationLevel: "Serializable" }
      )
      .catch((error: unknown) => {
        if ((error as { code?: string })?.code === "P2034")
          throw new ApiError(409, "FIT_INPUTS_CHANGED_RETRY");
        throw error;
      });
  }

  if (aiFailure) {
    await db.modelFitProposal.create({
      data: {
        userId: input.userId,
        jobId: fence?.jobId ?? null,
        subjectType: "habit",
        subjectId: input.habitId,
        aiModelId: "unavailable",
        promptVersion: "unknown",
        request: {
          errorCode: aiFailure.errorCode,
          attempt: fence?.attempt ?? null,
          inputHash: null,
          filteredReasons: []
        } as unknown as Prisma.InputJsonValue,
        outcome: {
          accepted: false,
          decision: "INCONCLUSIVE",
          reason: "ai_proposal_failed"
        } as unknown as Prisma.InputJsonValue,
        accepted: false,
        durationMs: aiFailure.durationMs
      }
    });
  }

  return resultSummary;
}
