import assert from "node:assert/strict";
import test from "node:test";
import { resolveHypothesisAttribution, type HypothesisAttribution } from "../src/server/hypothesis-attribution";
import { canonicalContributionFromSupport } from "../src/server/ability-assessment";

const hypothesis = "假设由我提出：结束日期排除了边界记录";
const comparison = "对照由我设计并执行：固定六条记录，各导出三次，其余条件相同";
const conclusion = "结论由我得出：当日零条而次日六条，排除文件损坏并确认日期边界问题";
const own = (): HypothesisAttribution => ({
  hypothesis: { actor: "user", excerpt: hypothesis }, comparison: { actor: "user", excerpt: comparison },
  conclusion: { actor: "user", excerpt: conclusion }, aiRole: "none", aiRoleEvidence: null
});
const material = (...quotes: string[]) => [quotes.join("。") + "。"];

test("a second explanation after an AI hint cannot become independent through a later polishing quote", () => {
  const alternative = "我主动想到了第二个解释：结束日期排除了边界记录";
  const afterHint = "AI 提示我换个角度后，我才想到了第二个解释：结束日期排除了边界记录";
  const polishing = "完成后我才请 AI 仅润色文字";
  const candidate = { ...own(), hypothesis: { actor: "user" as const, excerpt: alternative } };
  assert.equal(resolveHypothesisAttribution(candidate, material(alternative, comparison, conclusion))?.assistance, "independent");
  assert.equal(resolveHypothesisAttribution(candidate, ["我只说做完了。"]), null);
  const assisted = { ...candidate, hypothesis: { actor: "user" as const, excerpt: "我才想到了第二个解释：结束日期排除了边界记录" } };
  const source = material(afterHint, comparison, conclusion, polishing);
  assert.equal(resolveHypothesisAttribution({ ...assisted, aiRole: "reasoning", aiRoleEvidence: afterHint }, source)?.assistance, "ai_assisted");
  assert.equal(resolveHypothesisAttribution({ ...assisted, aiRole: "wording_afterwards", aiRoleEvidence: polishing }, source), null);
  const unprompted = material("没有 AI 提示，我才想到了第二个解释：结束日期排除了边界记录", comparison, conclusion, polishing);
  assert.equal(resolveHypothesisAttribution({ ...assisted, aiRole: "wording_afterwards", aiRoleEvidence: polishing },
    unprompted)?.assistance, "independent");
});

test("AI-proposed hypothesis and personally executed replication stay in the AI-assisted scope", () => {
  const proposed = "假设由 AI 提出：结束日期排除了边界记录";
  const item = { ...own(), hypothesis: { actor: "ai" as const, excerpt: proposed },
    aiRole: "reasoning" as const, aiRoleEvidence: proposed };
  assert.equal(resolveHypothesisAttribution(item, material(proposed, comparison, conclusion))?.assistance, "ai_assisted");
  assert.equal(resolveHypothesisAttribution({ ...item, hypothesis: { actor: "user", excerpt: proposed } },
    material(proposed, comparison, conclusion)), null);
});

test("independent reasoning followed by explicitly restricted AI polishing remains personally attributable", () => {
  const after = "上述三阶段全部完成之后，我才请 AI 润色报告措辞；AI 没有修改假设、对照方案、结果或结论";
  const item = { ...own(), aiRole: "wording_afterwards" as const, aiRoleEvidence: after };
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, comparison, conclusion, after))?.assistance, "independent");
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, comparison, conclusion, after), "ai_assisted")?.assistance, "independent");
  const vague = "AI 帮我润色报告措辞";
  assert.equal(resolveHypothesisAttribution({ ...item, aiRoleEvidence: vague }, material(hypothesis, comparison, conclusion, vague)), null);
  for (const misleading of ["AI 提出假设之后，我只润色文字", "我完成上述步骤之后，AI 不只润色文字，还重新提出假设并推翻了结论"]) {
    assert.equal(resolveHypothesisAttribution({ ...item, aiRoleEvidence: misleading },
      material(hypothesis, comparison, conclusion, misleading)), null, misleading);
  }
});

