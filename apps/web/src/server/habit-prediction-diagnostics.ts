import type { PrismaClient } from "@/generated/prisma/client";

type DiagnosticsClient = Pick<PrismaClient, "predictionRecord">;

export type HabitPredictionModelDiagnostics = {
  modelCode: string;
  parameterVersion: string;
  scoredCount: number;
  meanLogLoss: number | null;
};

export type HabitPredictionDiagnostics = {
  scoredCount: number;
  pendingCount: number;
  meanLogLoss: number | null;
  lastScoredThrough: string | null;
  /** Eight scored days is the same floor the fitter requires for a verdict. */
  evaluable: boolean;
  models: HabitPredictionModelDiagnostics[];
};

const MIN_EVALUABLE_DAYS = 8;

/**
 * Read-only aggregation of settled forward predictions. Pending days are
 * reported separately and never enter the loss mean, so a quiet period cannot
 * look like good accuracy.
 */
export async function readHabitPredictionDiagnostics(
  db: DiagnosticsClient,
  input: { userId: string; habitId: string; limit?: number; closedAsOf?: Date }
): Promise<HabitPredictionDiagnostics> {
  const limit = Math.max(1, Math.min(500, input.limit ?? 200));
  const rows = await db.predictionRecord.findMany({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      status: "SCORED",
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
      targetThrough: true
    }
  });
  const pendingCount = input.closedAsOf ? 0 : await db.predictionRecord.count({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      status: "PENDING"
    }
  });

  const models: HabitPredictionModelDiagnostics[] = [];
  const accumulators = new Map<
    string,
    {
      modelCode: string;
      parameterVersion: string;
      scoredCount: number;
      targetDays: Set<string>;
      lossSum: number;
      lossCount: number;
    }
  >();
  let lossSum = 0;
  let lossCount = 0;
  const scoredDays = new Set<string>();
  let lastScoredThrough: Date | null = null;
  for (const row of rows) {
    const targetDay = row.targetThrough.toISOString().slice(0, 10);
    scoredDays.add(targetDay);
    const loss = Number(row.ordinalLogLoss);
    if (Number.isFinite(loss)) {
      lossSum += loss;
      lossCount += 1;
    }
    if (!lastScoredThrough || row.targetThrough > lastScoredThrough) {
      lastScoredThrough = row.targetThrough;
    }
    const key = `${row.modelCode}@${row.parameterVersion}`;
    const accumulator = accumulators.get(key) ?? {
      modelCode: row.modelCode,
      parameterVersion: row.parameterVersion,
      scoredCount: 0,
      targetDays: new Set<string>(),
      lossSum: 0,
      lossCount: 0
    };
    accumulator.targetDays.add(targetDay);
    if (Number.isFinite(loss)) {
      accumulator.lossSum += loss;
      accumulator.lossCount += 1;
    }
    accumulators.set(key, accumulator);
  }
  for (const accumulator of accumulators.values()) {
    models.push({
      modelCode: accumulator.modelCode,
      parameterVersion: accumulator.parameterVersion,
      scoredCount: accumulator.targetDays.size,
      meanLogLoss: accumulator.lossCount > 0 ? accumulator.lossSum / accumulator.lossCount : null
    });
  }

  return {
    scoredCount: scoredDays.size,
    pendingCount,
    meanLogLoss: lossCount > 0 ? lossSum / lossCount : null,
    lastScoredThrough: lastScoredThrough?.toISOString() ?? null,
    evaluable: models.some((model) => model.scoredCount >= MIN_EVALUABLE_DAYS),
    models
  };
}
