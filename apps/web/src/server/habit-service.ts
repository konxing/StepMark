import { getDb } from "./db";
import { HABIT_RECENT_OPPORTUNITY_LIMIT } from "@stepmark/core";
import type { InitiationEvidence, InitiationLevel } from "@stepmark/core";
import { Prisma } from "@/generated/prisma/client";
import { habitRatingLocalDate } from "./habit-reflection-date";

/** Active habits must be visible in the standard web/desktop list. */
export const MAX_ACTIVE_HABITS = 50;

/** Legacy automatic language coding was never an explicit numerical self-rating. */
export const habitSelfRatingSource = { OR: [
  { aiPromptVersion: null }, { aiPromptVersion: { not: "literal-self-report-v1" } }
] } satisfies Prisma.HabitReflectionWhereInput;

export const recentHabitSelfRatings = {
  where: {
    AND: [
      { OR: [
        { AND: [{ initiationLevel: { not: null } }, habitSelfRatingSource] },
        { executionLevel: { not: null } }
      ] },
      {
        OR: [
          { eventId: null, observedAt: { not: null }, timePrecision: { in: ["exact", "day"] } },
          { event: { eligible: true, completed: true } }
        ]
      }
    ]
  },
  orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  take: 120,
  select: {
    createdAt: true,
    initiationLevel: true,
    executionLevel: true,
    timePrecision: true,
    observedAt: true,
    observedLocalDate: true,
    sourceQuote: true,
    contextQuote: true,
    reviewStatus: true,
    aiPromptVersion: true,
    confidence: true,
    revision: true,
    event: { select: { occurredAt: true, opportunityKey: true } }
  }
} satisfies Prisma.HabitReflectionFindManyArgs;

export function habitSelfRatingEvidence(
  rows: readonly {
    createdAt: Date;
    observedAt: Date | null;
    observedLocalDate?: string | null;
    timePrecision: string;
    initiationLevel: number | null;
    aiPromptVersion?: string | null;
    event: { occurredAt: Date; opportunityKey: string } | null;
  }[]
): InitiationEvidence[] {
  const evidence: InitiationEvidence[] = [];
  for (const row of rows) {
    const level = row.initiationLevel;
    const observedAt =
      row.event?.occurredAt ??
      (row.timePrecision === "day" || row.timePrecision === "exact" ? row.observedAt : null);
    if (level === null || !observedAt || row.aiPromptVersion === "literal-self-report-v1") continue;
    // A late entry should not make a historical linked action look recent.
    const opportunityKey = row.event?.opportunityKey;
    const localDate = habitRatingLocalDate(opportunityKey, row.observedLocalDate);
    evidence.push({
      atMs: observedAt.getTime(),
      recordedAtMs: row.createdAt.getTime(),
      localDate,
      level: level as InitiationLevel,
      source: "self_report",
      confidence: 1
    });
  }
  return evidence;
}

export type OpportunityCounts = {
  eligible: number;
  completed: number;
  lastCompletedAtMs: number | null;
  lastCompletedRecordedAtMs: number | null;
  lastCompletedLocalDate: string | null;
  recent: { eligible: number; completed: number };
  previous: { eligible: number; completed: number };
  recentOpportunities: { eligible: number; completed: number };
};