test("a generic own-work or independent word never substitutes for three missing source roles", () => {
  for (const claim of ["我自己做了", "我独立完成了验证假设"]) {
    const item = own();
    item.hypothesis.excerpt = claim;
    item.comparison.excerpt = claim;
    item.conclusion.excerpt = claim;
    assert.equal(resolveHypothesisAttribution(item, material(claim)), null);
  }
  const unknown = { ...own(), hypothesis: { actor: "unknown", excerpt: null } };
  assert.equal(resolveHypothesisAttribution(unknown, material(hypothesis, comparison, conclusion)), null);
});

test("a model summary can use only the already verified personally performed comparison as canonical contribution", () => {
  const fragments = material(hypothesis, comparison, conclusion);
  const summary = "本人通过对照复验验证了日期边界";
  assert.equal(canonicalContributionFromSupport(summary, ["我固定同一组六条记录"], fragments), null);
  const verified = resolveHypothesisAttribution(own(), fragments);
  assert.ok(verified);
  assert.deepEqual(canonicalContributionFromSupport(summary, ["我固定同一组六条记录"], fragments, verified),
    { contribution: comparison, modelContribution: summary });
  assert.equal(canonicalContributionFromSupport(summary, [], ["其他材料"], verified), null);
});

test("a shortened control quote uses only its own saved sentence and retains its original citation", () => {
  const short = "我固定六条记录，分别设置两种结束日期，各导出三次；其余条件完全相同";
  const sentence = `我先比较两种结束日期：${short}`;
  const item = { ...own(), comparison: { actor: "user" as const, excerpt: short } };
  const fragments = material(hypothesis, sentence, conclusion);
  const resolved = resolveHypothesisAttribution(item, fragments);
  assert.ok(resolved);
  assert.equal(resolved.assistance, "independent");
  assert.equal(resolved.attribution.comparison.modelExcerpt, short);
  const citation = resolved.attribution.comparison;
  assert.ok(citation.sourceSpan);
  assert.equal(fragments[0]!.slice(citation.sourceSpan.start, citation.sourceSpan.end), citation.excerpt);
  // A separate earlier statement cannot donate its actor or comparison label.
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, "我先比较了两种结束日期", short, conclusion)), null);
});

test("negated and delegated authorship cannot be relabeled as independent", () => {
  for (const quote of ["假设并非由我提出：结束日期排除了边界记录", "不是我提出假设：结束日期排除了边界记录",
    "我没有提出假设，是 AI 提出的", "我请 AI 提出假设：结束日期排除了边界记录",
    "我未提出假设，只记录了结束日期排除边界记录这个解释"]) {
    assert.equal(resolveHypothesisAttribution({ ...own(), hypothesis: { actor: "user", excerpt: quote } },
      material(quote, comparison, conclusion)), null, quote);
  }
  const notAi = "AI 没有提出假设：结束日期排除了边界记录";
  assert.equal(resolveHypothesisAttribution({ ...own(), hypothesis: { actor: "ai", excerpt: notAi },
    aiRole: "reasoning", aiRoleEvidence: notAi }, material(notAi, comparison, conclusion)), null);
});

test("an explicit no-AI statement needs original evidence and cannot hide a positive AI contribution", () => {
  assert.equal(resolveHypothesisAttribution(own(), material(hypothesis, comparison, conclusion), "ai_assisted"), null);
  assert.equal(resolveHypothesisAttribution(own(), material(hypothesis, comparison, conclusion), "unknown"), null);
  const noAi = "没有 AI 或他人参与推理";
  const item = { ...own(), aiRoleEvidence: noAi };
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, comparison, conclusion, noAi))?.assistance, "independent");
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, comparison, conclusion)), null);
  assert.equal(resolveHypothesisAttribution(item, material(hypothesis, comparison, conclusion, noAi, "AI 提出了另一个假设")), null);
  const notModified = "我没有修改 AI 给出的假设";
  assert.equal(resolveHypothesisAttribution({ ...item, aiRoleEvidence: notModified },
    material(hypothesis, comparison, conclusion, notModified)), null);
});
