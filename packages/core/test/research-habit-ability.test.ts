import test from "node:test";
import assert from "node:assert/strict";
import {
  alignLagWindows,
  clusterBootstrapByUser,
  estimateLaggedAssociation
} from "../src/research-habit-ability.js";

const DAY = 86_400_000;

test("lag alignment only uses earlier practice windows", () => {
  const rows = [
    { userId: "a", atMs: 0, practice: 1, ability: 0 },
    { userId: "a", atMs: 10 * DAY, practice: 2, ability: 1 },
    { userId: "a", atMs: 20 * DAY, practice: 3, ability: 2 }
  ];
  const aligned = alignLagWindows(rows, 5, 5);
  const last = aligned.find((row) => row.atMs === 20 * DAY);
  assert.equal(last?.practice, 2);
  assert.equal(last?.ability, 2);
});

test("too few users return insufficient evidence", () => {
  const rows = Array.from({ length: 4 }, (_, user) =>
    Array.from({ length: 6 }, (_, time) => ({
      userId: `u${user}`,
      atMs: time * 10 * DAY,
      practice: time,
      ability: time
    }))
  ).flat();
  const result = estimateLaggedAssociation({ rows, lagDays: 5, windowDays: 5 });
  assert.equal(result.estimate, null);
  assert.equal(result.interpretation, "insufficient_evidence");
});

test("synthetic within-user association is predictive not causal", () => {
  const rows = Array.from({ length: 8 }, (_, user) =>
    Array.from({ length: 10 }, (_, time) => ({
      userId: `u${user}`,
      atMs: time * 10 * DAY,
      practice: time + (user % 2) * 0.1,
      ability: 0.8 * time + (user % 3) * 0.2
    }))
  ).flat();
  const result = estimateLaggedAssociation({ rows, lagDays: 5, windowDays: 5 });
  assert.ok(result.estimate !== null && result.estimate > 0.8);
  assert.equal(result.interpretation, "predictive_association");
  assert.ok(result.ciLow !== null && result.ciHigh !== null);
});

test("cluster bootstrap is deterministic", () => {
  const values = Array.from({ length: 10 }, (_, index) => ({
    userId: `u${index}`,
    value: index / 10
  }));
  assert.deepEqual(clusterBootstrapByUser(values, 500, 1), clusterBootstrapByUser(values, 500, 1));
});
