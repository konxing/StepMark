import { deriveComBFeatures, type ComBHypothesis } from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";

type ComBDb = Pick<PrismaClient, "habit" | "habitComBHypothesis">;
export type SourcedComBHypothesis = ComBHypothesis & {
  evidenceRef?: string | undefined;
  /** Exact user-message substring that grounded this label. */
  quote?: string | undefined;
};

/**
 * Owner-scoped persistence for sourced COM-B hypotheses. Rows coexist per
 * dimension; conflicting or unknown labels are stored as-is and never turned
 * into a score here.
 */
export async function writeComBHypotheses(
  db: ComBDb,
  input: {
    userId: string;
    habitId: string;
    hypotheses: readonly SourcedComBHypothesis[];
    observedAt?: Date;
  }
) {
  if (input.hypotheses.length === 0 || input.hypotheses.length > 10) {
    throw new RangeError("invalid COM-B hypothesis count");
  }
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) return null;
  const observedAt = input.observedAt ?? new Date();
  await db.habitComBHypothesis.createMany({
    data: input.hypotheses.map((hypothesis) => ({
      userId: input.userId,
      habitId: input.habitId,
      dimension: hypothesis.dimension,
      state: hypothesis.state,
      source: hypothesis.source,
      evidenceRef: hypothesis.evidenceRef?.slice(0, 120) ?? null,
      quote: hypothesis.quote?.slice(0, 200) ?? null,
      observedAt
    }))
  });
  return { written: input.hypotheses.length, features: deriveComBFeatures(input.hypotheses) };
}

export async function readComBHypotheses(
  db: ComBDb,
  input: { userId: string; habitId: string; limit?: number }
) {
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) return null;
  const rows = await db.habitComBHypothesis.findMany({
    where: { userId: input.userId, habitId: input.habitId },
    orderBy: [{ observedAt: "desc" }, { id: "desc" }],
    take: Math.max(1, Math.min(100, input.limit ?? 50)),
    select: {
      dimension: true,
      state: true,
      source: true,
      evidenceRef: true,
      quote: true,
      observedAt: true
    }
  });
  const hypotheses = rows.map((row) => ({
    dimension: row.dimension,
    state: row.state,
    source: row.source,
    ...(row.evidenceRef ? { evidenceRef: row.evidenceRef } : {}),
    ...(row.quote ? { quote: row.quote } : {})
  })) as SourcedComBHypothesis[];
  return { hypotheses, features: deriveComBFeatures(hypotheses) };
}
