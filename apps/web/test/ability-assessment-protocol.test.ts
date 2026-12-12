import assert from "node:assert/strict";
import test from "node:test";
import { abilityAssessmentPromptVersion, hypothesisAssessmentPromptVersion, buildAbilityAssessmentProtocol,
  legacyAbilityAssessmentProtocolId } from "../src/server/ability-assessment-protocol";
import { scopePracticeToAvailableAssessment, type GrowthObservationSource } from "../src/server/ability-growth-input";
import { readHabitAbilityLinks, readAbilityPracticeSources, type AbilityPracticeSource } from "../src/server/habit-training-evidence";
import { habitRecordExcerpts } from "../src/server/habit-service";
import { readDerivedAssessmentContext, saveDerivedAbilityReview, type GroundedAbilityReview } from "../src/server/ability-assessment";
import type { Prisma } from "../src/generated/prisma/client";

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

test("hypothesis attribution versions thinking without changing the existing expression or observation scorer", () => {
  const config = { url: "https://example.test/v1/chat/completions", model: "model-a" };
  const old = buildAbilityAssessmentProtocol(config, { promptVersion: "natural-ability-assessment-v2" });
  assert.equal(abilityAssessmentPromptVersion, "natural-ability-assessment-v2");
  for (const abilityCode of ["expression", "observation", "prediction", "metacognition"]) {
    assert.equal(buildAbilityAssessmentProtocol(config, { abilityCode }).id, old.id);
  }
  const thinking = buildAbilityAssessmentProtocol(config, { abilityCode: "thinking" });
  assert.notEqual(thinking.id, old.id);
  assert.equal(thinking.promptVersion, hypothesisAssessmentPromptVersion);
});

test("a mixed review saves each scoring series while recording the actual new prompt bundle", async () => {
  const config = { url: "https://example.test/v1/chat/completions", model: "model-a" };
  const expression = buildAbilityAssessmentProtocol(config, { abilityCode: "expression" });
  const thinking = buildAbilityAssessmentProtocol(config, { abilityCode: "thinking" });
  const quote = "我比较了两个请求条件并记录差异，再向同事解释了验证步骤";
  const base = { sourceIndex: 0, level: 2, difficulty: "moderate", assistance: "independent", assistanceEvidence: quote,
    contribution: quote, taskContext: "analysis", evidenceTier: "inspectable_artifact", support: [{ excerpt: quote, criterion: "具体行为" }], limitations: [] } as const;
  const review: GroundedAbilityReview = { modelId: config.model, assessmentProtocol: thinking,
    assessmentProtocols: { thinking, expression }, assessments: [
      { ...base, support: [...base.support], limitations: [], abilityCode: "thinking", subdimension: "logical_reasoning", referenceScope: "problem_solving", assessmentProtocol: thinking },
      { ...base, support: [...base.support], limitations: [], abilityCode: "expression", subdimension: "clarity", referenceScope: "written_communication", assessmentProtocol: expression }
    ], practice: null };
  let saved: Prisma.WorkEvidenceCreateManyInput[] = [];
  const tx = { workEvidence: { createMany: async ({ data }: { data: Prisma.WorkEvidenceCreateManyInput[] }) => {
    saved = data; return { count: data.length };
  } } } as unknown as Prisma.TransactionClient;
  await saveDerivedAbilityReview(tx, { userId: "00000000-0000-4000-8000-000000000001", review,
    sources: new Map([[0, { id: "00000000-0000-4000-8000-000000000002", revision: 0, reportDay: "2026-12-01",
      taskId: "one-original-task", observedOn: new Date("2026-12-01"), domain: "thinking", actionQuote: quote, outcomeQuote: null }]]) });
  assert.equal(saved.length, 2);
  const contexts = saved.map((row) => readDerivedAssessmentContext(row.context));
  assert.equal(contexts[0]?.assessmentProtocolId, thinking.id);
  assert.equal(contexts[1]?.assessmentProtocolId, expression.id);
  assert.equal(contexts[1]?.assessmentProtocol?.promptVersion, "natural-ability-assessment-v2");
  for (const context of contexts) {
    assert.equal(context?.promptVersion, hypothesisAssessmentPromptVersion);
    assert.equal(context?.reviewProtocolId, thinking.id);
  }
});

test("a practice assessment preserves the original event, timing correction and deduplication aliases", async () => {
  const userId = "00000000-0000-4000-8000-000000000001", day = "2026-12-01";
  const original = { sourceQuote: "今天做了", timingAmendmentQuote: "补一句，是上午那一次", opportunityAliases: ["daily:" + day] };
  const action = "我独立核对了两个前提，排除了时间差异";
  const source = { id: "00000000-0000-4000-8000-000000000002", revision: 0, reportDay: day,
    taskId: "one-original-task", observedOn: new Date(day), domain: "thinking", actionQuote: action, outcomeQuote: null };
  const associations = [{ constructCode: "ability.thinking", revision: 0, updatedAt: new Date(day),
    context: { formatVersion: 1, source: "user_selected", targets: [{ subdimension: "logical_reasoning",
      referenceScope: "problem_solving", reason: "练习检验推理", weight: 1 }] } }];
  const event = { id: "event", revision: 1, habitId: "habit", opportunityKey: "session:" + day + ":morning",
    context: { ...original } as Prisma.JsonObject, habit: { title: "先列假设", associations } };
  const tx = { habitAssociation: { findMany: async () => associations }, workEvidence: { findMany: async () => [source] },
    habitEvent: { findFirst: async () => event, findMany: async () => [event],
      updateMany: async ({ data }: { data: { context: Prisma.JsonObject } }) => {
        event.context = data.context; return { count: 1 };
      } } } as unknown as Prisma.TransactionClient;
  const links = await readHabitAbilityLinks(tx, userId, event.habitId);
  const review: GroundedAbilityReview = { modelId: "offline", assessments: [], practice: {
    sourceIndex: 0, habitId: event.habitId, day, eventId: event.id, links, targetIndexes: [0],
    difficulty: "moderate", assistance: "independent", action, feedback: null, revisionExcerpt: null, taskFit: null
  } };
  const save = () => saveDerivedAbilityReview(tx, { userId, review, sources: new Map([[0, source]]) });
  assert.ok((await save()).reviewRecorded);
  assert.deepEqual(habitRecordExcerpts(event.context, null), { sourceQuote: original.sourceQuote,
    timingAmendmentQuote: original.timingAmendmentQuote, reflectionQuote: null });
  assert.deepEqual(event.context.opportunityAliases, original.opportunityAliases);
  assert.equal((await readAbilityPracticeSources(tx, userId))[0]?.action, action);
  assert.equal((await save()).reviewRecorded, false);
  event.revision++;
  assert.equal((await readAbilityPracticeSources(tx, userId)).length, 0);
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
