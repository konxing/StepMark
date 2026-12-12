import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import { issueHabitPredictions, resolveHabitPredictions } from "../src/server/prediction-record-service";
import { createHash } from "node:crypto";
import { orderedLogLoss } from "@stepmark/core";

const DAY = 86_400_000;
const userId = "00000000-0000-4000-8000-000000000001";
const habitId = "00000000-0000-4000-8000-000000000002";
const now = new Date(40 * DAY);

type Row = {
  id: string;
  userId: string;
  subjectId: string;
  targetFrom: Date;
  targetThrough: Date;
  distribution: number[];
  status: string;
};

function fakeDb(
  predictions: Row[],
  reflections: {
    id: string;
    habitId: string;
    initiationLevel: number;
    observedAt: Date;
    createdAt?: Date;
    revision: number;
    timePrecision: string;
  }[]
) {
  const updates: any[] = [];
  const db: any = {
    predictionRecord: {
      findMany: async ({ where, take }: any) => {
        assert.equal(where.subjectType, "habit");
        assert.equal(where.targetDefinition, "habit_initiation_next_day_ordinal");
        const rows = predictions.filter(row => row.status === where.status && (!where.userId || row.userId === where.userId));
        // Prisma returns only rows whose target window has closed.
        return rows.filter((row) => row.targetThrough < where.targetThrough.lt).slice(0, take);
      },
      updateMany: async ({ where, data }: any) => {
        updates.push({ where, data });
        return { count: 1 };
      }
    },
    habitReflection: {
      findMany: async ({ where, take }: any) => {
        if (where.event) return [];
        const range = where.observedAt ?? {};
        return reflections.filter((row) =>
          (!where.createdAt || (row.createdAt ?? row.observedAt) <= where.createdAt.lte) &&
          (!range.gte || row.observedAt >= range.gte) &&
          (!range.lte || row.observedAt <= range.lte) &&
          row.initiationLevel !== where.initiationLevel.not
        ).sort((a,b) => b.observedAt.getTime() - a.observedAt.getTime() || b.id.localeCompare(a.id)).slice(0, take);
      }
    }
  };
  return { db: db as PrismaClient, updates };
}

function prediction(overrides: Partial<Row> = {}): Row {
  return {
    id: "pred-1",
    userId,
    subjectId: habitId,
    targetFrom: new Date(39 * DAY),
    targetThrough: new Date(40 * DAY - 1),
    distribution: [0.1, 0.2, 0.4, 0.2, 0.1],
    status: "PENDING",
    ...overrides
  };
}

test("closed windows are scored against the realized day and never reopened", async () => {
  const { db, updates } = fakeDb(
    [prediction()],
    [{
      id: "r-40",
      habitId,
      initiationLevel: 2,
      observedAt: new Date(39 * DAY + 3600_000),
      revision: 0,
      timePrecision: "day"
    }]
  );
  const summary = await resolveHabitPredictions(db, { now, limit: 10 });

  assert.equal(summary.scored, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].where.status, "PENDING");
  assert.equal(updates[0].data.status, "SCORED");
  assert.equal(updates[0].data.realizedLevel, 2);
  assert.ok(Math.abs(updates[0].data.ordinalLogLoss - -Math.log(0.4)) < 1e-9);
  assert.equal(updates[0].data.outcomeEvidenceId, "r-40");
});

test("future windows are not scored and predictions without an outcome stay pending", async () => {
  const { db, updates } = fakeDb(
    [
      prediction({ id: "future", targetThrough: new Date(50 * DAY) }),
      prediction({ id: "no-outcome" })
    ],
    []
  );
  const summary = await resolveHabitPredictions(db, { now, limit: 10 });
  assert.equal(summary.scored, 0);
  assert.equal(updates.length, 0);
});

function rating(id: string, initiationLevel: number, hour = 1) {
  return { id, habitId, initiationLevel, observedAt: new Date(39 * DAY + hour * 3600_000), revision: 0, timePrecision: "exact" };
}

test("delayed settlement cannot use a backfill entered after the outcome grace period", async () => {
  const deadline = 42 * DAY - 1;
  const backfill = { ...rating("late", 4), createdAt: new Date(deadline + 1) };
  for (const [at, status] of [[41, "waiting"], [43, "missing"]] as const) {
    const { db } = fakeDb([prediction()], [backfill]);
    assert.equal((await resolveHabitPredictions(db, { now: new Date(at * DAY) }))[status], 1);
  }
  const { db, updates } = fakeDb([prediction()], [backfill,
    { ...rating("in-time", 1), createdAt: new Date(deadline) }]);
  assert.equal((await resolveHabitPredictions(db, { now: new Date(43 * DAY) })).scored, 1);
  assert.equal(updates[0].data.outcomeEvidenceId, "in-time");
});

