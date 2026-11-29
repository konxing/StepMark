import test from "node:test";
import assert from "node:assert/strict";
import {
  abilityAnchors,
  calculateAbilityEvidenceState,
  coreAbilityCodes
} from "../src/ability-evidence.js";

const item = (
  id: string,
  level: 0 | 1 | 2 | 3 | 4,
  atMs: number,
  overrides: Partial<{
    assistance: "independent" | "ai_assisted" | "tool_assisted" | "delegated" | "unknown";
    independentContribution: boolean;
    reviewStatus: "provisional" | "user_confirmed" | "system_verified" | "rejected";
    rubricVersion: string;
  }> = {}
) => ({
  id,
  atMs,
  taskId: id,
  rubricVersion: "core-v1",
  subdimension: "hypothesis_testing",
  level,
  difficulty: "moderate" as const,
  assistance: "independent" as const,
  independentContribution: true,
  reviewStatus: "system_verified" as const,
  confidence: 1,
  ...overrides
});

test("all core abilities expose five behavior anchors", () => {
  assert.deepEqual(coreAbilityCodes, ["thinking", "expression", "observation", "prediction"]);
  for (const code of coreAbilityCodes) {
    assert.equal(abilityAnchors[code].anchors.length, 5);
    assert.ok(abilityAnchors[code].anchors.every((anchor) => anchor.behavior.length > 0));
  }
});

test("missing evidence is not level zero", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    evidence: [],
    nowMs: 10
  });
  assert.equal(result.level, null);
  assert.equal(result.status, "insufficient_evidence");
  assert.equal(result.trend, "unknown");
});

test("one error is not long-term decline", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 4,
    evidence: [item("a", 3, 1), item("b", 3, 2), item("c", 1, 3)]
  });
  assert.notEqual(result.trend, "declining");
});

test("repeated comparable decline is recorded", () => {
  const day = 86_400_000;
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 4 * day,
    evidence: [
      item("a", 4, day),
      item("b", 3, 2 * day),
      item("c", 2, 3 * day),
      item("d", 1, 4 * day)
    ]
  });
  assert.equal(result.trend, "declining");
  assert.equal(result.status, "observed_decline");
});

test("several tasks on one day or without observation dates cannot establish longitudinal decline", () => {
  const evidence = [item("a", 4, 1), item("b", 3, 2), item("c", 2, 3), item("d", 1, 4)];
  for (const sample of [evidence, evidence.map((row) => ({ ...row, atMs: null }))]) {
    const result = calculateAbilityEvidenceState({
      abilityCode: "thinking",
      nowMs: 4,
      evidence: sample
    });
    assert.equal(result.trend, "unknown");
    assert.equal(result.evidenceCount, 4);
  }
});

test("AI assistance is not independent performance", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "expression",
    nowMs: 2,
    evidence: [
      item("a", 4, 1, {
        assistance: "ai_assisted",
        independentContribution: false,
        reviewStatus: "provisional"
      })
    ]
  });
  assert.equal(result.level, null);
  assert.equal(result.provisionalCount, 1);
  assert.equal(result.assistedCount, 1);
});

test("evidence without a real task identity cannot establish an independent level", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 2,
    evidence: [{ ...item("a", 4, 1), taskId: null, reviewStatus: "user_confirmed" }]
  });
  assert.equal(result.level, null);
  assert.equal(result.independentTaskCount, 0);
});

test("different rubric versions are not silently pooled", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "observation",
    nowMs: 4,
    evidence: [
      item("a", 4, 1),
      item("b", 4, 2, { rubricVersion: "core-v2" }),
      item("c", 4, 3, { rubricVersion: "core-v2" })
    ]
  });
  assert.equal(result.dominantRubricVersion, "core-v2");
  assert.equal(result.evidenceCount, 2);
  assert.equal(result.mixedVersionCount, 1);
});
