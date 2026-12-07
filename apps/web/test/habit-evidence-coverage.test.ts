import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import { readHabitEvidenceCoverage } from "../src/server/habit-evidence-coverage";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";

function fakeDb(
  rows: { id: string; initiationLevel: number; observedAt: Date }[],
  owned = true,
  lastPromptAt: Date | null = null,
  events: { total: number; unknown: number } = { total: 0, unknown: 0 }
) {
  const db: any = {
    habit: { findFirst: async () => (owned ? { id: habitId } : null) },
    habitReflection: {
      findMany: async (query: any) => {
        if (query.where.aiStatus === "COMPLETED") return [];
        if (query.where.eventId !== null) return [];
        return rows.map((row) => ({ ...row, revision: 0, createdAt: row.observedAt }));
      }
    },
    assistantAction: {
      findFirst: async () => (lastPromptAt ? { createdAt: lastPromptAt } : null)
    },
    habitEvent: {
      count: async (query: any) =>
        query.where.outcomeState === "UNKNOWN" ? events.unknown : events.total
    }
  };
  return db as PrismaClient;
}

function reflections(days: number) {
  const levels = [4, 3, 1, 2, 3, 4];
  return Array.from({ length: days }, (_, index) => ({
    id: `r-${index}`,
    initiationLevel: levels[index % levels.length]!,
    observedAt: new Date((index + 1) * DAY)
  }));
}

test("well-covered evidence reports a low gap without prompting", async () => {
  const report = await readHabitEvidenceCoverage(fakeDb(reflections(40)), {
    userId,
    habitId
  });
  assert.ok(report);
  assert.equal(report.usable, true);
  assert.ok(report.observedDays >= 20);
  assert.ok(report.comparableRatings > 0);
  assert.ok(report.gap!.score < 0.5);
  assert.equal(report.gap!.shouldAsk, false);
});

test("sparse evidence is reported as insufficient instead of a fabricated score", async () => {
  const report = await readHabitEvidenceCoverage(fakeDb(reflections(3)), {
    userId,
    habitId
  });
  assert.ok(report);
  assert.equal(report.usable, false);
  assert.equal(report.reason, "insufficient_or_unidentifiable_evidence");
  assert.equal(report.gap, null);
});

test("another user's habit is not readable", async () => {
  const report = await readHabitEvidenceCoverage(fakeDb(reflections(40), false), {
    userId,
    habitId
  });
  assert.equal(report, null);
});

test("a recently asked question puts the gap report in cooldown", async () => {
  const nowMs = 60 * DAY;
  const recent = await readHabitEvidenceCoverage(
    fakeDb(reflections(40), true, new Date(nowMs - 60 * 60 * 1000)),
    { userId, habitId, nowMs }
  );
  assert.ok(recent?.gap);
  assert.equal(recent.gap.shouldAsk, false);
  assert.ok(recent.gap.reasons.includes("cooldown_active"));

  const expired = await readHabitEvidenceCoverage(
    fakeDb(reflections(40), true, new Date(nowMs - 2 * DAY)),
    { userId, habitId, nowMs }
  );
  assert.ok(expired?.gap);
  assert.equal(expired.gap.reasons.includes("cooldown_active"), false);
});

test("unknown outcomes are measured from real opportunities instead of assumed zero", async () => {
  const report = await readHabitEvidenceCoverage(
    fakeDb(reflections(40), true, null, { total: 4, unknown: 1 }),
    { userId, habitId }
  );
  assert.ok(report?.gap);
  const rates = (
    report as {
      evidenceRates: {
        opportunityCount: number;
        unknownOpportunities: number;
        unknownRate: number;
        conflictPairs: number;
      };
    }
  ).evidenceRates;
  assert.equal(rates.opportunityCount, 4);
  assert.equal(rates.unknownOpportunities, 1);
  assert.equal(rates.unknownRate, 0.25);
  assert.equal(rates.conflictPairs, 0);
  assert.ok(report.gap.reasons.includes("unknown_states"));
});
