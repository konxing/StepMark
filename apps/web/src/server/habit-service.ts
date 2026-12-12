import { getDb } from "./db";
import { HABIT_RECENT_OPPORTUNITY_LIMIT, recentHabitOpportunities } from "@stepmark/core";
import type { InitiationEvidence, InitiationLevel } from "@stepmark/core";
import { Prisma } from "@/generated/prisma/client";
import { habitRatingLocalDate } from "./habit-reflection-date";
import { habitExecutionCalendar, type HabitExecutionClock } from "./habit-execution-calendar";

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
  today?: { eligible: number; completed: number };
  recent: { eligible: number; completed: number };
  previous: { eligible: number; completed: number };
  recentOpportunities: { eligible: number; completed: number };
};

/** One query keeps the numerator and denominator on the same snapshot. */
export async function readHabitOpportunityCounts(
  db: Pick<Prisma.TransactionClient, "$queryRaw">,
  habitIds: string[],
  nowMs = Date.now(),
  clock: HabitExecutionClock = {}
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
        today: { eligible: 0, completed: 0 },
        recent: { eligible: 0, completed: 0 },
        previous: { eligible: 0, completed: 0 },
        recentOpportunities: { eligible: 0, completed: 0 }
      }
    ])
  );
  if (!habitIds.length) return counts;
  const ids = Prisma.join(habitIds.map((id) => Prisma.sql`${id}::uuid`));
  const calendar = habitExecutionCalendar(nowMs, clock);
  const groups = await db.$queryRaw<
    {
      habitId: string;
      eligible: number;
      completed: number;
      lastCompletedAt: Date | null;
      lastCompletedRecordedAt?: Date | null;
      lastCompletedOpportunityKey?: string | null;
      todayEligible?: number;
      todayCompleted?: number;
      recentWindowEligible?: number;
      recentWindowCompleted?: number;
      previousWindowEligible?: number;
      previousWindowCompleted?: number;
      recentGroups: { eligible: number; completed: number }[];
    }[]
  >`
    WITH bounds AS (
      SELECT ${calendar.today}::text AS today, ${calendar.recentStart}::text AS recent_day,
        ${calendar.previousStart}::text AS previous_day,
        ${calendar.recentInstant}::timestamptz AT TIME ZONE 'UTC' AS recent_instant,
        ${calendar.previousInstant}::timestamptz AT TIME ZONE 'UTC' AS previous_instant,
        ${new Date(nowMs)}::timestamptz AT TIME ZONE 'UTC' AS as_of,
        ${calendar.todayInstant}::timestamptz AT TIME ZONE 'UTC' AS today_instant
    ), raw AS (
      SELECT "habitId", "occurredAt", "createdAt", "opportunityKey", "id", "source",
        substring("opportunityKey" from '^(?:daily|session):([0-9]{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12][0-9]|3[01]))(?::|$)') AS day_key,
        "occurredAt" <= bounds.as_of AS known_as_of,
        CASE
          WHEN "outcomeState" IS NOT NULL THEN "outcomeState"::text
          WHEN "eligible" AND "completed" THEN 'DONE'
          WHEN "eligible" AND NOT "completed" THEN 'MISSED'
          WHEN NOT "eligible" AND NOT "completed" THEN 'NO_CUE'
          ELSE 'UNKNOWN'
        END AS state
      FROM "HabitEvent" CROSS JOIN bounds
      WHERE "habitId" IN (${ids}) AND "createdAt" <= bounds.as_of
    ), dated AS (
      SELECT raw.*,
        CASE WHEN day_key IS NOT NULL AND left(day_key, 4) <> '0000' THEN
          CASE WHEN to_char(make_date(left(day_key, 4)::int, substring(day_key from 6 for 2)::int, 1)
            + (right(day_key, 2)::int - 1), 'YYYY-MM-DD') = day_key THEN day_key END
        END AS local_day
      FROM raw
    ), normalized AS (
      SELECT dated.*,
        known_as_of AND CASE WHEN local_day IS NOT NULL THEN local_day = bounds.today
          ELSE "occurredAt" >= bounds.today_instant END AS is_today,
        CASE WHEN local_day IS NOT NULL THEN
          CASE
            -- An explicit historical assistant date can carry a synthetic UTC noon.
            WHEN NOT known_as_of AND NOT ("source" = 'assistant' AND local_day < bounds.today) THEN NULL
            WHEN local_day BETWEEN bounds.recent_day AND bounds.today THEN 'recent'
            WHEN local_day >= bounds.previous_day AND local_day < bounds.recent_day THEN 'previous' END
          WHEN known_as_of AND "occurredAt" >= bounds.recent_instant THEN 'recent'
          WHEN known_as_of AND "occurredAt" >= bounds.previous_instant THEN 'previous'
        END AS week_bucket
      FROM dated CROSS JOIN bounds
    )
    SELECT total.*, sample."recentGroups"
    FROM (
      SELECT "habitId", (COUNT(*) FILTER (WHERE known_as_of))::int AS eligible,
        (COUNT(*) FILTER (WHERE known_as_of AND state = 'DONE'))::int AS completed,
        MAX("occurredAt") FILTER (WHERE known_as_of AND state = 'DONE') AS "lastCompletedAt",
        MAX("createdAt") FILTER (WHERE known_as_of AND state = 'DONE') AS "lastCompletedRecordedAt",
        (ARRAY_AGG("opportunityKey" ORDER BY "occurredAt" DESC, "id" DESC)
          FILTER (WHERE known_as_of AND state = 'DONE'))[1] AS "lastCompletedOpportunityKey",
        (COUNT(*) FILTER (WHERE is_today))::int AS "todayEligible",
        (COUNT(*) FILTER (WHERE is_today AND state = 'DONE'))::int AS "todayCompleted",
        (COUNT(*) FILTER (WHERE week_bucket = 'recent'))::int AS "recentWindowEligible",
        (COUNT(*) FILTER (WHERE week_bucket = 'recent' AND state = 'DONE'))::int AS "recentWindowCompleted",
        (COUNT(*) FILTER (WHERE week_bucket = 'previous'))::int AS "previousWindowEligible",
        (COUNT(*) FILTER (WHERE week_bucket = 'previous' AND state = 'DONE'))::int AS "previousWindowCompleted"
      FROM normalized
      WHERE state IN ('DONE', 'MISSED')
      GROUP BY "habitId"
    ) AS total
    CROSS JOIN LATERAL (
      SELECT COALESCE(JSON_AGG(JSON_BUILD_OBJECT('eligible', eligible, 'completed', completed)
        ORDER BY "occurredAt" DESC), '[]'::json) AS "recentGroups"
      FROM (
        SELECT "occurredAt", COUNT(*)::int AS eligible,
          (COUNT(*) FILTER (WHERE state = 'DONE'))::int AS completed
        FROM normalized AS event
        WHERE event."habitId" = total."habitId" AND known_as_of AND state IN ('DONE', 'MISSED')
        GROUP BY "occurredAt"
        ORDER BY "occurredAt" DESC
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
      ...(group.todayEligible !== undefined && group.todayCompleted !== undefined
        ? { today: { eligible: group.todayEligible, completed: group.todayCompleted } } : {}),
      recent: { eligible: group.recentWindowEligible ?? 0, completed: group.recentWindowCompleted ?? 0 },
      previous: { eligible: group.previousWindowEligible ?? 0, completed: group.previousWindowCompleted ?? 0 },
      recentOpportunities: recentHabitOpportunities(group.recentGroups)
    });
  }
  return counts;
}

export async function listOwnHabits(userId: string, db = getDb()) {
  // One indexed query. No N+1 event fetches, no cross-user joins.
  return db.habit.findMany({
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
// Only expose the three user-facing excerpts, never the internal context or
// assessment metadata. Keep a 60-row response inside the desktop transport limit.
export function habitRecordExcerpts(context: Prisma.JsonValue, reflection: { sourceQuote: string | null; note: string | null } | null) {
  const data = context && typeof context === "object" && !Array.isArray(context) ? context : {};
  function excerpt(value: unknown) {
    if (typeof value !== "string" || !value.trim()) return null;
    const chars = Array.from(value.trim());
    return chars.length > 160 ? chars.slice(0, 160).join("") + "…" : value.trim();
  }
  return { sourceQuote: excerpt(data.sourceQuote), timingAmendmentQuote: excerpt(data.timingAmendmentQuote),
    reflectionQuote: excerpt(reflection?.sourceQuote ?? reflection?.note) };
}

export async function listOwnEvents(userId: string, habitId: string) {
  const own = await findOwnHabit(userId, habitId);
  if (!own) return null;
  const events = await getDb().habitEvent.findMany({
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
      context: true,
      reflection: { select: { sourceQuote: true, note: true } },
      occurredAt: true,
      createdAt: true,
      revision: true
    }
  });
  return events.map(({ context, reflection, ...event }) => ({ ...event, ...habitRecordExcerpts(context, reflection) }));
}
