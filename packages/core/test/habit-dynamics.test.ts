import test from "node:test";
import assert from "node:assert/strict";
import { calculateHabitDynamics } from "../src/habit-dynamics.js";

const DAY = 86_400_000;
const ratings = (levels: readonly number[]) =>
  levels.map((level, index) => ({
    atMs: index * DAY,
    localDate: new Date(index * DAY).toISOString().slice(0, 10),
    initiation: level as 0 | 1 | 2 | 3 | 4,
    execution: level as 0 | 1 | 2 | 3 | 4,
    source: "self_report" as const,
    confidence: 1
  }));

test("90 forced completions do not establish automaticity", () => {
  const result = calculateHabitDynamics({
    nowMs: 100 * DAY,
    ratings: ratings([0, 0, 0]),
    opportunities: Array.from({ length: 90 }, (_, index) => ({
      atMs: index * DAY,
      state: "done" as const
    }))
  });
  assert.equal(result.initiation.level, 0);
  assert.equal(result.lifecycle, "unknown");
  assert.equal(result.history.completed, 90);
});

test("few natural starts are recognized but evidence remains limited", () => {
  const result = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: ratings([3, 4, 3]),
    opportunities: []
  });
  assert.equal(result.initiation.median, 3);
  assert.equal(result.evidenceLevel, "limited");
});

test("decline and recovery require repeated comparable observations", () => {
  const decline = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: ratings([4, 3, 1]),
    opportunities: []
  });
  assert.equal(decline.initiation.trend, "declining");
  const recovery = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: ratings([4, 2, 1, 2, 3]),
    opportunities: []
  });
  assert.equal(recovery.initiation.trend, "recovering");
  assert.equal(recovery.lifecycle, "recovering");
});

test("missing days do not reduce the last reliable state", () => {
  const result = calculateHabitDynamics({
    nowMs: 400 * DAY,
    ratings: ratings([4, 4, 4]),
    opportunities: []
  });
  assert.equal(result.initiation.level, 4);
  assert.equal(result.initiation.stale, true);
  assert.ok(result.uncertainty > 0);
  assert.notEqual(result.lifecycle, "declining");
});

test("no cue and unknown outcomes are not execution failures", () => {
  const result = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: [],
    opportunities: [
      { atMs: DAY, state: "done" },
      { atMs: 2 * DAY, state: "no_cue" },
      { atMs: 3 * DAY, state: "unknown" },
      { atMs: 4 * DAY, state: "missed" }
    ]
  });
  assert.equal(result.stability.eligible, 2);
  assert.equal(result.stability.completed, 1);
  assert.equal(result.stability.rate, 0.5);
  assert.equal(result.history.completed, 1);
});

test("AI interpretations never become direct automaticity ratings", () => {
  const result = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: ratings([4, 4, 4]).map((row) => ({ ...row, source: "ai_interpretation" as const })),
    opportunities: []
  });
  assert.equal(result.initiation.level, null);
  assert.equal(result.initiation.evidenceDays, 0);
});

test("initiation and execution have separate days, freshness and ordinal summaries", () => {
  const early = ratings([0, 4]).map((row) => ({ ...row, execution: null }));
  const late = Array.from({ length: 14 }, (_, i) => ({
    ...ratings([3])[0]!,
    initiation: null,
    execution: 3 as const,
    atMs: (70 + i) * DAY,
    localDate: new Date((70 + i) * DAY).toISOString().slice(0, 10)
  }));
  const result = calculateHabitDynamics({
    nowMs: 90 * DAY,
    ratings: [...early, ...late],
    opportunities: []
  });
  assert.deepEqual(result.initiation.medianRange, [0, 4]);
  assert.equal(result.initiation.evidenceDays, 2);
  assert.equal(result.execution.evidenceDays, 12);
  assert.equal(result.initiation.stale, true);
  assert.equal(result.lifecycle, "unknown");
});

test("context stability requires repeated tagged evidence", () => {
  const result = calculateHabitDynamics({
    nowMs: 10 * DAY,
    ratings: ratings([3, 3, 3]),
    opportunities: Array.from({ length: 6 }, (_, index) => ({
      atMs: index * DAY,
      state: "done" as const,
      contextTag: "after_dinner"
    }))
  });
  assert.equal(result.context.stability, "strong");
  assert.equal(result.context.dominantTag, "after_dinner");
});