/** One query keeps the numerator and denominator on the same snapshot. */
export async function readHabitOpportunityCounts(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  habitIds: string[],
  nowMs = Date.now()
): Promise<Map<string, OpportunityCounts>> {
  const counts = new Map<string, OpportunityCounts>(
    habitIds.map((id) => [
      id,
      {
        eligible: 0,
        completed: 0,
        lastCompletedAtMs: null,
        lastCompletedRecordedAtMs: null,
        lastCompletedLocalDate: null,
        recent: { eligible: 0, completed: 0 },
        previous: { eligible: 0, completed: 0 },
        recentOpportunities: { eligible: 0, completed: 0 }
      }
    ])
  );
  if (!habitIds.length) return counts;
  const ids = Prisma.join(habitIds.map((id) => Prisma.sql`${id}::uuid`));
  const groups = await db.$queryRaw<
    {
      habitId: string;
      eligible: number;
      completed: number;
      lastCompletedAt: Date | null;
      lastCompletedRecordedAt?: Date | null;
      lastCompletedOpportunityKey?: string | null;
      recentWindowEligible?: number;
      recentWindowCompleted?: number;
      previousWindowEligible?: number;
      previousWindowCompleted?: number;
      recentEligible: number;
      recentCompleted: number;
    }[]
  >`
    WITH normalized AS (
      SELECT "habitId", "occurredAt", "createdAt", "opportunityKey", "id",
        CASE
          WHEN "outcomeState" IS NOT NULL THEN "outcomeState"::text
          WHEN "eligible" AND "completed" THEN 'DONE'
          WHEN "eligible" AND NOT "completed" THEN 'MISSED'
          WHEN NOT "eligible" AND NOT "completed" THEN 'NO_CUE'
          ELSE 'UNKNOWN'
        END AS state
      FROM "HabitEvent"
      WHERE "habitId" IN (${ids})
        AND "occurredAt" <= ${new Date(nowMs)} AND "createdAt" <= ${new Date(nowMs)}
    )
    SELECT total.*, sample."recentEligible", sample."recentCompleted"
    FROM (
      SELECT "habitId", COUNT(*)::int AS eligible,
        (COUNT(*) FILTER (WHERE state = 'DONE'))::int AS completed,
        MAX("occurredAt") FILTER (WHERE state = 'DONE') AS "lastCompletedAt",
        MAX("createdAt") FILTER (WHERE state = 'DONE') AS "lastCompletedRecordedAt",
        (ARRAY_AGG("opportunityKey" ORDER BY "occurredAt" DESC, "id" DESC)
          FILTER (WHERE state = 'DONE'))[1] AS "lastCompletedOpportunityKey",
        (COUNT(*) FILTER (WHERE "occurredAt" >= ${new Date(nowMs - 7 * 86400000)}))::int AS "recentWindowEligible",
        (COUNT(*) FILTER (WHERE state = 'DONE' AND "occurredAt" >= ${new Date(nowMs - 7 * 86400000)}))::int AS "recentWindowCompleted",
        (COUNT(*) FILTER (WHERE "occurredAt" < ${new Date(nowMs - 7 * 86400000)}
          AND "occurredAt" >= ${new Date(nowMs - 14 * 86400000)}))::int AS "previousWindowEligible",
        (COUNT(*) FILTER (WHERE state = 'DONE' AND "occurredAt" < ${new Date(nowMs - 7 * 86400000)}
          AND "occurredAt" >= ${new Date(nowMs - 14 * 86400000)}))::int AS "previousWindowCompleted"
      FROM normalized
      WHERE state IN ('DONE', 'MISSED')
      GROUP BY "habitId"
    ) AS total
    CROSS JOIN LATERAL (
      SELECT COUNT(*)::int AS "recentEligible",
        (COUNT(*) FILTER (WHERE state = 'DONE'))::int AS "recentCompleted"
      FROM (
        SELECT state FROM normalized AS event
        WHERE event."habitId" = total."habitId" AND state IN ('DONE', 'MISSED')
        ORDER BY "occurredAt" DESC, "id" DESC
        LIMIT ${HABIT_RECENT_OPPORTUNITY_LIMIT}
      ) AS recent
    ) AS sample
  `;
  for (const group of groups) {
    counts.set(group.habitId, {
      eligible: group.eligible,
      completed: group.completed,
      lastCompletedAtMs: group.lastCompletedAt?.getTime() ?? null,
      lastCompletedRecordedAtMs: group.lastCompletedRecordedAt?.getTime() ?? null,
      lastCompletedLocalDate: habitRatingLocalDate(group.lastCompletedOpportunityKey ?? undefined, null) ?? null,
      recent: { eligible: group.recentWindowEligible ?? 0, completed: group.recentWindowCompleted ?? 0 },
      previous: { eligible: group.previousWindowEligible ?? 0, completed: group.previousWindowCompleted ?? 0 },
      recentOpportunities: { eligible: group.recentEligible, completed: group.recentCompleted }
    });
  }
  return counts;
}

export async function listOwnHabits(userId: string) {
  // One indexed query. No N+1 event fetches, no cross-user joins.
  return getDb().habit.findMany({
    where: { userId, archivedAt: null },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: MAX_ACTIVE_HABITS,
    select: {
      id: true,
      title: true,
      cue: true,
      action: true,
      reviewEnabled: true,
      createdAt: true,
      _count: { select: { events: true, checks: true } }
    }
  });
}
export async function findOwnHabit(userId: string, habitId: string) {
  return getDb().habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true }
  });
}
export async function listOwnEvents(userId: string, habitId: string) {
  const own = await findOwnHabit(userId, habitId);
  if (!own) return null;
  return getDb().habitEvent.findMany({
    where: { habitId, habit: { userId } },
    orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
    take: 60,
    select: {
      id: true,
      opportunityKey: true,
      eligible: true,
      completed: true,
      outcomeState: true,
      contextTag: true,
      occurredAt: true,
      createdAt: true,
      revision: true
    }
  });
}
