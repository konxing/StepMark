import assert from "node:assert/strict";
import test from "node:test";
import { abilityGrowthRubricVersion, replayAbilityGrowth, summarizeAbilityGrowth, type AbilityGrowthObservation } from "@stepmark/core";
import { describeScoreBasis, projectAbilityPerformanceChange } from "../src/server/ability-growth-summary";
import { needsPracticeBudgetReplay } from "../src/server/ability-growth-snapshot";

test("a mixed-protocol snapshot is replayed once after fixing daily practice limits", () => {
  const growth = { tracks: [{ assessmentProtocolId: "old" }, { assessmentProtocolId: "new" }] };
  assert.equal(needsPracticeBudgetReplay({ growth }), true);
  assert.equal(needsPracticeBudgetReplay({ growth, practiceBudgetVersion: 2 }), false);
  assert.equal(needsPracticeBudgetReplay({ growth: { tracks: [growth.tracks[1]!] } }), false);
});

test("score basis distinguishes AI-assisted tasks, predictions, measured zero and no estimate", () => {
  const input = { displayScope: { assistance: "ai_assisted", rubricVersion: abilityGrowthRubricVersion,
    difficulty: "moderate", referenceScope: "problem_solving" }, performanceBase: 0, pendingPractice: 0,
    independentTaskCount: 3, observedDayCount: 2 } as const;
  assert.equal(describeScoreBasis({ ...input, performanceBase: null }), null);
  assert.deepEqual(describeScoreBasis(input), { conditions: "AI 协作 · 3 个任务 · 2 天", breakdown: null });
  assert.equal(describeScoreBasis({ ...input, performanceBase: 70, pendingPractice: 0.1 })?.breakdown,
    "任务表现 70.00 · 练习预测 +0.10（待验证）");
});

test("reassessing an unchanged current-week source cannot turn a higher AI estimate into weekly improvement", () => {
  const row = (id: string, localDate: string, level: 2 | 4): AbilityGrowthObservation => ({
    id, taskId: id, episodeKey: id, localDate, level, subdimension: "accuracy",
    rubricVersion: abilityGrowthRubricVersion, assistance: "independent", difficulty: "moderate", referenceScope: "written_communication",
    evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed", independentContribution: true, taskContext: "writing", weeklyTaskForm: "short_answer"
  });
  const seeds = [row("a", "2026-11-27", 2), row("b", "2026-11-27", 2), row("c", "2026-11-29", 2)];
  const summary = (level: 2 | 4) => summarizeAbilityGrowth(replayAbilityGrowth({
    abilityCode: "expression", observations: [...seeds, row("d", "2026-12-06", level), row("e", "2026-12-06", level),
      row("same-current-week-source", "2026-12-08", level)],
    practices: [], throughDate: "2026-12-09"
  }), "2026-12-09");
  const original = summary(2), revised = summary(4);
  assert.equal(original.independentTaskCount, revised.independentTaskCount);
  assert.equal(original.lastPerformanceAt, revised.lastPerformanceAt);
  assert.equal(revised.delta.value, 50);
  assert.equal(original.delta.value, 0);
  for (const reason of ["source_correction", "model_revision"]) {
    const visible = projectAbilityPerformanceChange(revised.delta, revised.weeklyComparison!.trend,
      { reason, scopeChanged: false });
    assert.equal(visible.delta.comparable, false);
    assert.equal(visible.delta.value, null);
    assert.deepEqual(visible.trend, []);
  }
  assert.equal(projectAbilityPerformanceChange(revised.delta, [], { reason: "new_performance", scopeChanged: false }).delta.comparable, true);
});

