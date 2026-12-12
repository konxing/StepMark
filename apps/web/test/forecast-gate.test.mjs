import assert from "node:assert/strict";
import test from "node:test";
import { auditGate, reviewHistory } from "../scripts/audit-forecast-gate.mjs";

test("a future score and its date cannot affect issuance, including an unfavourable result", () => {
  // Branch fixture only. The history is deliberately eligible for a prediction.
  const ratings = [0, 1, 3, 1, 4, 1, 2, 1, 4, 0, 4, 3, 3, 2, 0, 0, 1, 1, 2, 2, 0, 1, 1, 2];
  const rows = ratings.map((level, i) => ({ day: i * 3, score: [0, 15, 35, 70, 100][level] }));
  const good = reviewHistory([...rows, { day: 72, score: 25 }]).at(-1);
  const bad = reviewHistory([...rows, { day: 100, score: 100 }]).at(-1);
  assert.ok(good.issued && bad.issued);
  assert.equal(Math.round(good.errors.combined - bad.errors.combined), 75);
});

test("no issued forecasts means no error estimate, not perfect accuracy", () => {
  const summary = auditGate([Array.from({ length: 90 }, (_, day) => ({ day, score: 50 }))]);
  assert.equal(summary.heldOut, 27);
  assert.equal(summary.eligible.targets, 27);
  assert.equal(summary.coverageOfEligible, 0);
  assert.equal(summary.issued.metrics, null);
});
