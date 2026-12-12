import { isOrdinalDistribution, orderedLogLoss } from "@stepmark/core";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "./evidence-trace";
import { readHabitSelfRatings } from "./quant-snapshots";

const DAY = 86_400_000;
export const PREDICTION_OUTCOME_GRACE_MS = 2 * DAY;
export const HABIT_NEXT_DAY_TARGET = "habit_initiation_next_day_ordinal";
const SHA256 = /^[0-9a-f]{64}$/;

type PredictionClient = Pick<PrismaClient, "predictionRecord" | "habitReflection">;
type PredictionWriter = Pick<Prisma.TransactionClient, "predictionRecord">;

export type HabitPredictionDraft = {
  predictionRole: "INCUMBENT" | "CANDIDATE";
  modelCode: string;
  modelVersion: string;
  parameterVersion: string;
  configHash: string;
  engineVersion: string;
  distribution: number[];
};

export type HabitPredictionIssueInput = {
  userId: string;
  habitId: string;
  jobId?: string | null;
  predictedAt: Date;
  targetAtMs: number;
  inputRevision: number;
  inputRevisionText: string;
  inputHash: string;
  predictions: readonly HabitPredictionDraft[];
};

export async function issueHabitPredictions(
  db: PredictionWriter,
  input: HabitPredictionIssueInput
) {
  if (!SHA256.test(input.inputHash)) throw new RangeError("INVALID_INPUT_HASH");
  if (sha256Text(input.inputRevisionText) !== input.inputHash) throw new RangeError("INPUT_HASH_MISMATCH");
  if (!Number.isSafeInteger(input.inputRevision) || input.inputRevision < 0) {
    throw new RangeError("INVALID_INPUT_REVISION");
  }
  if (input.predictions.length < 1 || input.predictions.length > 4) {
    throw new RangeError("INVALID_PREDICTION_COUNT");
  }
  const targetFrom = new Date(input.targetAtMs);
  const targetThrough = new Date(input.targetAtMs + DAY - 1);
  if (
    !Number.isFinite(input.targetAtMs) ||
    !Number.isFinite(input.predictedAt.getTime()) ||
    !(input.predictedAt < targetFrom && targetFrom <= targetThrough)
  ) {
    throw new RangeError("INVALID_PREDICTION_WINDOW");
  }

  const rows = input.predictions.map((prediction) => {
    if (!isOrdinalDistribution(prediction.distribution, 5)) throw new RangeError("INVALID_DISTRIBUTION");
    if (!SHA256.test(prediction.configHash)) throw new RangeError("INVALID_CONFIG_HASH");
    const issuanceKey = sha256Text(canonicalJsonText({
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      targetDefinition: HABIT_NEXT_DAY_TARGET,
      targetFrom: targetFrom.toISOString(),
      targetThrough: targetThrough.toISOString(),
      predictionRole: prediction.predictionRole,
      modelCode: prediction.modelCode,
      modelVersion: prediction.modelVersion,
      parameterVersion: prediction.parameterVersion,
      inputRevision: input.inputRevision,
      inputRevisionText: input.inputRevisionText,
      inputHash: input.inputHash
    }));
    return {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      targetDefinition: HABIT_NEXT_DAY_TARGET,
      predictionRole: prediction.predictionRole,
      modelCode: prediction.modelCode,
      modelVersion: prediction.modelVersion,
      parameterVersion: prediction.parameterVersion,
      configHash: prediction.configHash,
      engineVersion: prediction.engineVersion,
      issuanceKey,
      jobId: input.jobId ?? null,
      inputRevision: input.inputRevision,
      inputRevisionText: input.inputRevisionText,
      inputHash: input.inputHash,
      predictedAt: input.predictedAt,
      targetFrom,
      targetThrough,
      distribution: [...prediction.distribution],
      status: "PENDING"
    };
  });
  if (new Set(rows.map((row) => row.issuanceKey)).size !== rows.length) {
    throw new RangeError("DUPLICATE_PREDICTION_ISSUANCE");
  }
  const created = await db.predictionRecord.createMany({ data: rows, skipDuplicates: true });
  const stored = await db.predictionRecord.findMany({
    where: { issuanceKey: { in: rows.map((row) => row.issuanceKey) } },
    select: {
      issuanceKey: true,
      distribution: true,
      configHash: true,
      engineVersion: true
    }
  });
  const byKey = new Map(stored.map((row) => [row.issuanceKey, row]));
  for (const row of rows) {
    const existing = byKey.get(row.issuanceKey);
    if (!existing) throw new Error("PREDICTION_ISSUANCE_RECEIPT_MISSING");
    if (
      existing.configHash !== row.configHash ||
      existing.engineVersion !== row.engineVersion ||
      canonicalJsonText(existing.distribution) !== canonicalJsonText(row.distribution)
    ) {
      throw new Error("PREDICTION_ISSUANCE_CONFLICT");
    }
  }
  return { created: created.count, issuanceKeys: rows.map((row) => row.issuanceKey) };
}

