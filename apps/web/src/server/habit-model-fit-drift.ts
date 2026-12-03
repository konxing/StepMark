import type { PrismaClient } from "@/generated/prisma/client";
import type { HabitStateObservation, HabitStateParameters } from "@stepmark/core";
import { prepareHabitModelFit } from "./habit-fit-engine";
import type { HabitFitRuntime } from "./habit-model-fit-service";
import type { ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { HABIT_MODEL_CODE, enqueueHabitFitCheck } from "./model-fit/enqueue";
import { QUANT_MODELS } from "./quant-models";
import { loadHabitStateObservations } from "./quant-snapshots";

const MIN_DRIFT_DAYS = 8;
/** Predeclared margin (nats) by which the incumbent must trail the naive baseline. */
const DRIFT_LOG_LOSS_MARGIN = 0.05;

export type DriftEvaluation = {
  drifted: boolean;
  scoredDays: number;
  incumbentLoss: number | null;
  naiveLoss: number | null;
};
type DriftEvaluator = (input: { userId: string; habitId: string }) => Promise<DriftEvaluation>;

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
  const definition = QUANT_MODELS.find((model) => model.code === HABIT_MODEL_CODE);
  if (!definition) return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const incumbent = definition.config as unknown as HabitStateParameters;
  const observations: HabitStateObservation[] = await loadHabitStateObservations(
    db,
    input.userId,
    input.habitId,
    500
  );
  const prepared = await prepareHabitModelFit(
    observations,
    incumbent,
    { incumbent, testedThrough: null },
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
 * predictions have drifted from a naive baseline. One job per habit per UTC day;
 * the fit itself re-checks sufficiency.
 */
export async function enqueueHabitDriftChecks(
  db: Pick<PrismaClient, "personalModelParameter" | "habitReflection" | "habit"> & ModelFitQueueWriteDb,
  options: { limit?: number; evaluateDrift?: DriftEvaluator; runtime?: HabitFitRuntime } = {}
) {
  const parameters = await db.personalModelParameter.findMany({
    where: {
      status: "ACTIVE",
      scopeType: "habit",
      modelVersion: { code: HABIT_MODEL_CODE }
    },
    orderBy: { fittedThrough: "asc" },
    take: options.limit ?? 50,
    select: { id: true, userId: true, scopeId: true, fittedThrough: true }
  });
  const evaluate =
    options.evaluateDrift ??
    ((input) => evaluateHabitPredictionDrift(db as unknown as PrismaClient, input, options.runtime));
  let queued = 0;
  for (const parameter of parameters) {
    const since = parameter.fittedThrough ?? new Date(0);
    const newer = await db.habitReflection.findFirst({
      where: { habitId: parameter.scopeId, createdAt: { gt: since } },
      select: { id: true }
    });
    if (!newer) continue;
    const drift = await evaluate({ userId: parameter.userId, habitId: parameter.scopeId });
    if (!drift.drifted) continue;
    const enqueued = await enqueueHabitFitCheck(db, {
      userId: parameter.userId,
      habitId: parameter.scopeId,
      source: "error_drift",
      scope: since.toISOString().slice(0, 10)
    });
    if (enqueued && enqueued.status !== "SKIPPED") queued++;
  }
  return queued;
}
