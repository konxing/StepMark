import type { PrismaClient } from "@/generated/prisma/client";

type PredictionClient = Pick<PrismaClient, "predictionRecord" | "habitReflection">;

/**
 * Settles closed forward predictions against the user's own later self-rating.
 * Only windows whose target day has fully elapsed are touched; the stored
 * distribution is validated before scoring so no NaN reaches the audit trail.
 */
export async function resolveHabitPredictions(
  db: PredictionClient,
  options: { now?: Date; limit?: number } = {}
) {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const rows = await db.predictionRecord.findMany({
    where: { status: "PENDING", targetThrough: { lt: now } },
    orderBy: { targetThrough: "asc" },
    take: limit,
    select: {
      id: true,
      userId: true,
      subjectId: true,
      targetFrom: true,
      targetThrough: true,
      distribution: true
    }
  });
  let scored = 0;
  let invalid = 0;
  let missing = 0;
  for (const row of rows) {
    const raw = row.distribution;
    const distribution =
      Array.isArray(raw) && raw.length === 5 ? raw.map((value) => Number(value)) : null;
    const total = distribution?.reduce((sum, value) => sum + value, 0) ?? 0;
    if (
      !distribution ||
      total <= 0 ||
      distribution.some((value) => !Number.isFinite(value) || value < 0)
    ) {
      invalid++;
      continue;
    }
    const [reflection] = await db.habitReflection.findMany({
      where: {
        habitId: row.subjectId,
        initiationLevel: { not: null },
        observedAt: { gte: row.targetFrom, lte: row.targetThrough }
      },
      orderBy: { observedAt: "desc" },
      take: 1,
      select: { id: true, initiationLevel: true }
    });
    const level = reflection?.initiationLevel;
    if (!reflection || level === null || level === undefined) {
      missing++;
      continue;
    }
    if (!Number.isInteger(level) || level < 0 || level > 4) {
      invalid++;
      continue;
    }
    const probability = distribution[level]! / total;
    if (!Number.isFinite(probability) || probability <= 0) {
      invalid++;
      continue;
    }
    const settled = await db.predictionRecord.updateMany({
      where: { id: row.id, userId: row.userId, status: "PENDING" },
      data: {
        status: "SCORED",
        realizedLevel: level,
        ordinalLogLoss: -Math.log(probability),
        outcomeEvidenceId: reflection.id
      }
    });
    scored += settled.count;
  }
  return { scored, invalid, missing };
}
