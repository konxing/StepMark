import assert from "node:assert/strict";
import test from "node:test";
import { buildAbilityAssessmentProtocol, legacyAbilityAssessmentProtocolId } from "../src/server/ability-assessment-protocol";
import { scopePracticeToAvailableAssessment, type GrowthObservationSource } from "../src/server/ability-growth-input";
import type { AbilityPracticeSource } from "../src/server/habit-training-evidence";

test("assessment identity changes with deployment/model/prompt but never includes endpoint credentials", () => {
  const config = { url: "https://name:secret@example.test/v1/chat/completions?key=secret", model: "model-a" };
  const original = buildAbilityAssessmentProtocol(config, { deploymentVersion: "release-1" });
  assert.equal(original.id, buildAbilityAssessmentProtocol({ ...config, url: "https://example.test/v1/chat/completions?key=rotated" },
    { deploymentVersion: "release-1" }).id);
  for (const changed of [
    buildAbilityAssessmentProtocol({ ...config, model: "model-b" }, { deploymentVersion: "release-1" }),
    buildAbilityAssessmentProtocol(config, { deploymentVersion: "release-2" }),
    buildAbilityAssessmentProtocol(config, { deploymentVersion: "release-1", promptVersion: "next-prompt" }),
    buildAbilityAssessmentProtocol({ ...config, url: "https://another.test/v1/chat/completions" }, { deploymentVersion: "release-1" })
  ]) assert.notEqual(changed.id, original.id);
  assert.equal(JSON.stringify(original).includes("secret"), false);
  assert.notEqual(legacyAbilityAssessmentProtocolId({ modelId: config.model, promptVersion: original.promptVersion,
    assessmentPolicyVersion: original.policyVersion, rubricVersion: original.rubricVersion }), original.id);
});

test("old habit links inherit one available assessor and later reassessment does not copy past practice", () => {
  const comparison = { subdimension: "logical_reasoning", referenceScope: "problem_solving", assistance: "independent",
    difficulty: "moderate", rubricVersion: "natural-ability-v1" } as const;
  const row = (id: string, availableAtMs: number): GrowthObservationSource => ({ ...comparison, id, taskId: id, episodeKey: id,
    localDate: "2026-12-01", availableAtMs, level: 2, reviewStatus: "ai_reviewed", evidenceTier: "inspectable_artifact",
    independentContribution: true, taskContext: "troubleshooting", excerpt: "独立检查了前提", sourceRefs: [], clock: {}, assessmentProtocolId: id });
  const practice: AbilityPracticeSource = { id: "practice", episodeKey: "practice", habitId: "habit", localDate: "2026-12-02",
    availableAtMs: 150, dose: 1, quality: "feedback", revision: 0,
    targets: [{ ...comparison, abilityCode: "thinking", weight: 1 }], sourceRef: { evidenceId: "source", revision: 0 },
    associationRevisions: [], action: "核对推理条件", feedback: "发现边界", habitTitle: "先查边界" };
  const rows = [row("old", 100), row("new", 200)];
  const past = scopePracticeToAvailableAssessment("thinking", practice, rows);
  assert.equal(past.targets.length, 1);
  assert.equal(past.targets[0]?.assessmentProtocolId, "old");
  assert.equal(scopePracticeToAvailableAssessment("thinking", { ...practice, availableAtMs: 250 }, rows).targets[0]?.assessmentProtocolId, "new");
  const unrelated = [{ ...row("new", 200), subdimension: "hypothesis_testing" }, row("old", 100)];
  assert.equal(scopePracticeToAvailableAssessment("thinking", { ...practice, availableAtMs: 250 }, unrelated).targets[0]?.assessmentProtocolId, "old");
  const bound = { ...practice, availableAtMs: 250, targets: practice.targets.map((target) => ({ ...target, assessmentProtocolId: "fixed" })) };
  assert.equal(scopePracticeToAvailableAssessment("thinking", bound, rows).targets[0]?.assessmentProtocolId, "fixed");
});