test("weekly task forms come from the owned source, not an assessor's paraphrase; scoring hashes stay unchanged", async () => {
  const { readGrowthInputs } = await import("../src/server/ability-growth-input");
  const sourceId = "00000000-0000-4000-8000-000000000001";
  const quote = "我给出了一个具体结论";
  const occurrence = new Date("2026-12-08T00:00:00Z");
  const rows = [{ id: "derived", revision: 0, taskId: "derived-task", observedOn: occurrence, createdAt: occurrence,
    subdimension: "accuracy", behaviorLevel: 2, assistanceLevel: "independent", taskDifficulty: "moderate",
    reviewStatus: "ai_reviewed", rubric: abilityGrowthRubricVersion, actionQuote: "短答题：评分摘要", modelId: "model",
    context: { kind: "ability_assessment", formatVersion: 1, sourceRefs: [{ evidenceId: sourceId, revision: 0 }],
      episodeKey: "source", rubricVersion: abilityGrowthRubricVersion, assessmentPolicyVersion: "test", modelId: "model",
      promptVersion: "test", assessmentProtocolId: "fixed", evidenceTier: "inspectable_artifact",
      support: [{ sourceRef: sourceId, excerpt: quote, criterion: "依据" }], limitations: [], contribution: quote,
      assistanceEvidence: quote, referenceScope: "written_communication", taskContext: "writing", occurredLocalDate: "2026-12-08" } }];
  async function read(actionQuote: string, revision = 0, context: object = {}) {
    const db = { workEvidence: { findMany: async ({ where }: { where: { id?: unknown; userId: string } }) => {
      assert.equal(where.userId, "owner");
      return where.id ? [{ id: sourceId, revision, assessmentRevision: revision, taskId: "source-task", actionQuote, context }] : rows;
    } }, habitEvent: { findMany: async () => [] } } as unknown as Parameters<typeof readGrowthInputs>[0];
    return await readGrowthInputs(db, "owner", "expression", new Date("2026-12-09T12:00:00Z"));
  }
  const unlabelled = await read(quote);
  const short = await read("我做了一道简答题：" + quote);
  const mismatched = await read("我做了一道简答题：" + quote, 1);
  assert.equal(unlabelled.observations.length, 1);
  assert.equal(unlabelled.observations[0]!.weeklyTaskForm, undefined);
  assert.equal(short.observations[0]!.weeklyTaskForm, "short_answer");
  assert.equal(short.inputRevisionHash, unlabelled.inputRevisionHash);
  assert.equal(short.performanceRevisionHash, unlabelled.performanceRevisionHash);
  assert.equal(mismatched.observations.length, 0);
  assert.equal(short.observations[0]!.materialKey, undefined);
  const action = "我今天独立做了一道简答题";
  const { groundGrowthPlan } = await import("../src/server/work-evidence-proposal");
  const ground = (message: string) => groundGrowthPlan([{ op: "create", domain: "expression", actionQuote: action }],
    message, { reportDay: "2026-12-08" }, [], false).changes[0];
  const original = ground(action + "。题干是“为什么先核对来源？”我的答案是避免误引。")!;
  assert.ok(original.materialKey);
  assert.equal(original.materialQuotes, undefined);
  const saved = await read(action, 0, { format: "assistant-growth-v1", materialKey: original.materialKey });
  assert.equal(saved.observations[0]!.materialKey, original.materialKey);
  assert.equal(saved.performanceRevisionHash, short.performanceRevisionHash);
  assert.equal(saved.inputRevisionHash, short.inputRevisionHash);
  const retake = await read("我今天独立重做了一道简答题", 0,
    { format: "assistant-growth-v1", materialKey: original.materialKey });
  assert.equal(retake.observations[0]?.reportedRepeat, true);
  assert.equal(retake.inputRevisionHash, short.inputRevisionHash);
  const historical = await read(action, 0, { format: "assistant-growth-v1",
    materials: ["原题：「为什么先核对来源？」", "我的答案改成了避免混用版本。"] });
  assert.equal(historical.observations[0]!.materialKey, original.materialKey);
  assert.notEqual(ground(action + "。题干是“怎样核对来源？”")!.materialKey, original.materialKey);
  for (const tail of ["。我重做了上周那一题。", "。我的答案是“为什么先核对来源？”", "。题干是“同上”",
    "。题干记不全了。明天的训练，题目是“另一个问题？”", "。题干是“...”",
    "。题干是“如何订正？”；原题是“如何核对？”"]) {
    assert.equal(ground(action + tail)!.materialKey, undefined);
  }
  const conflict = await read(action, 0, { format: "assistant-growth-v1", materialKey: original.materialKey,
    materials: ["题干是“另一个问题？”"] });
  assert.equal(conflict.observations[0]?.materialKey, undefined);
});

test("a corrected prompt on the same work does not leave the previous material key behind", async () => {
  const { applyAssistantGrowthEvidence } = await import("../src/server/work-evidence-store");
  const { WORK_EVIDENCE_RUBRIC } = await import("../src/server/work-evidence");
  const row = { id: "original", revision: 0, domain: "expression", actionQuote: "我今天独立做了一道简答题",
    timePrecision: "unknown", assistanceLevel: null, taskDifficulty: null, taskId: "work", independentContribution: null, assessmentRevision: null,
    outcomeQuote: null, observedOn: null, reportDay: "2026-12-08", reviewStatus: "provisional", rubric: WORK_EVIDENCE_RUBRIC,
    context: { format: "assistant-growth-v1", materialKey: "a".repeat(64) } };
  const tx = {
    $queryRaw: async () => [], auditLog: { create: async () => ({}) },
    modelFitJob: { updateMany: async () => ({ count: 0 }) }, habitEvent: { findMany: async () => [] },
    workEvidence: {
      findMany: async ({ take }: { take?: number }) => take ? [row] : [],
      findFirst: async () => ({ ...row }), findFirstOrThrow: async () => ({ ...row }),
      updateMany: async ({ data }: { data: { context: typeof row.context } }) => {
        row.context = data.context; row.revision++; return { count: 1 };
      }
    }
  } as unknown as Parameters<typeof applyAssistantGrowthEvidence>[0];
  const material = "题干是“怎样核对来源？”";
  const receipt = await applyAssistantGrowthEvidence(tx, { userId: "owner", requestId: "correction", model: "fixture",
    reportDay: row.reportDay, plan: { fence: JSON.stringify([[row.id, 0]]), duplicate: false, needsConfirmation: false,
      changes: [{ op: "correct", evidenceId: row.id, expectedRevision: 0, materialQuotes: [material] }] } });
  assert.equal(receipt.entries[0]?.revision, 1);
  assert.deepEqual(row.context, { format: "assistant-growth-v1", materials: [material] });
});