test("a valid zero probability is a prediction miss and remains in the loss denominator", async () => {
  for (const probability of [0, 1e-40]) {
    const distribution = [1, 0, probability, 0, 0];
    const { db, updates } = fakeDb([prediction({ distribution })], [rating("actual", 2)]);
    const summary = await resolveHabitPredictions(db, { now });
    assert.deepEqual(summary, { scored: 1, invalid: 0, missing: 0, waiting: 0 });
    assert.equal(updates[0].data.ordinalLogLoss, orderedLogLoss(2, distribution));
    assert.equal(updates[0].data.outcomeEvidenceId, "actual");
  }
});

test("conflicting labels at the final time cannot be resolved by an arbitrary record ID", async () => {
  for (const rows of [
    [rating("a", 0), rating("z", 4)],
    [rating("a", 4), rating("z", 0)],
    [rating("a", 4), ...["b","c","d","e"].map(id => rating(id, 0))]
  ]) {
    const { db, updates } = fakeDb([prediction()], rows);
    const pending = await resolveHabitPredictions(db, { now });
    assert.deepEqual(pending, { scored: 0, invalid: 0, missing: 0, waiting: 1 });
    assert.equal(updates.length, 0);
    const closed = await resolveHabitPredictions(db, { now: new Date(43 * DAY) });
    assert.deepEqual(closed, { scored: 0, invalid: 1, missing: 0, waiting: 0 });
    assert.equal(updates[0].data.statusReason, "conflicting_outcome_levels");
    assert.equal(updates[0].data.ordinalLogLoss, undefined);
  }
});

test("the latest unambiguous label still supersedes earlier reports, with duplicates counting once", async () => {
  const { db, updates } = fakeDb([prediction()], [rating("first", 0), rating("second", 4), rating("a", 3, 2), rating("b", 3, 2)]);
  assert.equal((await resolveHabitPredictions(db, { now })).scored, 1);
  assert.equal(updates[0].data.realizedLevel, 3);
});

test("an incomplete distribution cannot turn a one-percent forecast into certainty", async () => {
  const { db, updates } = fakeDb([prediction({ distribution: [0, 0, 0.01, 0, 0] })], [rating("actual", 2)]);
  const result = await resolveHabitPredictions(db, { now });
  assert.equal(result.invalid, 1);
  assert.equal(updates[0].data.ordinalLogLoss, undefined);
  const inputHash = createHash("sha256").update("fixture").digest("hex");
  await assert.rejects(issueHabitPredictions(db, {
    userId, habitId, predictedAt: now, targetAtMs: 41 * DAY, inputRevision: 1, inputHash, inputRevisionText: "fixture",
    predictions: [{ predictionRole: "INCUMBENT", modelCode: "habit", modelVersion: "v1", parameterVersion: "test",
      configHash: inputHash, engineVersion: "v1", distribution: [0, 0, 0.01, 0, 0] }]
  }), /INVALID_DISTRIBUTION/);
});

test("numeric strings are not silently coerced into a valid distribution", async () => {
  const { db, updates } = fakeDb(
    [prediction({ distribution: ["0.1", "0.2", "0.4", "0.2", "0.1"] as unknown as number[] })],
    []
  );
  const summary = await resolveHabitPredictions(db, { now, limit: 10 });
  assert.equal(summary.scored, 0);
  assert.equal(summary.invalid, 1);
  assert.equal(updates[0].data.statusReason, "invalid_distribution");
});

test("an invalid stored distribution becomes terminally invalid without writing NaN", async () => {
  const { db, updates } = fakeDb(
    [prediction({ distribution: [1, 0] })],
    [{
      id: "r-40",
      habitId,
      initiationLevel: 2,
      observedAt: new Date(39 * DAY + 3600_000),
      revision: 0,
      timePrecision: "day"
    }]
  );
  const summary = await resolveHabitPredictions(db, { now, limit: 10 });
  assert.equal(summary.scored, 0);
  assert.equal(summary.invalid, 1);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "INVALID");
  assert.equal(updates[0].data.statusReason, "invalid_distribution");
  assert.equal(updates[0].data.ordinalLogLoss, undefined);
});