/** Marks affected evaluations without changing the distribution or original score. */
export async function invalidateHabitPredictionEvidence(
  db: PredictionWriter,
  input: {
    userId: string;
    habitId: string;
    evidenceId: string;
    previousAtMs?: number | null;
    nextAtMs?: number | null;
    reason: "evidence_corrected" | "evidence_deleted" | "evidence_withdrawn";
    now?: Date;
  }
) {
  const windows = [...new Set([input.previousAtMs, input.nextAtMs]
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value)))]
    .map((atMs) => {
      const at = new Date(atMs);
      return { targetFrom: { lte: at }, targetThrough: { gte: at } };
    });
  return db.predictionRecord.updateMany({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      status: { in: ["PENDING", "SCORED"] },
      OR: [{ outcomeEvidenceId: input.evidenceId }, ...windows]
    },
    data: {
      status: "INVALIDATED",
      statusReason: input.reason,
      resolvedAt: input.now ?? new Date()
    }
  });
}

/**
 * Settles closed forward predictions against the owner's later direct self-rating.
 * Missing outcomes leave the batch after a bounded grace period; invalid rows are
 * terminal rather than being retried forever. Conditional writes make settlement
 * idempotent across independent workers.
 */
export async function resolveHabitPredictions(
  db: PredictionClient,
  options: { now?: Date; limit?: number; lateGraceMs?: number } = {}
) {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(200, options.limit ?? 50));
  const lateGraceMs = Math.max(0, options.lateGraceMs ?? PREDICTION_OUTCOME_GRACE_MS);
  const rows = await db.predictionRecord.findMany({
    where: { status: "PENDING", subjectType: "habit", targetDefinition: HABIT_NEXT_DAY_TARGET,
      targetThrough: { lt: now } },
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
  let waiting = 0;
  for (const row of rows) {
    const distribution = row.distribution;
    if (!isOrdinalDistribution(distribution, 5)) {
      const terminal = await db.predictionRecord.updateMany({
        where: { id: row.id, userId: row.userId, status: "PENDING" },
        data: { status: "INVALID", statusReason: "invalid_distribution", resolvedAt: now }
      });
      invalid += terminal.count;
      continue;
    }
    const perSourceLimit = 4;
    // A stalled worker must not extend the observation deadline. Bound both
    // the reflection and the linked event, including the overflow tie check.
    const deadline = row.targetThrough.getTime() + lateGraceMs;
    const knownBy = new Date(Math.min(now.getTime(), deadline));
    const ratings = await readHabitSelfRatings(db, row.userId, row.subjectId, perSourceLimit, {
      from: row.targetFrom,
      through: row.targetThrough,
      knownBy
    });
    const reflection = ratings[ratings.length - 1];
    const latest = ratings.filter(rating => rating.atMs === reflection?.atMs);
    let conflict = latest.some(rating => rating.level !== reflection?.level);
    // At the per-source read limit, a different level might be hidden behind
    // several identical duplicates. Check that exact instant without an ID tie-break.
    if (!conflict && reflection?.level != null && latest.length >= perSourceLimit) {
      const at = new Date(reflection.atMs);
      conflict = (await readHabitSelfRatings(db, row.userId, row.subjectId, 1, {
        from: at, through: at, knownBy, excludeLevel: reflection.level
      })).length > 0;
    }
    if (!reflection || reflection.level === null || conflict) {
      if (now.getTime() <= deadline) {
        waiting++;
        continue;
      }
      const terminal = await db.predictionRecord.updateMany({
        where: { id: row.id, userId: row.userId, status: "PENDING" },
        data: {
          status: conflict ? "INVALID" : "MISSING",
          statusReason: conflict ? "conflicting_outcome_levels" : "outcome_missing_after_grace",
          resolvedAt: now
        }
      });
      if (conflict) invalid += terminal.count;
      else missing += terminal.count;
      continue;
    }
    const level = reflection.level;
    if (!Number.isInteger(level) || level < 0 || level > 4) {
      const terminal = await db.predictionRecord.updateMany({
        where: { id: row.id, userId: row.userId, status: "PENDING" },
        data: { status: "INVALID", statusReason: "invalid_outcome_level", resolvedAt: now }
      });
      invalid += terminal.count;
      continue;
    }
    // A valid distribution assigning zero mass to the outcome is a real miss.
    // Use the same finite floor as chronological validation and competition.
    const settled = await db.predictionRecord.updateMany({
      where: { id: row.id, userId: row.userId, status: "PENDING" },
      data: {
        status: "SCORED",
        statusReason: null,
        resolvedAt: now,
        realizedLevel: level,
        ordinalLogLoss: orderedLogLoss(level, distribution),
        outcomeEvidenceId: reflection.id,
        outcomeEvidenceRevision: reflection.revision
      } satisfies Prisma.PredictionRecordUpdateManyMutationInput
    });
    scored += settled.count;
  }
  return { scored, invalid, missing, waiting };
}
