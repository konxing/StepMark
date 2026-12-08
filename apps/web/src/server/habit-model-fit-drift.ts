import type { PrismaClient } from "@/generated/prisma/client";
import type { HabitStateParameters } from "@stepmark/core";
import { prepareHabitModelFit } from "./habit-fit-engine";
import type { HabitFitRuntime } from "./habit-model-fit-service";
import type { ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { HABIT_MODEL_CODE, enqueueHabitFitCheck } from "./model-fit/enqueue";
import { QUANT_MODELS } from "./quant-models";
import { readHabitObservationSnapshot } from "./quant-snapshots";
import { habitSelfRatingSource } from "./habit-service";
import { legacyHabitSourceIds, usableHabitParameter, usableHabitSourceValue } from "./habit-source-policy";

const MIN_DRIFT_DAYS = 8;
/** Predeclared margin (nats) by which the incumbent must trail the naive baseline. */
const DRIFT_LOG_LOSS_MARGIN = 0.05;
const definition = QUANT_MODELS.find((model) => model.code === HABIT_MODEL_CODE)!;
const modelVersion = { code: definition.code, version: definition.version };

export type DriftEvaluation = {
  drifted: boolean;
  scoredDays: number;
  incumbentLoss: number | null;
  naiveLoss: number | null;
};
type DriftEvaluator = (input: { userId: string; habitId: string }) => Promise<DriftEvaluation>;
type DriftCursor = { scopeId: string; userId: string };

/**
 * Prediction-error drift: the running parameters must trail the naive "last
 * value" baseline by a predeclared margin on at least eight recent holdout days.
 * New evidence alone is not drift.
 */
async function evaluateHabitPredictionDrift(
  db: PrismaClient,
  input: { userId: string; habitId: string },
  runtime?: HabitFitRuntime
): Promise<DriftEvaluation> {
  const asOf = new Date();
  const incumbent = { ...(definition.config as unknown as HabitStateParameters) };
  const [snapshot, active, lastValidation, legacyHabits] = await Promise.all([
    readHabitObservationSnapshot(db, input.userId, input.habitId, 500, asOf.getTime()),
    db.personalModelParameter.findMany({ where: {
      userId: input.userId, scopeType: "habit", scopeId: input.habitId, status: "ACTIVE", modelVersion
    }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { parameterKey: true, value: true, reason: true } }),
    db.modelValidationRun.findFirst({ where: {
      userId: input.userId, subjectType: "habit", subjectId: input.habitId,
      candidateModelVersion: modelVersion, testThrough: { lte: asOf },
      NOT: { reason: { startsWith: "shadow_chat_coded:" } }
    }, orderBy: { testThrough: "desc" }, select: { testThrough: true, metrics: true } }),
    legacyHabitSourceIds(db, input.userId, [input.habitId])
  ]);
  const legacySourcePresent = legacyHabits.has(input.habitId);
  for (const { parameterKey, value } of active.filter(row => usableHabitParameter(row, legacySourcePresent))) {
    if (parameterKey === "alpha" || parameterKey === "beta" || parameterKey === "rho") incumbent[parameterKey] = value;
  }
  const prepared = await prepareHabitModelFit(
    snapshot.historicalObservations.self_rating,
    definition.config as unknown as HabitStateParameters,
    { incumbent, testedThrough: lastValidation && usableHabitSourceValue(lastValidation.metrics, legacySourcePresent)
      ? lastValidation.testThrough?.getTime() ?? null : null },
    runtime?.native,
    runtime?.control
  );
  if (!prepared.canPropose)
    return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const result = await prepared.evaluate();
  const incumbentLoss = result.baselines.incumbent?.ordinalLogLoss ?? null;
  const naiveLoss = result.baselines.last?.ordinalLogLoss ?? null;
  const scoredDays = new Set(result.predictions.map((row) => Math.floor(row.atMs / 86_400_000)))
    .size;
  const drifted =
    scoredDays >= MIN_DRIFT_DAYS &&
    incumbentLoss !== null &&
    naiveLoss !== null &&
    incumbentLoss - naiveLoss >= DRIFT_LOG_LOSS_MARGIN;
  return { drifted, scoredDays, incumbentLoss, naiveLoss };
}

/**
 * Enqueue habits whose ACTIVE parameters lag newer evidence AND whose incumbent
 * predictions have drifted from a naive baseline. The fit re-checks sufficiency.
 * Page by stable habit identity so parameter updates cannot pin the first page.
 */
export async function enqueueHabitDriftChecks(
  db: Pick<PrismaClient, "personalModelParameter" | "habitReflection" | "habit"> & ModelFitQueueWriteDb,
  options: { limit?: number; after?: DriftCursor | undefined; evaluateDrift?: DriftEvaluator;
    runtime?: HabitFitRuntime | undefined; signal?: AbortSignal; onHabitError?: (() => void) | undefined } = {}
) {
  const limit = options.limit ?? 50;
  const after = options.after;
  const habits = await db.personalModelParameter.groupBy({
    by: ["scopeId", "userId"],
    where: {
      status: "ACTIVE",
      scopeType: "habit",
      modelVersion,
      scopeId: { not: "" },
      ...(after ? { OR: [
        { scopeId: { gt: after.scopeId } },
        { scopeId: after.scopeId, userId: { gt: after.userId } }
      ] } : {})
    },
    orderBy: [{ scopeId: "asc" }, { userId: "asc" }],
    take: limit + 1,
    _min: { fittedThrough: true }
  });
  const evaluate =
    options.evaluateDrift ??
    ((input) => evaluateHabitPredictionDrift(db as unknown as PrismaClient, input, options.runtime));
  let queued = 0;
  const page = habits.slice(0, limit);
  for (const { userId, scopeId, _min } of page) {
    options.signal?.throwIfAborted();
    try {
      const since = _min.fittedThrough ?? new Date(0);
      const newer = await db.habitReflection.findFirst({
        where: { habitId: scopeId, habit: { userId, archivedAt: null },
          initiationLevel: { not: null }, ...habitSelfRatingSource, createdAt: { gt: since } },
        select: { id: true }
      });
      if (!newer) continue;
      const drift = await evaluate({ userId, habitId: scopeId });
      options.signal?.throwIfAborted();
      if (!drift.drifted) continue;
      const enqueued = await enqueueHabitFitCheck(db, {
        userId,
        habitId: scopeId,
        source: "error_drift",
        scope: since.toISOString().slice(0, 10)
      });
      if (enqueued && enqueued.status !== "SKIPPED") queued++;
    } catch (error) {
      if (!options.onHabitError || options.signal?.aborted) throw error;
      options.onHabitError();
    }
  }
  const last = page.at(-1);
  const next = last && habits.length > limit ? { scopeId: last.scopeId, userId: last.userId } : undefined;
  return { queued, next };
}
