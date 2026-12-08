import assert from "node:assert/strict";
import test from "node:test";
import { assistantObservedDay, authorizeAssistantCommand, conversationalOpportunityKey, directInitiationEvidence } from "../src/server/assistant-command";
import { groundGrowthPlan, statedAiAssistance } from "../src/server/work-evidence-proposal";
import { canonicalContributionFromSupport } from "../src/server/ability-assessment";

const habit = { id: "00000000-0000-4000-8000-000000000040", title: "多假设思考" };
const command = { intent: "create_habit", habitId: null, title: "多假设思考",
  action: "先提出至少两种解释，再寻找区分它们的证据", cue: "遇到复杂问题时",
  status: null, when: null, initiationLevel: null, confidence: 0.95, quote: null, reply: "好的。", requestRefit: false };

test("a short assent accepts one exact prior habit proposal and refuses ambiguous or invented routines", () => {
  const history = [{ role: "assistant" as const,
    text: "建议建立「多假设思考」。遇到复杂问题时，先提出至少两种解释，再寻找区分它们的证据。愿意一起建立吗？" }];
  assert.equal(authorizeAssistantCommand(command, "好", [], history).intent, "create_habit");
  assert.equal(authorizeAssistantCommand(command, "好", [], [{ ...history[0]!, text: "方案一：" + history[0]!.text }]).intent, "create_habit");
  assert.equal(authorizeAssistantCommand(command, "好", [], []).intent, "clarify");
  assert.equal(authorizeAssistantCommand(command, "先列一下提案，我确认后再建立", [], history).intent, "clarify");
  assert.equal(authorizeAssistantCommand(command, "先不要创建这个习惯", [], history).intent, "clarify");
  assert.equal(authorizeAssistantCommand({ ...command, action: "跑步两小时" }, "好", [], history).intent, "clarify");
  assert.equal(authorizeAssistantCommand(command, "好", [], [{ ...history[0]!, text: history[0]!.text + "或者另一个习惯也可以。" }]).intent, "clarify");
  assert.equal(authorizeAssistantCommand(command, "好", [], [{ ...history[0]!, text: "方案一：" + history[0]!.text + "方案二：每日写反思。" }]).intent, "clarify");
});

test("a background save receipt does not hide the one visible proposal and its literal action wins over AI paraphrase", () => {
  const history = [{ role: "user" as const, text: "请给我一个小习惯建议" },
    { role: "assistant" as const, text: "**名称：多假设思考**\n- **具体行为**：先提出至少两种解释，再寻找区分它们的证据\n- **触发情境**：遇到复杂问题时" },
    { role: "assistant" as const, text: "已记录 2 条成长证据。" }];
  const accepted = authorizeAssistantCommand({ ...command, action: "先列出解释再检验证据" }, "好", [], history);
  assert.equal(accepted.intent, "create_habit");
  assert.equal(accepted.action, command.action);
  assert.equal(accepted.cue, "遇到复杂问题时");
  assert.equal(authorizeAssistantCommand(command, "好", [], [...history,
    { role: "assistant", text: "名称：每日反思\n具体行为：睡前记录一条发现" }]).intent, "clarify");
  assert.equal(authorizeAssistantCommand(command, "好", [], [...history,
    { role: "user", text: "换个话题吧" }, { role: "assistant", text: "当然可以" }]).intent, "clarify");
});

test("morning and afternoon are independent opportunities and a repeat report keeps the same key", () => {
  assert.equal(conversationalOpportunityKey("2026-12-08", "今天上午完成了多假设思考"),
    conversationalOpportunityKey("2026-12-08", "补记今天上午多假设思考做了"));
  assert.notEqual(conversationalOpportunityKey("2026-12-08", "今天上午完成了多假设思考"),
    conversationalOpportunityKey("2026-12-08", "今天下午完成了多假设思考"));
  assert.equal(conversationalOpportunityKey("2026-12-08", "今天下午我又完成了一次多假设思考，请单独记录下午这次，不要覆盖上午。"),
    "session:2026-12-08:afternoon");
  const raw = { ...command, intent: "record_opportunity", habitId: habit.id, status: "done", when: "today" };
  assert.equal(authorizeAssistantCommand(raw, "下午完成了多假设思考", [habit]).intent, "record_opportunity");
});

test("literal natural initiation statements retain the self-report role without copying AI scores", () => {
  assert.equal(directInitiationEvidence("现在不需要提醒就会这样做。")?.level, 4);
  assert.equal(directInitiationEvidence("我现在通常自然开始。")?.level, 3);
  assert.equal(directInitiationEvidence("感觉还可以。"), null);
  assert.equal(directInitiationEvidence("如果我现在不需要提醒就会这样做。"), null);
  assert.equal(directInitiationEvidence("他说“现在不需要提醒就会这样做”。"), null);
  assert.equal(directInitiationEvidence("现在不用提醒就会拖延。"), null);
  assert.equal(directInitiationEvidence("我现在不需要提醒就会犹豫，不是自然启动。"), null);
  assert.equal(authorizeAssistantCommand({ ...command,intent:"record_opportunity",habitId:habit.id,status:"done",when:"today" },
    "假设现在我今天完成了多假设思考。",[habit]).intent,"clarify");
  const yesterday = { ...command, intent:"record_opportunity", habitId:habit.id, status:"done", when:"yesterday" };
  assert.equal(authorizeAssistantCommand(yesterday,"假设昨天完成了多假设思考。",[habit]).intent,"clarify");
  assert.equal(authorizeAssistantCommand(yesterday,"昨天完成了多假设思考。",[habit]).intent,"record_opportunity");
});

