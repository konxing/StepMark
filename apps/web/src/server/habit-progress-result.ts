import { calculateHabitProgress, type InitiationEvidence } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import type { HabitExecutionClock } from "./habit-execution-calendar";
import { readHabitEstimateEvidence } from "./habit-estimate-evidence";
import { readHabitOpportunityCounts, type OpportunityCounts } from "./habit-service";

/** One projection for the list, detail and chat. Save time never stands in for occurrence time. */
export function habitProgressResult(input: { habitId: string; reviewEnabled: boolean; nowMs: number;
  counts: OpportunityCounts; observations: readonly InitiationEvidence[] }) {
  const { counts, observations, nowMs } = input;
  const progress = calculateHabitProgress({ completedRepetitions: counts.completed,
    completedOpportunities: counts.completed, eligibleOpportunities: counts.eligible,
    lastCompletedAtMs: counts.lastCompletedAtMs, recentOpportunities: counts.recentOpportunities,
    observations, nowMs, seed: input.habitId, reviewEnabled: input.reviewEnabled });
  const latest = observations.filter(row => row.source !== "ai_interpretation" &&
    new Date(row.atMs).toISOString() === progress.lastRatingAt)
    .sort((a, b) => Number(b.source === "self_report") - Number(a.source === "self_report"))[0];
  const savedTimes = observations.filter(row => row.source !== "ai_interpretation")
    .flatMap(row => row.recordedAtMs === undefined ? [] : [row.recordedAtMs]);
  return { ...progress,
    execution: { completed: counts.completed, eligible: counts.eligible,
      ...(counts.today ? { today: counts.today } : {}),
      lastOccurredAt: iso(counts.lastCompletedAtMs), lastLocalDate: counts.lastCompletedLocalDate,
      lastRecordedAt: iso(counts.lastCompletedRecordedAtMs), recent: counts.recent, previous: counts.previous },
    naturalInitiation: { directRatingDays: progress.directRatingDays, inferredDays: progress.inferredDays,
      evidenceDays: progress.evidenceCount, basis: progress.evidenceBasis,
      lastOccurredAt: progress.lastRatingAt, lastLocalDate: latest?.localDate ?? null },
    freshness: { status: progress.evidenceCount === 0 ? "unknown" as const : progress.evidenceStale ? "historical" as const : "recent" as const,
      lastObservedAt: progress.lastRatingAt, lastRecordedAt: savedTimes.length ? iso(Math.max(...savedTimes)) : null,
      asOf: new Date(nowMs).toISOString(), basis: "occurrence_time" as const },
    interpretation: "Recorded completions, natural-initiation evidence and freshness are separate. A saved or backfilled record is not proof of improvement today or of ability growth."
  };
}

function iso(at: number | null) { return at === null ? null : new Date(at).toISOString(); }
export type HabitProgressResult = ReturnType<typeof habitProgressResult>;

export async function readHabitProgressResults(db: Pick<Prisma.TransactionClient, "habit" | "$queryRaw">,
  userId: string, habits: readonly { id: string; reviewEnabled: boolean }[], nowMs = Date.now(), clock: HabitExecutionClock = {}) {
  const ids = habits.map(({ id }) => id);
  const [counts, evidence] = await Promise.all([
    readHabitOpportunityCounts(db, ids, nowMs, clock), readHabitEstimateEvidence(db, userId, ids, nowMs)
  ]);
  return new Map(habits.map(habit => [habit.id, habitProgressResult({ habitId: habit.id,
    reviewEnabled: habit.reviewEnabled, nowMs, counts: counts.get(habit.id)!, observations: evidence.get(habit.id) ?? [] })]));
}
