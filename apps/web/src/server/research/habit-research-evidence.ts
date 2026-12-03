import type { Prisma } from "@/generated/prisma/client";
import type { EvidenceDto } from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";

export type DualHabitEvidenceSnapshot = Readonly<{
  participantKey: "owner";
  seriesKey: "habit.research";
  ratings: EvidenceDto[];
  inputRevision: string;
  inputRevisionText: string;
  inputRevisionHash: string;
}>;

type RepositoryDb = Pick<Prisma.TransactionClient, "habit" | "habitReflection">;

/** Data revision for triggering work. Computation still includes the actual as-of in its input hash. */
export function dualHabitEvidenceRevision(snapshot: DualHabitEvidenceSnapshot): string {
  return sha256Text(canonicalJsonText(snapshot.ratings));
}

/**
 * Shared owner-scoped, as-of evidence for habit research. Notes, AI quotes and identifiers of other owners
 * are never selected. Hard-deleted rows disappear; a later correction makes the
 * linked reflection unavailable until that correction is visible at asOfMs.
 */
export async function readDualHabitEvidenceSnapshot(
  db: RepositoryDb,
  input: Readonly<{
    userId: string;
    habitId: string;
    asOfMs: number;
    window?: { fromMs: number; throughMs: number; recordedAfterMs: number };
  }>
): Promise<DualHabitEvidenceSnapshot> {
  if (!Number.isSafeInteger(input.asOfMs) || input.asOfMs < 0) {
    throw new Error("RESEARCH_AS_OF_INVALID");
  }
  const asOf = new Date(input.asOfMs);
  const { window } = input;
  const observed = window
    ? { gte: new Date(window.fromMs), lte: new Date(Math.min(window.throughMs, input.asOfMs)) }
    : { lte: asOf };
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) throw new Error("RESEARCH_HABIT_NOT_FOUND");
  const rows = await db.habitReflection.findMany({
    where: {
      habitId: input.habitId,
      habit: { userId: input.userId },
      createdAt: { lte: asOf, ...(window ? { gt: new Date(window.recordedAfterMs) } : {}) },
      OR: [{ initiationLevel: { not: null } }, { executionLevel: { not: null } }],
      AND: [{
        OR: [
          {
            event: {
              is: {
                eligible: true,
                completed: true,
                occurredAt: observed,
                createdAt: { lte: asOf }
              }
            }
          },
          {
            eventId: null,
            observedAt: { not: null, ...observed },
            timePrecision: { in: ["day", "exact"] }
          }
        ]
      }]
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 500,
    select: {
      id: true,
      initiationLevel: true,
      executionLevel: true,
      revision: true,
      observedAt: true,
      reviewedAt: true,
      reviewStatus: true,
      confidence: true,
      createdAt: true,
      event: {
        select: {
          id: true,
          revision: true,
          occurredAt: true,
          createdAt: true,
          corrections: {
            orderBy: { correctedAt: "desc" },
            take: 1,
            select: { correctedAt: true }
          }
        }
      }
    }
  });
  const ratings: EvidenceDto[] = [];
  for (const row of rows) {
    const occurredAt = row.event?.occurredAt ?? row.observedAt;
    if (!occurredAt) continue;
    const availableAtMs = Math.max(
      row.createdAt.getTime(),
      occurredAt.getTime(),
      row.reviewedAt?.getTime() ?? 0,
      row.event?.createdAt.getTime() ?? 0,
      row.event?.corrections[0]?.correctedAt.getTime() ?? 0
    );
    if (availableAtMs > input.asOfMs) continue;
    const common = {
      participantKey: "owner",
      seriesKey: "habit.research",
      evidenceId: row.id,
      revision: Math.max(1, 1 + row.revision + (row.event?.revision ?? 0)),
      occurredAtMs: occurredAt.getTime(),
      availableAtMs,
      source: "self_report",
      scale: "ordinal_0_4",
      reviewStatus: row.reviewStatus,
      localDate: occurredAt.toISOString().slice(0, 10)
    } as const;
    if (row.confidence !== null) {
      if (row.initiationLevel !== null) {
        ratings.push({
          ...common,
          target: "initiation",
          value: row.initiationLevel,
          confidence: row.confidence
        });
      }
      if (row.executionLevel !== null) {
        ratings.push({
          ...common,
          target: "execution",
          value: row.executionLevel,
          confidence: row.confidence
        });
      }
    } else {
      if (row.initiationLevel !== null) {
        ratings.push({ ...common, target: "initiation", value: row.initiationLevel });
      }
      if (row.executionLevel !== null) {
        ratings.push({ ...common, target: "execution", value: row.executionLevel });
      }
    }
  }
  const inputRevisionText = canonicalJsonText({
    format: "stepmark-dual-habit-evidence-v1",
    participantKey: "owner",
    seriesKey: "habit.research",
    asOfMs: input.asOfMs,
    ratings
  });
  const inputRevisionHash = sha256Text(inputRevisionText);
  return {
    participantKey: "owner",
    seriesKey: "habit.research",
    ratings,
    inputRevisionText,
    inputRevisionHash,
    inputRevision: `sha256:${inputRevisionHash}`
  };
}
