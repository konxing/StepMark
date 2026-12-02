import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import { resolveHabitPredictions } from "../src/server/prediction-record-service";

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
    revision: number;
    timePrecision: string;
  }[]
) {
  const updates: any[] = [];
  const db: any = {
    predictionRecord: {
      findMany: async ({ where, take }: any) => {
        const rows = predictions.filter((row) =>
          row.status === where.status && !where.userId ? true : row.userId === where.userId
        );
        // Prisma returns only rows whose target window has closed.
        return rows.filter((row) => row.targetThrough < where.targetThrough.lt).slice(0, take);
      },
      updateMany: async ({ where, data }: any) => {
        updates.push({ where, data });
        return { count: 1 };
      }
    },
    habitReflection: {
      findMany: async ({ where }: any) => {
        if (where.event) return [];
        const range = where.observedAt ?? {};
        return reflections.filter((row) =>
          (!range.gte || row.observedAt >= range.gte) &&
          (!range.lte || row.observedAt <= range.lte)
        );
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
