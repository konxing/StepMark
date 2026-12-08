import { getDb } from "./db";
import { HABIT_RECENT_OPPORTUNITY_LIMIT } from "@stepmark/core";
import type { InitiationEvidence, InitiationLevel } from "@stepmark/core";
import { Prisma } from "@/generated/prisma/client";
import { z } from "zod";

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
    sourceQuote: true,
    contextQuote: true,
    reviewStatus: true,
    aiPromptVersion: true,
    confidence: true,
    revision: true,
    event: { select: { occurredAt: true, opportunityKey: true } }
  }
} satisfies Prisma.HabitReflectionFindManyArgs;

const localDateSchema = z.iso.date();

export function habitSelfRatingEvidence(
  rows: readonly {
    createdAt: Date;
    observedAt: Date | null;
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
    const datedOpportunity = /^(?:daily|session):(\d{4}-\d{2}-\d{2})(?::|$)/u.exec(opportunityKey ?? "")?.[1];
    const localDate = datedOpportunity ? localDateSchema.safeParse(datedOpportunity).data : undefined;
    evidence.push({
      atMs: observedAt.getTime(),
      localDate,
      level: level as InitiationLevel,
      source: "self_report",
      confidence: 1
    });
  }
  return evidence;
}

type OpportunityCounts = {
  eligible: number;
  completed: number;
  lastCompletedAtMs: number | null;
  recentOpportunities: { eligible: number; completed: number };
};

/** One query keeps the numerator and denominator on the same snapshot. */
export async function readHabitOpportunityCounts(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  habitIds: string[]
): Promise<Map<string, OpportunityCounts>> {
  const counts = new Map<string, OpportunityCounts>(
    habitIds.map((id) => [
      id,
      {
        eligible: 0,
        completed: 0,
        lastCompletedAtMs: null,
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
      recentEligible: number;
      recentCompleted: number;
    }[]
  >`
    WITH normalized AS (
      SELECT "habitId", "occurredAt", "id",
        CASE
          WHEN "outcomeState" IS NOT NULL THEN "outcomeState"::text
          WHEN "eligible" AND "completed" THEN 'DONE'
          WHEN "eligible" AND NOT "completed" THEN 'MISSED'
          WHEN NOT "eligible" AND NOT "completed" THEN 'NO_CUE'
          ELSE 'UNKNOWN'
        END AS state
      FROM "HabitEvent"
      WHERE "habitId" IN (${ids})
    )
    SELECT total.*, sample."recentEligible", sample."recentCompleted"
    FROM (
      SELECT "habitId", COUNT(*)::int AS eligible,
        (COUNT(*) FILTER (WHERE state = 'DONE'))::int AS completed,
        MAX("occurredAt") FILTER (WHERE state = 'DONE') AS "lastCompletedAt"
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
      revision: true
    }
  });
}
