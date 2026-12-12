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

test("equal-time conflicts are omitted independently for initiation and execution", () => {
  const high = ratings([4])[0]!;
  for (const dimension of ["initiation", "execution"] as const) {
    const low = { ...high, [dimension]: 0 };
    const other = dimension === "initiation" ? "execution" : "initiation";
    for (const entries of [[high, low], [low, high, low]]) {
      const result = calculateHabitDynamics({ nowMs: DAY, ratings: entries, opportunities: [] });
      assert.equal(result[dimension].evidenceDays, 0);
      assert.equal(result[dimension].level, null);
      assert.equal(result[other].evidenceDays, 1);
      assert.equal(result[other].level, 4);
    }
  }
});

const stableHistory = (daysAgo: number[]) => {
  const nowMs = 100 * DAY;
  const direct = daysAgo.map(age => ({
    ...ratings([4])[0]!, atMs: nowMs - age * DAY,
    localDate: new Date(nowMs - age * DAY).toISOString().slice(0, 10)
  }));
  const opportunities = Array.from({ length: 30 }, (_, i) => ({ atMs: nowMs - i * DAY, state: "done" as const }));
  return { nowMs, ratings: direct, opportunities };
};

test("frequent direct ratings retain sustained support outside the twelve-day scoring sample", () => {
  const daily = Array.from({ length: 30 }, (_, i) => i);
  const input = stableHistory(daily);
  const result = calculateHabitDynamics(input);
  const short = calculateHabitDynamics(stableHistory(daily.slice(0, 12)));
  assert.equal(short.lifecycle, "forming");
  assert.equal(result.lifecycle, "maintaining");
  assert.equal(result.initiation.evidenceDays, 12);
  assert.deepEqual(result.initiation, short.initiation);
  assert.deepEqual(result.execution, short.execution);
});

test("an isolated older cluster does not turn three recent direct ratings into sustained maintenance", () => {
  const input = stableHistory([0, 7, 14, 60, 65]);
  assert.equal(calculateHabitDynamics(input).lifecycle, "forming");
  assert.equal(calculateHabitDynamics(stableHistory([0, 7, 14, 44])).lifecycle, "maintaining");
  assert.equal(calculateHabitDynamics(stableHistory([0, 7, 14, 45])).lifecycle, "forming");
  const extra = stableHistory([4]).ratings[0]!;
  const executionOnly = { ...extra, initiation: null };
  const ai = { ...extra, source: "ai_interpretation" as const };
  assert.equal(calculateHabitDynamics({ ...input, ratings: [...input.ratings, executionOnly, ai] }).lifecycle, "forming");
});

test("the minimum support span uses local dates even when elapsed time falls short by an hour", () => {
  const input = stableHistory([0, 4, 8, 14]);
  input.ratings[3]!.atMs += DAY / 24;
  assert.equal(calculateHabitDynamics(input).lifecycle, "maintaining");
});

test("a stable run of difficult starts does not count as maintaining natural initiation", () => {
  const history = stableHistory(Array.from({ length: 12 }, (_, i) => 2 * i));
  for (const level of [0, 1, 2, 3, 4] as const) {
    const result = calculateHabitDynamics({ ...history, ratings: history.ratings.map((row, i) =>
      i < 3 ? { ...row, initiation: level } : row) });
    assert.equal(result.initiation.median, 4, "historical median stays descriptive");
    assert.equal(result.initiation.trend, "stable");
    assert.equal(result.lifecycle === "maintaining", level >= 3, `recent level ${level}`);
  }
});

test("disconnected or stale observations cannot supply a current decline or recovery", () => {
  const run = (ages: number[], levels: (0 | 1 | 2 | 3 | 4)[]) => {
    const input = stableHistory(ages);
    return calculateHabitDynamics({ ...input, ratings: input.ratings.map((row, i) =>
      ({ ...row, initiation: levels[i]! })) });
  };
  const single = run([80, 79, 78, 0], [4, 4, 3, 1]);
  assert.equal(single.initiation.trend, "unknown");
  assert.equal(single.initiation.evidenceDays, 4);
  assert.equal(single.initiation.median, 3.5);
  assert.equal(run([80, 2, 1, 0], [4, 4, 3, 1]).lifecycle, "suspected_decline");
  assert.equal(run([3, 2, 1, 0], [4, 4, 3, 1]).lifecycle, "declining");
  assert.equal(run([80, 79, 78, 2, 1, 0], [4, 3, 1, 1, 2, 3]).initiation.trend, "growing");
  const stale = run([80, 79, 78], [4, 3, 1]);
  assert.equal(stale.initiation.trend, "unknown");
  assert.equal(stale.lifecycle, "unknown");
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

test("the recent opportunity boundary cannot decide maintenance by input order", () => {
  const history = stableHistory([0, 7, 14, 21]);
  const newer = history.opportunities.slice(0, 11).map((row, i) =>
    ({ ...row, state: i < 8 ? "done" as const : "missed" as const }));
  const tie = (["done", "missed", "no_cue", "unknown"] as const).map(state =>
    ({ atMs: history.nowMs - 12 * DAY, state }));
  const older = { atMs: history.nowMs - 13 * DAY, state: "missed" as const };
  const run = (rows: typeof tie) => calculateHabitDynamics({ ...history,
    opportunities: [...newer, ...rows, older] });
  const result = run(tie);
  assert.deepEqual(result, run([...tie].reverse()));
  assert.deepEqual(result.history, { eligible: 14, completed: 9 });
  assert.equal(result.stability.recentEligible, 11);
  assert.equal(result.stability.recentCompleted, 8);
  assert.equal(result.lifecycle, "maintaining");
  const uniform = run([tie[1]!, tie[1]!]);
  assert.equal(uniform.stability.recentEligible, 12);
  assert.equal(uniform.stability.recentCompleted, 8);
  assert.equal(uniform.lifecycle, "forming");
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
