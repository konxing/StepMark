import { calculateHabitProgress } from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";
import { habitSelfRatingEvidence, readHabitOpportunityCounts, recentHabitSelfRatings } from "./habit-service";

/** The same evidence policy as the habit detail page, read in one bounded batch. */
export async function readHabitGrowthSummaries(db: PrismaClient, userId: string, habitIds: readonly string[], now = new Date()) {
  if (!habitIds.length) return new Map();
  const habits = await db.habit.findMany({ where: { id: { in: [...habitIds] }, userId, archivedAt: null },
    select: { id: true, action: true, cue: true, reviewEnabled: true, reflections: recentHabitSelfRatings,
      associations: { orderBy: { updatedAt: "desc" }, take: 2, select: { context: true } } } });
  const counts = await readHabitOpportunityCounts(db, habits.map(habit => habit.id));
  return new Map(habits.map(habit => {
    const count = counts.get(habit.id)!;
    const progress = calculateHabitProgress({ completedRepetitions: count.completed,
      completedOpportunities: count.completed, eligibleOpportunities: count.eligible,
      lastCompletedAtMs: count.lastCompletedAtMs, recentOpportunities: count.recentOpportunities,
      observations: habitSelfRatingEvidence(habit.reflections), nowMs: now.getTime(), seed: habit.id,
      reviewEnabled: habit.reviewEnabled });
    const plan = habit.associations.flatMap(({ context }) => {
      const raw = context as { plan?: { minimumAction?: unknown; feedback?: unknown } } | null;
      return raw?.plan && typeof raw.plan.minimumAction === "string" ? [raw.plan] : [];
    })[0];
    return [habit.id, { habitId: habit.id, phase: progress.stage, progress: progress.progress,
      evidenceLevel: progress.evidenceLevel, note: progress.note, ratedDays: progress.evidenceCount,
      evidenceSpanDays: progress.evidenceSpanDays, evidenceStale: progress.evidenceStale,
      completed: count.completed, eligible: count.eligible, trigger: habit.cue,
      minimumAction: typeof plan?.minimumAction === "string" ? plan.minimumAction : habit.action,
      feedbackInstructions: typeof plan?.feedback === "string" ? plan.feedback : null }];
  }));
}
