import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { abilityGrowthRubricVersion, groupAbilityGrowthPractices, replayAbilityGrowth, summarizeAbilityGrowth,
  type AbilityGrowthObservation, type AbilityGrowthPractice } from "@stepmark/core";
import { groundAssistantPractice } from "../src/server/assistant-practice";
import { naturalWorkEpisodeKey } from "../src/server/work-evidence-identity";
import { groundGrowthPlan, type GrowthCandidate, type GrowthReport } from "../src/server/work-evidence-proposal";

// Labels describe the intended observation and permissions, independently of
// the mock provider proposal. These examples test acceptance rules, not AI accuracy.
const scenarios = [
  { domain: "thinking", name: "泵的振动报警", action: "我检查了离心泵的报警历史", other: "上次我翻了那台泵的告警记录" },
  { domain: "thinking", name: "复核网络故障", action: "我比较了两次断流的网络日志", other: "之前我对读了两份掉线记录" },
  { domain: "expression", name: "说明进度", action: "我向现场班组写了安装进度说明", other: "那份给施工组的进展说明是我写的" },
  { domain: "expression", name: "讲解规则", action: "我完成了给同事的提交规则讲解", other: "我先前跟同事说明过怎么提交" },
  { domain: "observation", name: "检查水位", action: "我记录了井口水位的三处异常", other: "前面那次我在井口标出三个反常点" },
  { domain: "observation", name: "核对仪表", action: "我检查了实验台的仪表读数", other: "我之前看过实验台上各表的显示" },
  { domain: "prediction", name: "核对交付预测", action: "我核对了维修交付的书面时间", other: "我上次对了一遍修理完成的记录" },
  { domain: "prediction", name: "核对降雨预测", action: "我完成了对现场降水预报的核对", other: "先前我查了现场是否真的下雨" }
] as const;

test("64 labeled synthetic scenarios fence cross-day evidence, correction, disclosure, and practice proposals", () => {
  const report: GrowthReport = { reportDay: "2026-12-04", timeZone: "Asia/Shanghai" };
  const digest = createHash("sha256");
  let passed = 0;
  for (const [index, { domain, name, action, other }] of scenarios.entries()) {
    const id = `00000000-0000-4000-8000-00000000000${index + 1}`;
    const candidate: GrowthCandidate = { id, revision: 2, domain, actionQuote: action, outcomeRecorded: false,
      observedOn: "2026-12-03", reportDay: "2026-12-03", createdAt: "2026-12-03T08:00:00Z", modelId: "synthetic-fixture", source: "user_report" };
    const fresh = `今天${action}`;
    const outcome = "结果核对无遗漏";
    const reference = { evidenceId: id, expectedRevision: 2, anchorQuote: other };
    const checks = [
      { name: "cross_day", message: fresh, proposal: [{ op: "create", domain, actionQuote: action,
        timing: { day: "2026-12-04", quote: "今天", precision: "day", source: "stated" } }], expected: "create" },
      { name: "paraphrased", message: other, proposal: [{ op: "duplicate", ...reference }], expected: "duplicate" },
      { name: "history_enrichment", message: `${other}。补充：${outcome}。`, proposal: [{ op: "enrich", ...reference, outcomeQuote: outcome }], expected: "enrich" },
      { name: "manual_correction", message: `${other}。更正：${outcome}。`, proposal: [{ op: "correct", ...reference, outcomeQuote: outcome }], expected: "correct" },
      { name: "stale_revision", message: other, proposal: [{ op: "correct", ...reference, expectedRevision: 1, outcomeQuote: null }], expected: "clarify" },
      { name: "other_owner", message: other, proposal: [{ op: "duplicate", ...reference,
        evidenceId: "00000000-0000-4000-8000-000000000099" }], expected: "clarify" },
      { name: "withdrawal", message: `请不要保存这段。今天${action}`, proposal: [{ op: "create", domain, actionQuote: action }], expected: "no_action" },
      { name: "unknown_date", message: action, proposal: [{ op: "create", domain, actionQuote: action }], expected: "create" }
    ];
    for (const entry of checks) {
      const result = groundGrowthPlan(entry.proposal, entry.message, report, [candidate], false);
      const actual = result.changes[0]?.op ?? (result.duplicate ? "duplicate" : result.needsConfirmation ? "clarify" : "no_action");
      assert.equal(actual, entry.expected, `${name}/${entry.name}`);
      if (entry.name === "unknown_date") assert.equal(result.changes[0]?.timing, undefined);
      if (entry.name === "cross_day") assert.equal(result.changes[0]?.timing?.day, "2026-12-04");
      digest.update(JSON.stringify([name, entry]));
      passed++;
    }
  }
  assert.equal(passed, 64);
  console.log(`STEPMARK_V370_SYNTHETIC ${JSON.stringify({ examples: passed, agreed: passed, labelsSha256: digest.digest("hex"), apiCalls: 0 })}`);
});

