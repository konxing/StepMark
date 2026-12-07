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
    subdimension: string;
    taskId: string;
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
  const day = 86_400_000;
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 3 * day,
    evidence: [item("a", 3, day), item("b", 3, 2 * day), item("c", 1, 3 * day)]
  });
  assert.notEqual(result.trend, "declining");
});

test("recent comparable decline and level are not masked by a larger older sample", () => {
  const day = 86_400_000;
  const evidence = [
    ...Array.from({ length: 8 }, (_, i) => item(`old-${i}`, 4, (20 + i) * day)),
    item("b", 3, 95 * day),
    item("c", 2, 96 * day),
    item("d", 1, 97 * day)
  ];
  const result = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 97 * day,
    evidence
  });
  assert.equal(result.trend, "declining");
  assert.equal(result.status, "observed_decline");
  assert.equal(result.level, 2);
  assert.equal(result.median, 4);
  const stale = calculateAbilityEvidenceState({
    abilityCode: "thinking",
    nowMs: 200 * day,
    evidence
  });
  assert.equal(stale.stale, true);
  assert.equal(stale.level, result.level);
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
    assert.equal(result.level, sample[0]?.atMs === null ? null : 2.5);
    assert.equal(result.median, 2.5);
  }
});

test("AI assistance and duplicate confirmation do not displace a verified result", () => {
  const result = calculateAbilityEvidenceState({
    abilityCode: "expression",
    nowMs: 3,
    evidence: [
      item("a", 4, 1, {
        assistance: "ai_assisted",
        independentContribution: false,
        reviewStatus: "provisional"
      }),
      item("verified", 2, 2),
      item("reported", 4, 3, { taskId: "verified", reviewStatus: "user_confirmed" })
    ]
  });
  assert.equal(result.level, 2);
  assert.equal(result.independentTaskCount, 1);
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

test("a recent comparable group takes priority once it has enough dated tasks", () => {
  const day = 86_400_000;
  const old = Array.from({ length: 8 }, (_, i) => item(`old-${i}`, 4, (12 + i) * day));
  const newer = Array.from({ length: 3 }, (_, i) =>
    item(`new-${i}`, 1, (100 + i) * day, {
      rubricVersion: "core-v2",
      subdimension: "knowledge_transfer"
    })
  );
  const sparse = calculateAbilityEvidenceState({
    abilityCode: "observation",
    nowMs: 103 * day,
    evidence: [...old, ...newer.slice(0, 1)]
  });
  assert.equal(sparse.dominantRubricVersion, "core-v1");
  const result = calculateAbilityEvidenceState({
    abilityCode: "observation",
    nowMs: 103 * day,
    evidence: [...old, ...newer]
  });
  assert.equal(result.dominantRubricVersion, "core-v2");
  assert.equal(result.comparison?.subdimension, "knowledge_transfer");
  assert.equal(result.level, 1);
  assert.equal(result.evidenceCount, 3);
  assert.equal(result.mixedVersionCount, old.length);
});
