import type { Prisma } from "@/generated/prisma/client";
import type { HabitExecutionClock } from "./habit-execution-calendar";
import { habitEstimateStageLabel } from "./habit-estimate-evidence";
import { readHabitProgressResults } from "./habit-progress-result";

/** The same evidence policy as the habit detail page, read in one bounded batch. */
export async function readHabitGrowthSummaries(db: Pick<Prisma.TransactionClient, "habit" | "$queryRaw">, userId: string, habitIds: readonly string[], now = new Date(), clock: HabitExecutionClock = {}) {
  if (!habitIds.length) return new Map();
  const habits = await db.habit.findMany({ where: { id: { in: [...habitIds] }, userId, archivedAt: null },
    select: { id: true, action: true, cue: true, reviewEnabled: true,
      associations: { orderBy: { updatedAt: "desc" }, take: 2, select: { context: true } } } });
  const results = await readHabitProgressResults(db, userId, habits, now.getTime(), clock);
  return new Map(habits.map(habit => {
    const progress = results.get(habit.id)!;
    const plan = habit.associations.flatMap(({ context }) => {
      const raw = context as { plan?: { minimumAction?: unknown; feedback?: unknown } } | null;
      return raw?.plan && typeof raw.plan.minimumAction === "string" ? [raw.plan] : [];
    })[0];
    return [habit.id, { habitId: habit.id, phase: progress.stage, progress: progress.progress,
      phaseLabel: habitEstimateStageLabel(progress), policyVersion: progress.policyVersion,
      needsFeedback: progress.reviewDue || progress.evidenceStale ||
        (progress.execution.completed > 0 && progress.naturalInitiation.evidenceDays === 0),
      evidenceBasis: progress.evidenceBasis, directRatingDays: progress.directRatingDays, inferredDays: progress.inferredDays,
      evidenceLevel: progress.evidenceLevel, note: progress.note, ratedDays: progress.evidenceCount,
      evidenceSpanDays: progress.evidenceSpanDays, evidenceStale: progress.evidenceStale,
      completed: progress.execution.completed, eligible: progress.execution.eligible, trigger: habit.cue,
      execution: progress.execution, naturalInitiation: progress.naturalInitiation, freshness: progress.freshness,
      interpretation: progress.interpretation,
      minimumAction: typeof plan?.minimumAction === "string" ? plan.minimumAction : habit.action,
      feedbackInstructions: typeof plan?.feedback === "string" ? plan.feedback : null }];
  }));
}
