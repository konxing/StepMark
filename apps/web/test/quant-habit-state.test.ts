import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateHabitShadowState,
  deriveHabitStateObservations
} from "../src/server/quant-habit-state.js";

const prior = {
  alpha: 0.05,
  beta: 0.05,
  rho: 0.05,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5] as const
};

test("transition derivation uses observed rating changes only", () => {
  const rows = [
    { atMs: 0, level: 3 },
    { atMs: 1, level: 1 },
    { atMs: 2, level: 2 },
    { atMs: 3, level: 3 },
    { atMs: 4, level: 3 }
  ];
  assert.deepEqual(
    deriveHabitStateObservations(rows).map((row) => row.transition),
    ["none", "none", "none", "recovery", "none"]
  );
});

test("undated observations do not enter longitudinal state", () => {
  const observations = deriveHabitStateObservations([
    { atMs: null, level: 4 },
    { atMs: 1, level: 3 }
  ]);
  assert.equal(observations.length, 1);
  assert.equal(observations[0]?.atMs, 1);
});

test("late-entered, corrected and deleted reflections are replayed by occurrence date", () => {
  const chronological = [
    { atMs: 0, level: 3 },
    { atMs: 1, level: 1 },
    { atMs: 2, level: 2 },
    { atMs: 3, level: 3 }
  ];
  const snapshot = (rows: typeof chronological) =>
    calculateHabitShadowState(deriveHabitStateObservations(rows), prior);
  const original = snapshot(chronological)!;
  assert.deepEqual(snapshot([chronological[3]!, ...chronological.slice(0, 3)]), original);
  assert.equal(original.stateAtMs, 3);
  assert.equal(original.lastEvidenceAtMs, 3);
  const corrected = snapshot([{ atMs: 2, level: 1 }, chronological[0]!, chronological[1]!, chronological[3]!]);
  assert.notEqual(corrected?.mean, original.mean);
  const deleted = snapshot(chronological.slice(0, -1));
  assert.equal(deleted?.stateAtMs, 2);
});

test("active personal parameters change the shadow state", () => {
  const observations = [
    { atMs: 0, level: 1 as const, transition: "none" as const },
    { atMs: 1, level: 2 as const, transition: "reinforcement" as const },
    { atMs: 2, level: 3 as const, transition: "reinforcement" as const }
  ];
  const baseline = calculateHabitShadowState(observations, prior, {});
  const personalized = calculateHabitShadowState(observations, prior, { alpha: 0.3 });
  assert.ok(baseline && personalized);
  assert.ok(personalized.mean > baseline.mean);
  assert.equal(personalized.parameterSource, "active");
  assert.equal(baseline.parameterSource, "prior");
});

test("no direct observations produce no shadow state", () => {
  assert.equal(calculateHabitShadowState([], prior, {}), null);
});
