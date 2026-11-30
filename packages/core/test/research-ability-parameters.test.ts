import test from "node:test";
import assert from "node:assert/strict";
import { studyAbilityVolatility } from "../src/research-ability-parameters.js";

const DAY = 86_400_000;
const parameters = {
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5] as const,
  calibrated: true
};

function observations(days: number) {
  return Array.from({ length: days }, (_, index) => ({
    id: `o${String(index).padStart(3, "0")}`,
    atMs: (index + 1) * DAY,
    level: (index % 5) as 0 | 1 | 2 | 3 | 4
  }));
}

test("q is selected on training data only and stays locked when future labels change", () => {
  const original = observations(24);
  const alteredFuture = original.map((row, index) =>
    index < 16 ? row : { ...row, level: ((row.level + 3) % 5) as 0 | 1 | 2 | 3 | 4 }
  );
  const first = studyAbilityVolatility({ observations: original, parameters });
  const second = studyAbilityVolatility({ observations: alteredFuture, parameters });

  assert.equal(first.selectionMethod, "expanding_inner_validation");
  assert.ok(first.innerValidationDays > 0);
  assert.equal(typeof first.selectedQ, "number");
  // The candidate is locked from the training window, so future labels cannot move it.
  assert.equal(second.selectedQ, first.selectedQ);
  assert.notEqual(second.candidateLoss, first.candidateLoss);
});

test("outer scoring uses a future window that is never part of inner validation", () => {
  const study = studyAbilityVolatility({ observations: observations(30), parameters });
  assert.ok(study.holdoutDays >= 8);
  assert.ok(study.innerValidationDays > 0);
  assert.ok(study.holdoutDays + 8 <= study.distinctDays);
  assert.ok(Number.isFinite(study.candidateLoss));
  assert.ok(Number.isFinite(study.baselineLoss));
  assert.equal(study.usable, study.q !== null);
  assert.ok(study.q === null || study.q === study.selectedQ);
});

test("too few days for an independent future window returns INCONCLUSIVE", () => {
  const study = studyAbilityVolatility({ observations: observations(12), parameters });
  assert.equal(study.usable, false);
  assert.equal(study.reason, "insufficient_or_uncalibrated_evidence");
  assert.equal(study.selectedQ, null);
  assert.equal(study.candidateLoss, null);
});

test("uncalibrated evidence is refused before any selection", () => {
  const study = studyAbilityVolatility({
    observations: observations(30),
    parameters: { ...parameters, calibrated: false }
  });
  assert.equal(study.usable, false);
  assert.equal(study.selectedQ, null);
  assert.equal(study.q, null);
});