test("chat practice planning and feedback require the correct consent and user source", () => {
  const question = "怎样练习表达工作进度？";
  const candidate = { op: "suggest", basisQuote: "练习表达工作进度", plan: {
    dimension: "expression", title: "班组进度说明", question, nextAction: "写下最重要的变化",
    successCriteria: "听众能复述发生的变化"
  } };
  assert.equal(groundAssistantPractice(candidate, question), null);
  assert.equal(groundAssistantPractice(candidate, "今天天气不错。", { candidates: [], selectionChanged: false }), null);
  assert.equal(groundAssistantPractice(candidate, question, { candidates: [], selectionChanged: false })?.action.op, "suggest");
});

test("dated repetitions count separately and a later report of one episode stays linked", () => {
  const actionQuote = "我独立逐项检查了日志并比较两个解释";
  const dates = ["2026-12-01", "2026-12-02", "2026-12-03"];
  const sources = dates.map((observedOn, index) => ({
    id: `00000000-0000-4000-8000-00000000000${index + 1}`, taskId: null, observedOn, actionQuote
  }));
  const dimension = { subdimension: "hypothesis_testing", difficulty: "moderate", assistance: "independent",
    rubricVersion: abilityGrowthRubricVersion, referenceScope: "problem_solving" } as const;
  const observations: AbilityGrowthObservation[] = sources.map((source) => ({
    ...dimension, id: source.id, taskId: naturalWorkEpisodeKey(source), episodeKey: naturalWorkEpisodeKey(source),
    localDate: source.observedOn, level: 3, evidenceTier: "inspectable_artifact", reviewStatus: "ai_reviewed",
    independentContribution: true, taskContext: "日志排查"
  }));
  const original = sources[0]!;
  const current = { ...original, revision: 1, reportDay: "2026-12-04", outcomeRecorded: false,
    domain: "thinking", createdAt: "2026-12-01T08:00:00Z", modelId: "fixture", source: "user_report" } as const;
  const reference = { evidenceId: original.id, expectedRevision: current.revision, anchorQuote: "十二月一日那次排查" };
  const message = `${reference.anchorQuote}。结果排除了配置问题。`;
  const plan = groundGrowthPlan([{ op: "enrich", ...reference, outcomeQuote: "结果排除了配置问题" }],
    message, { reportDay: current.reportDay }, [current], false);
  assert.deepEqual(plan.changes, [{ op: "enrich", evidenceId: original.id, expectedRevision: 1, outcomeQuote: "结果排除了配置问题" }]);
  assert.equal(groundGrowthPlan([{ op: "duplicate", ...reference }], message, { reportDay: current.reportDay }, [current], false).duplicate, true);

  const linked = { ...observations[0]!, id: "updated-assessment", taskId: naturalWorkEpisodeKey(current),
    episodeKey: naturalWorkEpisodeKey(current), revision: 1 };
  const throughDate = current.reportDay;
  const practices: AbilityGrowthPractice[] = sources.map((source) => ({
    episodeKey: naturalWorkEpisodeKey(source), localDate: source.observedOn, habitId: "log-review", dose: 1,
    quality: "reviewed_revision", targets: [{ ...dimension, abilityCode: "thinking", weight: 1 }]
  }));
  const practiceRetelling = { ...practices[0]!, habitId: "related-habit" };
  assert.equal(groupAbilityGrowthPractices("thinking", [...practices, practiceRetelling], throughDate).length, 3);
  const state = replayAbilityGrowth({ abilityCode: "thinking", observations: [...observations, linked], practices, throughDate });
  const summary = summarizeAbilityGrowth(state, throughDate);
  assert.equal(summary.independentTaskCount, 3);
  assert.equal(summary.displayedTrack?.score, 75);
});
