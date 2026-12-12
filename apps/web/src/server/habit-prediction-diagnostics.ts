import type { PrismaClient } from "@/generated/prisma/client";
import { isOrdinalDistribution, rankedProbabilityScore } from "@stepmark/core";
import { HABIT_NEXT_DAY_TARGET } from "./prediction-record-service";

type DiagnosticsClient = Pick<PrismaClient, "predictionRecord" | "habitReflection">;

export type HabitPredictionModelDiagnostics = {
  modelCode: string;
  parameterVersion: string;
  scoredCount: number;
  meanLogLoss: number | null;
};

export type HabitPredictionDiagnostics = {
  /** Only available for the same complete set of outcomes as log loss. */
  meanRps: number | null;
  scoredCount: number;
  pendingCount: number;
  meanLogLoss: number | null;
  lastScoredThrough: string | null;
  /** Eight scored days is the same floor the fitter requires for a verdict. */
  evaluable: boolean;
  models: HabitPredictionModelDiagnostics[];
};

const MIN_EVALUABLE_DAYS = 8;
type DailyLosses = Map<string, { sum: number; count: number }>;

function addLoss(days: DailyLosses, day: string, loss: number) {
  const previous = days.get(day);
  days.set(day, { sum: (previous?.sum ?? 0) + loss, count: (previous?.count ?? 0) + 1 });
}

function meanDailyLoss(days: DailyLosses): number | null {
  if (!days.size) return null;
  let sum = 0;
  for (const day of days.values()) sum += day.sum / day.count;
  return sum / days.size;
}

/**
 * Read-only aggregation of settled forward predictions. Pending days are
 * reported separately and never enter the loss mean, so a quiet period cannot
 * look like good accuracy.
 */
export async function readHabitPredictionDiagnostics(
  db: DiagnosticsClient,
  input: { userId: string; habitId: string; limit?: number; closedAsOf?: Date; incumbentOnly?: boolean }
): Promise<HabitPredictionDiagnostics> {
  const limit = Math.max(1, Math.min(500, input.limit ?? 200));
  // An experimental candidate can be recorded alongside the incumbent even
  // when rejected. Filter before the row budget so that it cannot displace or
  // change feedback on the model actually in use when predictions were issued.
  const scope = input.incumbentOnly
    ? { targetDefinition: HABIT_NEXT_DAY_TARGET, predictionRole: "INCUMBENT" } : {};
  const rows = await db.predictionRecord.findMany({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      status: "SCORED",
      ...scope,
      ...(input.closedAsOf ? {
        outcomeEvidenceId: { not: null },
        outcomeEvidenceRevision: { not: null },
        ordinalLogLoss: { not: null },
        resolvedAt: { lte: input.closedAsOf },
        targetThrough: { lt: input.closedAsOf },
        predictedAt: { lt: db.predictionRecord.fields.targetFrom },
        createdAt: { lt: db.predictionRecord.fields.targetFrom }
      } : {})
    },
    orderBy: [{ targetThrough: "desc" }, { id: "asc" }],
    take: limit,
    select: {
      modelCode: true,
      parameterVersion: true,
      ordinalLogLoss: true,
      distribution: true,
      realizedLevel: true,
      outcomeEvidenceId: true,
      targetThrough: true
    }
  });
  const targetIds = rows.flatMap(row => row.outcomeEvidenceId ? [row.outcomeEvidenceId] : []);
  const legacyTargets = targetIds.length ? await db.habitReflection.findMany({
    where: { id: { in: targetIds }, habitId: input.habitId, habit: { userId: input.userId },
      aiPromptVersion: "literal-self-report-v1" }, select: { id: true }
  }) : [];
  const excludedTargets = new Set(legacyTargets.map(row => row.id));
  const pendingCount = input.closedAsOf ? 0 : await db.predictionRecord.count({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      status: "PENDING",
      ...scope
    }
  });

  const models: HabitPredictionModelDiagnostics[] = [];
  const accumulators = new Map<
    string,
    {
      modelCode: string;
      parameterVersion: string;
      days: DailyLosses;
    }
  >();
  const scoredDays: DailyLosses = new Map();
  const rankedLosses: DailyLosses = new Map();
  let complete = true;
  let lastScoredThrough: Date | null = null;
  for (const row of rows) {
    if (row.outcomeEvidenceId && excludedTargets.has(row.outcomeEvidenceId)) continue;
    const loss = row.ordinalLogLoss;
    if (loss === null || !Number.isFinite(loss) || loss < 0) continue;
    if (row.distribution != null && !isOrdinalDistribution(row.distribution, 5)) continue;
    const targetDay = row.targetThrough.toISOString().slice(0, 10);
    addLoss(scoredDays, targetDay, loss);
    const level = row.realizedLevel;
    if (level !== null && Number.isInteger(level) && level >= 0 && level < 5 &&
        isOrdinalDistribution(row.distribution, 5)) {
      addLoss(rankedLosses, targetDay, rankedProbabilityScore(level, row.distribution));
    } else complete = false;
    if (!lastScoredThrough || row.targetThrough > lastScoredThrough) {
      lastScoredThrough = row.targetThrough;
    }
    const key = `${row.modelCode}@${row.parameterVersion}`;
    const accumulator = accumulators.get(key) ?? {
      modelCode: row.modelCode,
      parameterVersion: row.parameterVersion,
      days: new Map()
    };
    addLoss(accumulator.days, targetDay, loss);
    accumulators.set(key, accumulator);
  }
  for (const accumulator of accumulators.values()) {
    models.push({
      modelCode: accumulator.modelCode,
      parameterVersion: accumulator.parameterVersion,
      scoredCount: accumulator.days.size,
      meanLogLoss: meanDailyLoss(accumulator.days)
    });
  }

  return {
    scoredCount: scoredDays.size,
    pendingCount,
    meanLogLoss: meanDailyLoss(scoredDays),
    meanRps: complete ? meanDailyLoss(rankedLosses) : null,
    lastScoredThrough: lastScoredThrough?.toISOString() ?? null,
    evaluable: models.some((model) => model.scoredCount >= MIN_EVALUABLE_DAYS),
    models
  };
}
