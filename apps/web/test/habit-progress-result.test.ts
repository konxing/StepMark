import assert from "node:assert/strict";
import test from "node:test";
import type { Prisma } from "../src/generated/prisma/client";
import { authorizeAssistantCommand } from "../src/server/assistant-command";
import { executeAssistantHabitAction } from "../src/server/assistant-habit-actions";
import { readHabitGrowthSummaries } from "../src/server/habit-growth-summary";
import { habitProgressResult, readHabitProgressResults } from "../src/server/habit-progress-result";
import type { OpportunityCounts } from "../src/server/habit-service";

const habit = { id: "00000000-0000-4000-8000-000000000040", title: "验证一条猜想", reviewEnabled: false,
  action: "用一条反例核对猜想", cue: "遇到疑问", associations: [] };
const counts: OpportunityCounts = { completed: 1, eligible: 1, lastCompletedAtMs: Date.parse("2026-10-01T12:00:00Z"),
  lastCompletedLocalDate: "2026-10-01", lastCompletedRecordedAtMs: Date.parse("2026-12-09T12:00:00Z"),
  recentOpportunities: { completed: 1, eligible: 1 }, recent: { eligible: 0, completed: 0 }, previous: { eligible: 0, completed: 0 } };

test("a newly saved backfill retains occurrence freshness independently from completion and natural initiation", () => {
  const nowMs = Date.parse("2026-12-09T13:00:00Z");
  const empty = habitProgressResult({ habitId: habit.id, reviewEnabled: false, counts, nowMs, observations: [] });
  assert.equal(empty.execution.completed, 1);
  assert.equal(empty.execution.today, undefined);
  assert.equal(empty.execution.lastLocalDate, "2026-10-01");
  assert.equal(empty.execution.lastRecordedAt, "2026-12-09T12:00:00.000Z");
  assert.equal(empty.naturalInitiation.evidenceDays, 0);
  assert.equal(empty.freshness.status, "unknown");
  const rated = habitProgressResult({ habitId: habit.id, reviewEnabled: false, counts, nowMs,
    observations: [{ atMs: Date.parse("2026-10-01T12:00:00Z"), recordedAtMs: Date.parse("2026-12-09T12:00:00Z"),
      localDate: "2026-10-01", level: 3, source: "self_report", confidence: 1 }] });
  assert.equal(rated.freshness.status, "historical");
  assert.equal(rated.naturalInitiation.lastLocalDate, "2026-10-01");
  assert.equal(rated.freshness.lastRecordedAt, "2026-12-09T12:00:00.000Z");
  assert.equal(rated.lastRatingAt, "2026-10-01T12:00:00.000Z");
  assert.match(rated.interpretation, /not proof of improvement today/u);
});

test("today's known opportunities stay separate from a backfill recorded today and from an unavailable count", () => {
  const nowMs = Date.parse("2026-12-09T13:00:00Z");
  const result = habitProgressResult({ habitId: habit.id, reviewEnabled: false, nowMs, observations: [],
    counts: { ...counts, today: { eligible: 0, completed: 0 } } });
  assert.equal(result.execution.completed, 1);
  assert.deepEqual(result.execution.today, { eligible: 0, completed: 0 });
});

test("morning no-opportunity, evening completion and its retelling produce one completion through actual actions and shared readers", async () => {
  type Event = { id: string; habitId: string; opportunityKey: string; eligible: boolean; completed: boolean;
    occurredAt: Date; createdAt: Date; outcomeState: string; revision: number; reflection: null };
  const events: Event[] = [];
  let job: Record<string, unknown> = {};
  const tx = {
    habit: {
      findFirst: async () => habit,
      findMany: async ({ select }: { select: Record<string, any> }) =>
        select.reflections ? [{ id: habit.id, reflections: [] }] : [habit]
    },
    habitEvent: {
      findUnique: async ({ where }: { where: { habitId_opportunityKey: { opportunityKey: string } } }) =>
        events.find(row => row.opportunityKey === where.habitId_opportunityKey.opportunityKey) ?? null,
      findMany: async () => events,
      create: async ({ data }: { data: Omit<Event, "id" | "createdAt" | "revision" | "reflection"> }) => {
        const event = { ...data, id: `event-${events.length + 1}`, revision: 0, createdAt: new Date(), reflection: null };
        events.push(event); return event;
      }
    },
    modelFitJob: {
      count: async () => 0,
      createMany: async ({ data }: { data: Record<string, unknown> }) => {
        job = { ...data, id: "queue-fixture", status: "PENDING", requestedRevision: 1 }; return { count: 1 };
      },
      findFirst: async () => job
    },
    $executeRaw: async () => 0,
    $queryRaw: async () => {
      const done = events.filter(row => row.outcomeState === "DONE");
      const eligible = events.filter(row => row.outcomeState === "DONE" || row.outcomeState === "MISSED");
      const latest = done.at(-1);
      return [{ habitId: habit.id, completed: done.length, eligible: eligible.length,
        lastCompletedAt: latest?.occurredAt ?? null, lastCompletedRecordedAt: latest?.createdAt ?? null,
        lastCompletedOpportunityKey: latest?.opportunityKey ?? null,
        recentGroups: eligible.length ? [{ eligible: eligible.length, completed: done.length }] : [],
        recentWindowEligible: eligible.length, recentWindowCompleted: done.length,
        previousWindowEligible: 0, previousWindowCompleted: 0 }];
    },
    habitReflection: { findMany: async () => [] }
  } as unknown as Prisma.TransactionClient;
  const base = { intent: "record_opportunity", habitId: habit.id, title: null, action: null, cue: null,
    status: "no_cue", when: "yesterday", occurredOn: "2026-12-08", initiationLevel: null,
    confidence: .99, quote: null, reply: "", requestRefit: false };
  for (const [message, status] of [["昨天上午还没遇到机会", "no_cue"], ["昨天晚上做了", "done"],
    ["补充：昨天晚上做了，说的是同一次", "done"]] as const) {
    const command = authorizeAssistantCommand({ ...base, status }, message, [habit],
      [{ role: "assistant", text: `「${habit.title}」遇到机会了吗？` }]);
    assert.equal(command.intent, "record_opportunity", command.reply);
    const result = await executeAssistantHabitAction({ tx, userId: "owner", localDate: "2026-12-09",
      message, model: "offline-fixture", command });
    assert.ok(result);
  }
  assert.equal(events.length, 2, "no-cue note and one actual opportunity retain distinct source records");
  assert.equal(events[0]?.outcomeState, "NO_CUE");
  assert.equal(events[1]?.outcomeState, "DONE");
  assert.equal(events[1]?.opportunityKey, "session:2026-12-08:evening");
  const nowMs = Date.now() + 1000;
  const detail = (await readHabitProgressResults(tx, "owner", [habit], nowMs)).get(habit.id)!;
  const summary = (await readHabitGrowthSummaries(tx, "owner", [habit.id], new Date(nowMs))).get(habit.id)!;
  assert.equal(detail.execution.completed, 1);
  assert.equal(detail.execution.eligible, 1);
  assert.equal(detail.execution.lastLocalDate, "2026-12-08");
  assert.equal(detail.naturalInitiation.evidenceDays, 0, "doing something does not establish automaticity");
  assert.equal(detail.freshness.status, "unknown");
  assert.deepEqual(summary.execution, detail.execution);
  assert.deepEqual(summary.naturalInitiation, detail.naturalInitiation);
  assert.deepEqual(summary.freshness, detail.freshness);
  assert.equal(summary.needsFeedback, true, "completion without a startup report is easy to find");
  assert.equal(summary.progress, detail.progress);
});