test("a stated yesterday uses the client calendar even when AI invents a nonliteral ISO date", () => {
  const raw = { ...command, intent: "record_opportunity", habitId: habit.id, status: "missed", when: "yesterday", occurredOn: "2026-12-06" };
  const allowed = authorizeAssistantCommand(raw, "昨天上午有机会，但我没有完成多假设思考。", [habit]);
  assert.equal(allowed.intent, "record_opportunity");
  assert.equal(assistantObservedDay("2026-12-08", allowed), "2026-12-07");
  const omittedDay = authorizeAssistantCommand({ ...raw, when: null }, "昨天上午我遇到了排查机会，但忘了先跑真实入口，所以没有完成多假设思考。", [habit]);
  assert.equal(omittedDay.intent, "record_opportunity");
  assert.equal(assistantObservedDay("2026-12-08", omittedDay), "2026-12-07");
  assert.equal(authorizeAssistantCommand(raw, "2026-12-05上午有机会，但我没有完成多假设思考。", [habit]).intent, "clarify");
});

test("a single leading stated narrative date survives omitted AI timing without guessing across conflicting dates", () => {
  const actionQuote = "我对照租约和请求超时，发现两个预算相等导致准入失败";
  const proposed = [{ op: "create", domain: "thinking", actionQuote }];
  const report = { reportDay: "2026-12-08", timeZone: "Asia/Shanghai" };
  const plan = groundGrowthPlan(proposed, `今天${actionQuote}。`, report, [], false);
  assert.deepEqual(plan.changes[0]?.timing, { day: "2026-12-08", precision: "day", state: "grounded", quote: "今天", timeZone: "Asia/Shanghai" });
  assert.equal(groundGrowthPlan(proposed, `今天${actionQuote}。`, { reportDay: report.reportDay }, [], false).changes[0]?.timing, undefined);
  assert.equal(groundGrowthPlan(proposed, `今天${actionQuote}。另外昨天我也做了其他排查。`, report, [], false).changes[0]?.timing, undefined);
  assert.equal(groundGrowthPlan(proposed, `${actionQuote}。`, report, [], false).changes[0]?.timing, undefined);
});

test("an AI paraphrase can bind only a saved own-action support quote and explicit AI collaboration survives material limits", () => {
  const own = "修正时我提出T=45000，并保留15000ms给准入和连接";
  const summary = "提出修正并保留连接余量";
  assert.deepEqual(canonicalContributionFromSupport(summary, [own], [own]), { contribution: own, modelContribution: summary });
  assert.equal(canonicalContributionFromSupport(summary, [own], ["其他材料"]), null);
  const delegated = "我请AI提出修正方案";
  assert.equal(canonicalContributionFromSupport(summary, [delegated], [delegated]), null);
  const hypothetical = "如果我提出T=45000，就可能成功";
  assert.equal(canonicalContributionFromSupport(summary, [hypothetical], [hypothetical]), null);
  const declaration = "我用AI协作修改程序，但约束比较和反例是我整理的本人贡献";
  const authored = "我用AI协作修改程序，但上述约束比较和反例是我整理的本人贡献";
  assert.deepEqual(canonicalContributionFromSupport(summary, ["若T=60000，则无法进入准入链路"],
    ["若T=60000，则无法进入准入链路", authored]), { contribution: authored, modelContribution: summary });
  const aiOwned = "上述约束比较和反例是AI整理的内容";
  assert.equal(canonicalContributionFromSupport(summary, ["若T=60000，则无法进入准入链路"],
    ["若T=60000，则无法进入准入链路", aiOwned]), null);
  const plan = groundGrowthPlan([{ op: "create", domain: "thinking", actionQuote: own,
    materialQuotes: [own, "反例是准入耗掉16秒后应重新获得租约", "正常请求得到11片段和1263ms回复"] }],
    `今天${own}。${declaration}。`, { reportDay: "2026-12-08", timeZone: "Asia/Shanghai" }, [], false);
  assert.deepEqual(plan.changes[0]?.statedAssistance, { assistance: "ai_assisted", quote: declaration });
  const evidenceId = "00000000-0000-4000-8000-000000000041";
  const duplicate = groundGrowthPlan([{ op: "duplicate", evidenceId, expectedRevision: 0, anchorQuote: own }],
    `${own}。${declaration}。`, { reportDay: "2026-12-08", timeZone: "Asia/Shanghai" },
    [{ id: evidenceId, revision: 0, domain: "thinking", actionQuote: own, outcomeRecorded: false,
      observedOn: "2026-12-08", reportDay: "2026-12-08", createdAt: "2026-12-08T00:00:00Z", modelId: "test", source: "user_report" }], false);
  assert.equal(duplicate.changes[0]?.op, "enrich");
  assert.equal(duplicate.changes[0]?.statedAssistance?.assistance, "ai_assisted");
  assert.equal(statedAiAssistance("我单独调用DeepSeek，发现能正常回复"), undefined);
  assert.equal(statedAiAssistance("如果我用AI协作修改程序，就可能成功"), undefined);
});
