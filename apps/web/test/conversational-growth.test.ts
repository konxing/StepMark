import assert from "node:assert/strict";
import test from "node:test";
import { assistantObservedDay, authorizeAssistantCommand, conversationalOpportunityKey, readDisplayedHabitProposal, requestsHabitCreation, verifiedInitiationEvidence } from "../src/server/assistant-command";
import { resolveOpportunityIdentity } from "../src/server/assistant-opportunity-identity";
import { executeAssistantHabitAction } from "../src/server/assistant-habit-actions";
import { executeAssistantCommand } from "../src/server/assistant-execute";
import { authorizeConversationalGoalAction } from "../src/server/assistant-goal-command";
import { presentAnalysisResult } from "../src/server/assistant-conversation-jobs";
import type { Prisma } from "../src/generated/prisma/client";
import { habitSelfRatingEvidence } from "../src/server/habit-service";
import { projectLanguageCodedReflection } from "../src/server/chat-automaticity";
import { groundGrowthPlan, statedAiAssistance } from "../src/server/work-evidence-proposal";
import { canonicalContributionFromSupport } from "../src/server/ability-assessment";
import { makeMockTx } from "./fixtures/goal-transaction";

const habit = { id: "00000000-0000-4000-8000-000000000040", title: "多假设思考" };
const command = { intent: "create_habit" as const, habitId: null, title: "多假设思考",
  action: "先提出至少两种解释，再寻找区分它们的证据", cue: "遇到复杂问题时",
  status: null, when: null, initiationLevel: null, confidence: 0.95, quote: null, reply: "好的。", requestRefit: false };

test("a short assent accepts one exact prior habit proposal and refuses ambiguous or invented routines", () => {
  const history = [{ role: "assistant" as const,
    text: "建议建立「多假设思考」。遇到复杂问题时，先提出至少两种解释，再寻找区分它们的证据。愿意一起建立吗？" }];
  assert.equal(authorizeAssistantCommand(command, "好", [], history).intent, "create_habit");
  assert.equal(requestsHabitCreation("请给一个具体的习惯方案。", command, history), false);
  assert.equal(requestsHabitCreation("暂时不要建立习惯。", command, history), false);
  assert.equal(requestsHabitCreation("好，就这样", command, history), true);
  for (const assent of ["好，就这样", "好，就按这个来", "可以，帮我建起来"]) {
    assert.equal(authorizeAssistantCommand(command, assent, [], history).intent, "create_habit", assent);
  }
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

test("a named growth goal is separate from the single habit name and behavior in its own section", () => {
  const text = `## 成长目标\n\n**名称：** 事实与猜测分开\n\n三个阶段：\n- 第一阶段：能分开。\n- 第二阶段：能追问。\n- 第三阶段：能判断。\n\n## 习惯\n\n名称：${command.title}\n具体行为：${command.action}\n触发情境：${command.cue}`;
  const history = [{ role: "assistant" as const, text }];
  const displayed = readDisplayedHabitProposal(history);
  assert.equal(displayed?.title, command.title);
  assert.equal(displayed?.action, command.action);
  assert.equal(displayed?.sourceText, text);
  assert.equal(readDisplayedHabitProposal([{ role: "assistant", text: text + "\n这份方案与已有的几个习惯触发情境不同。" }])?.title, command.title);
  assert.equal(readDisplayedHabitProposal([{ role: "assistant", text: text + "\n这里有两个习惯可选，请选一个。" }]), null);
  assert.equal(authorizeAssistantCommand(command, "好，就按这个来。", [], history).intent, "create_habit");
  const other = "\n\n## 另一个方案\n名称：每日反思\n具体行为：睡前写下一条发现";
  assert.equal(readDisplayedHabitProposal([{ role: "assistant", text: text + other }]), null);
  const ambiguous = text.replace(`名称：${command.title}`, `名称：每日反思\n名称：${command.title}`);
  assert.equal(readDisplayedHabitProposal([{ role: "assistant", text: ambiguous }], command), null);
});

test("accepted habit goal stages stay literal, complete and ordered through goal creation", async () => {
  const stages = [
    { stageKey: "separate", title: "先分开", content: "只把事实和猜测各列一栏，不要求结论", completionCriterion: "把事实和猜测各列一栏" },
    { stageKey: "support", title: "再标支持", content: "标出哪些猜测有事实支撑、哪些没有", completionCriterion: "标出哪些猜测有事实支撑", dependsOn: ["separate"] },
    { stageKey: "decide", title: "再决定是否表态", content: "记录“暂不判断”或“改变初始倾向”的情况", completionCriterion: "记录“暂不判断”或“改变初始倾向”的情况", dependsOn: ["support"] }
  ];
  const plan = { abilityCode: "thinking", subdimension: "logical_reasoning", referenceScope: "problem_solving",
    minimumAction: "写一条事实和一条猜测", mechanism: "把判断推迟到信息整理之后", frequency: "遇到问题时做一次",
    feedback: "每周回看两栏内容", adjustment: "只保留最关键三条", goalTitle: "提升判断质量", stages };
  const proposal = `成长目标：提升判断质量\n成长路径（阶段）：\n${stages.map((stage, index) => `${index + 1}. ${stage.title}：${stage.content}`).join("\n")}\n每阶段积累实际练习再推进。\n名称：${command.title}\n具体行为：${command.action}\n触发情境：${command.cue}`;
  const history = [{ role: "assistant" as const, text: proposal }];
  const authorize = (habitPlan: unknown, source = history) => authorizeAssistantCommand({ ...command, habitPlan }, "好，就按这个来。", [], source);
  const accepted = authorize(plan);
  assert.equal(accepted.intent, "create_habit");
  assert.equal(accepted.habitPlan?.stages?.[0]?.weight, undefined);
  for (const stages of [undefined, [], plan.stages.slice(0, 2), [...plan.stages].reverse(),
    [{ ...plan.stages[0]!, completionCriterion: "坚持七天就完成" }, ...plan.stages.slice(1)],
    [{ ...plan.stages[0]!, weight: 1 }, ...plan.stages.slice(1)]]) {
    assert.equal(authorize({ ...plan, stages }).intent, "clarify");
  }
  assert.equal(authorize(plan, [{ role: "assistant", text: proposal.replace("成长路径（阶段）：", "学习路线：").replaceAll("1.", "一、").replaceAll("2.", "二、").replaceAll("3.", "三、") }]).intent, "create_habit");
  for (const render of [
    (stage: typeof stages[number], index: number) => `- 第${index + 1}阶段：${stage.title}：${stage.content}`,
    (stage: typeof stages[number], index: number) => `- 阶段${index + 1}：${stage.title}：${stage.content}`,
    (stage: typeof stages[number], index: number) => `## 阶段${["一", "二", "三"][index]}：${stage.title}\n${stage.content}`,
    (stage: typeof stages[number], index: number) => `## 第${index + 1}阶段：${stage.title}\n\n${stage.content}\n完成标准：${stage.completionCriterion}`,
    (stage: typeof stages[number], index: number) => `${index + 1}. ${stage.title}\n   ${stage.content}\n   - 完成标准：${stage.completionCriterion}`
  ]) {
    const source = [{ role: "assistant" as const, text: `成长目标：提升判断质量\n成长路径（阶段）：\n${stages.map(render).join("\n")}\n## 习惯\n名称：${command.title}\n具体行为：${command.action}\n触发情境：${command.cue}` }];
    assert.equal(authorize(plan, source).intent, "create_habit");
    for (const incomplete of [undefined, [], stages.slice(0, 2), [...stages].reverse(),
      [{ ...stages[0]!, completionCriterion: stages[1]!.completionCriterion }, ...stages.slice(1)],
      [{ ...stages[0]!, dependsOn: ["support"] }, ...stages.slice(1)]]) {
      assert.equal(authorize({ ...plan, stages: incomplete }, source).intent, "clarify");
    }
  }
  assert.equal(authorizeAssistantCommand({ ...command, habitPlan: plan }, "先别保存。", [], history).intent, "clarify");

  const { tx, goals } = habitGoalFixture();
  const args = { tx, userId: "owner", command: accepted, message: "好，就按这个来。", localDate: "2026-12-09", model: "fixture" };
  assert.equal((await executeAssistantHabitAction(args))?.change?.kind, "habit_created");
  assert.equal(goals.state.goals[0]?.progressMode, "staged");
  assert.deepEqual(goals.state.stages.map(stage => stage.title), stages.map(stage => stage.title));
  assert.deepEqual(goals.state.stages.map(stage => stage.completionCriterion), stages.map(stage => stage.completionCriterion));
  assert.equal(goals.state.links[0]?.targetId, habit.id);
  assert.equal(goals.state.revisions.length, 1);
  goals.state.stages[0]!.status = "COMPLETED";
  await executeAssistantHabitAction(args);
  assert.equal(goals.state.goals.length, 1);
  assert.equal(goals.state.stages.length, 3);
  assert.equal(goals.state.stages[0]?.status, "COMPLETED");
  assert.equal(goals.state.revisions.length, 1);
});

function habitGoalFixture() {
  const goals = makeMockTx();
  let ownedHabit: { id: string; userId: string; title: string; action: string; archivedAt: null } | null = null;
  const associations: Record<string, unknown>[] = [];
  const tx = { ...goals, $executeRaw: async () => 0,
    habit: {
      findFirst: async ({ where }: { where: { userId: string } }) => { assert.equal(where.userId, "owner"); return ownedHabit; },
      count: async () => ownedHabit ? 1 : 0,
      create: async ({ data }: { data: { userId: string; title: string; action: string } }) =>
        (ownedHabit = { id: habit.id, ...data, archivedAt: null })
    },
    construct: { findUnique: async () => ({ code: "ability.thinking" }) },
    habitAssociation: {
      findMany: async () => associations,
      findUniqueOrThrow: async () => associations[0],
      upsert: async ({ create }: { create: Record<string, unknown> }) => {
        const row = { ...create, revision: 0, updatedAt: new Date() }; associations.splice(0, associations.length, row); return row;
      },
      update: async ({ data }: { data: Record<string, unknown> }) => Object.assign(associations[0]!, data)
    },
    modelFitJob: { count: async () => 0, updateMany: async () => ({ count: 0 }), upsert: async () => ({}) }
  } as unknown as Prisma.TransactionClient;
  return { tx, goals, associations };
}

const habitPlan = { abilityCode: "thinking", subdimension: "logical_reasoning", referenceScope: "problem_solving",
  minimumAction: "分两栏写事实和猜测", mechanism: "推迟下结论", frequency: "每天练一次",
  feedback: "每周回看两栏内容", adjustment: "只保留最关键三条", goalTitle: "提升判断质量" };

test("a habit can retain its training plan without permission to create or link a goal", async () => {
  const { tx, goals, associations } = habitGoalFixture();
  const message = "帮我建立分栏思考习惯，不要关联目标。";
  const accepted = authorizeAssistantCommand({ ...command, title: "分栏思考", action: habitPlan.minimumAction, habitPlan }, message, []);
  const result = await executeAssistantHabitAction({ tx, userId: "owner", command: { ...accepted, allowLinkedGoal: false },
    message, localDate: "2026-12-09", model: "fixture" });
  assert.equal(result?.change?.kind, "habit_created");
  assert.equal(goals.state.goals.length, 0);
  assert.equal(goals.state.links.length, 0);
  assert.equal(result?.linkedGoal, undefined);
  assert.doesNotMatch(result!.reply, /已关联|新建成长目标/u);
  assert.equal(associations[0]?.constructCode, "ability.thinking");
  assert.equal((associations[0]!.context as { plan: { minimumAction: string } }).plan.minimumAction, habitPlan.minimumAction);
});

test("a habit plan and a separately authorized goal share only their exact same creation", async t => {
  const state = globalThis as { stepmarkPrisma?: unknown };
  assert.equal(state.stepmarkPrisma, undefined);
  t.after(() => { delete state.stepmarkPrisma; });
  process.env.AI_ASSISTANT_DIGEST_SECRET = "habit-and-goal-test-fixture-secret";
  for (const title of [habitPlan.goalTitle, "读完心理学导论"]) {
    const { tx, goals } = habitGoalFixture();
    const receipts = new Map<string, unknown>();
    const assistantAction = {
      findUnique: async ({ where }: { where: { userId_requestId: { requestId: string } } }) =>
        receipts.get(where.userId_requestId.requestId) ?? null,
      create: async ({ data }: { data: { requestId: string } }) => receipts.set(data.requestId, data)
    };
    state.stepmarkPrisma = { assistantAction, $transaction: (run: (input: unknown) => unknown) => run({ ...tx, assistantAction }) };
    const message = `帮我建立分栏思考习惯，关联成长目标提升判断质量。帮我添加目标「${title}」，截止到2027-04-30，累计30次。`;
    const accepted = authorizeAssistantCommand({ ...command, title: "分栏思考", action: habitPlan.minimumAction, habitPlan }, message, []);
    assert.equal(accepted.intent, "create_habit");
    const { followUp: _, ...proposed } = authorizeConversationalGoalAction(null, "帮我添加目标：" + title, [])!;
    const goalAction = authorizeConversationalGoalAction({ ...proposed, dueDate: "2027-04-30",
      progressMode: "quantity", quantityTotal: 30, quantityUnit: "次" }, message, []);
    assert.equal(goalAction?.op, "create_goal");
    const args = { userId: "owner", requestId: "first", command: accepted, goalAction, message,
      localDate: new Date().toISOString().slice(0, 10), model: "fixture", analysisIntent: accepted.intent };
    const result = await executeAssistantCommand(args);
    const receipt = presentAnalysisResult(result, "turn", message);
    const same = title === habitPlan.goalTitle;
    assert.equal(goals.state.goals.length, same ? 1 : 2);
    assert.equal(goals.state.links.length, 1);
    assert.equal(goals.state.links[0]!.goalId, goals.state.goals[0]!.id);
    assert.equal((receipt.goal as { goalId: string }).goalId, goals.state.goals.at(-1)!.id);
    assert.ok(receipt.analysisNotice?.includes(habitPlan.goalTitle));
    assert.ok(receipt.analysisNotice?.includes(title));
    assert.equal(receipt.analysisNotice!.split(habitPlan.goalTitle).length, 2);
    const replay = await executeAssistantCommand(args);
    assert.deepEqual(replay, result);
    assert.equal(presentAnalysisResult(replay, "turn", message).analysisNotice, receipt.analysisNotice);
    assert.equal(goals.state.goals.at(-1)!.dueDate?.toISOString().slice(0, 10), "2027-04-30");
    assert.equal(goals.state.goals.at(-1)!.quantityTotal, 30);
    assert.equal(goals.state.goals.at(-1)!.quantityUnit, "次");
    assert.equal(goals.state.goals.at(-1)!.progressMode, "quantity");
    if (!same) assert.equal(goals.state.goals[0]!.quantityTotal, null);
    assert.equal(receipts.size, 1);
    assert.equal(goals.state.revisions.length, same ? 1 : 2);
    if (same) {
      const existing = goals.state.goals[0]!;
      existing.nextAction = "用户已经定好的下一步";
      const next = await executeAssistantCommand({ ...args, requestId: "second" });
      const repeat = presentAnalysisResult(next, "another-turn", message);
      assert.equal(existing.nextAction, "用户已经定好的下一步");
      assert.equal(repeat.linkedGoal?.op, "link");
      assert.match(repeat.analysisNotice!, /已关联已有成长目标/u);
      assert.doesNotMatch(repeat.analysisNotice!, /新建|已建立目标/u);
      assert.equal(goals.state.goals.length, 1);
      assert.equal(goals.state.links.length, 1);
    }
  }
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

test("natural initiation interpretations retain whole-statement provenance and refuse negated, past or other-person scopes", () => {
  const interpreted = (text: string, level = 4) => verifiedInitiationEvidence({ ...command,
    intent: "record_reflection", target: habit, initiationLevel: level, quote: text }, text);
  assert.equal(interpreted("我现在不用提醒就会开始了。")?.level, 4);
  assert.equal(interpreted("我现在通常自然开始。", 3)?.level, 3);
  for (const text of ["感觉还可以。", "如果我现在不需要提醒就会开始。", "他说“现在不需要提醒就会开始”。",
    "现在不用提醒就会拖延。", "我不是不用提醒就会开始，还是需要刻意提醒自己。",
    "以前我不需要提醒就会开始，现在还是需要刻意提醒自己。", "他不需要提醒就会开始"]) {
    assert.equal(interpreted(text), null, text);
  }
  assert.equal(authorizeAssistantCommand({ ...command,intent:"record_opportunity",habitId:habit.id,status:"done",when:"today" },
    "假设现在我今天完成了多假设思考。",[habit]).intent,"clarify");
  const yesterday = { ...command, intent:"record_opportunity", habitId:habit.id, status:"done", when:"yesterday" };
  assert.equal(authorizeAssistantCommand(yesterday,"假设昨天完成了多假设思考。",[habit]).intent,"clarify");
  assert.equal(authorizeAssistantCommand(yesterday,"昨天完成了多假设思考。",[habit]).intent,"record_opportunity");
});

test("language-derived initiation stays provisional even when its literal statement is clear", async () => {
  const text = "我现在不用提醒就会开始了。";
  let saved: Record<string, unknown> | undefined;
  const tx = { habit: { findFirst: async () => habit }, habitReflection: {
    count: async () => 0,
    create: async ({ data }: { data: Record<string, unknown> }) => { saved = data; return { id: "reflection" }; }
  } } as unknown as Prisma.TransactionClient;
  await executeAssistantHabitAction({ tx, userId: "owner", localDate: "2026-12-08", message: text, model: "fixture",
    command: { ...command, intent: "record_reflection", target: habit, initiationLevel: 4, quote: text } });
  assert.equal(saved?.initiationLevel, null);
  assert.equal(saved?.aiLevel, 4);
  assert.equal(saved?.reviewStatus, "provisional");
  assert.equal(saved?.sourceQuote, text);
  for (const ambiguous of ["我不是不用提醒就会开始，还是需要刻意提醒自己。",
    "以前我不需要提醒就会开始，现在还是需要刻意提醒自己。"]){
    await executeAssistantHabitAction({ tx, userId:"owner",localDate:"2026-12-08",message:ambiguous,model:"fixture",
      command:{...command,intent:"record_reflection",target:habit,initiationLevel:4,quote:"不用提醒就会开始"}});
    assert.equal(saved?.initiationLevel,null);
    assert.equal(saved?.aiLevel,null);
    assert.equal(saved?.sourceQuote,ambiguous);
  }
});

test("legacy automatic language records cannot impersonate manual ratings after unrelated edits",()=>{
  const row={note:"我现在不用提醒就会开始了。",initiationLevel:4,executionLevel:3,aiLevel:null as number|null,
    aiConsent:true,aiPromptVersion:"literal-self-report-v1",revision:7,reviewStatus:"user_confirmed",
    createdAt:new Date("2026-12-08T12:00:00Z"),observedAt:new Date("2026-12-08T12:00:00Z"),
    timePrecision:"day",event:null};
  assert.deepEqual(habitSelfRatingEvidence([row]),[]);
  const displayed=projectLanguageCodedReflection(row);
  assert.equal(displayed.initiationLevel,null);
  assert.equal(displayed.aiLevel,4);
  assert.equal(displayed.executionLevel,3);
  assert.equal(displayed.reviewStatus,"provisional");
  assert.equal(projectLanguageCodedReflection({...row,note:"我不是不用提醒就会开始，还是需要刻意提醒。"}).aiLevel,null);
  assert.equal(projectLanguageCodedReflection({...row,aiConsent:false}).aiLevel,null);
  assert.equal(habitSelfRatingEvidence([{...row,aiPromptVersion:"owner-rating-v1"}])[0]?.level,4);
});

test("same opportunity normalizes ordinals and refines one coarse event without merging independent periods", () => {
  const day = "2026-12-08";
  const second = conversationalOpportunityKey(day, "今天上午第二次完成了多假设思考");
  assert.equal(second, conversationalOpportunityKey(day, "今天上午第2次完成了多假设思考"));
  assert.equal(resolveOpportunityIdentity(second, "今天上午第2次完成了多假设思考",
    [{ id: "old", opportunityKey: `session:${day}:morning:二` }]).kind, "existing");
  const first = { id: "first", opportunityKey: `daily:${day}` };
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning`, "这是今天上午同一次排查机会", [],
    {relation:"new"}).kind,"new");
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning`, "更正同一次排查机会", [],
    {relation:"correct"}).kind,"clarify");
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning`, "补充同一次排查机会", [],
    {relation:"same"}).kind,"clarify");
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning`, "今天上午完成了多假设思考", [],
    {relation:"same"}).kind,"clarify");
  const morning = conversationalOpportunityKey(day, "补充：今天上午完成了多假设思考");
  assert.deepEqual(resolveOpportunityIdentity(morning, "补充：今天上午完成了多假设思考", [first]),
    { kind: "existing", eventId: "first", key: morning, refined: true });
  assert.equal(resolveOpportunityIdentity(morning, "今天上午完成了多假设思考", [first]).kind, "clarify");
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning:1`, "今天上午第1次完成了多假设思考", [first]).kind,"clarify");
  assert.equal(resolveOpportunityIdentity(`session:${day}:afternoon`, "今天下午完成了多假设思考",
    [{ id: "first", opportunityKey: morning }]).kind, "new");
  assert.equal(resolveOpportunityIdentity(morning, "今天上午又完成了一次多假设思考",
    [{ id: "first", opportunityKey: morning }]).kind, "clarify");
  assert.equal(resolveOpportunityIdentity(`session:${day}:afternoon`, "补充：今天下午又完成了一次多假设思考", [first]).kind,"new");
  const numberedMorning={id:"am1",opportunityKey:`session:${day}:morning:1`};
  assert.equal(resolveOpportunityIdentity(`session:${day}:afternoon:2`, "今天下午第二次机会，我又完成了时序对照卡，这是另一个独立机会，不是上午那一次。",
    [numberedMorning],{relation:"new"}).kind,"new");
  assert.deepEqual(resolveOpportunityIdentity(`session:${day}:morning`, "今天上午做了，已完成",[numberedMorning],
    {relation:"same",eventId:"am1"}),{kind:"existing",eventId:"am1",key:numberedMorning.opportunityKey,refined:false});
  assert.equal(resolveOpportunityIdentity(`session:${day}:morning`, "今天上午做了，已完成",[numberedMorning],{relation:"same"}).kind,"clarify");
  assert.equal(resolveOpportunityIdentity(`daily:${day}`, "重述今天做了多假设思考", [
    { id: "am", opportunityKey: morning }, { id: "pm", opportunityKey: `session:${day}:afternoon` }
  ]).kind, "clarify");
  assert.deepEqual(resolveOpportunityIdentity("session:2026-12-07:morning", "更正刚才那次：实际是昨天上午完成的", [first],
    {eventId:"first",relation:"correct"}),{kind:"existing",eventId:"first",key:"session:2026-12-07:morning",refined:true});
  assert.equal(resolveOpportunityIdentity("session:2026-12-07:morning", "更正刚才那次：实际是昨天上午完成的", [first],
    {eventId:"foreign",relation:"correct"}).kind,"clarify");
});

test("an ordinal retelling reuses the persisted event id without creating another occurrence",async()=>{
  const day="2026-12-08",event={id:"event-2",opportunityKey:`session:${day}:morning:二`,eligible:true,completed:true,
    outcomeState:"DONE",revision:0,occurredAt:new Date(day+"T12:00:00Z"),reflection:null,context:null};
  let creates=0;
  const tx={habit:{findFirst:async()=>habit},habitEvent:{findUnique:async()=>null,findMany:async()=>[event],
    create:async()=>{creates++;throw new Error("duplicate event");}}}as unknown as Prisma.TransactionClient;
  const result=await executeAssistantHabitAction({tx,userId:"owner",localDate:day,message:"今天上午第2次完成了多假设思考",
    model:"fixture",command:{...command,intent:"record_opportunity",habitId:habit.id,target:habit,status:"done",when:"today"}});
  assert.equal(creates,0);
  assert.equal(result?.change,null);
  assert.match(result?.reply??"",/已核对已有记录/u);
  const exact={...event,opportunityKey:`session:${day}:morning`};
  const exactTx={habit:{findFirst:async()=>habit},habitEvent:{findUnique:async()=>exact,findMany:async()=>[exact]}}as unknown as Prisma.TransactionClient;
  const another=await executeAssistantHabitAction({tx:exactTx,userId:"owner",localDate:day,message:"今天上午又完成了一次多假设思考",
    model:"fixture",command:{...command,intent:"record_opportunity",habitId:habit.id,target:habit,status:"done",when:"today"}});
  assert.match(another?.reply??"",/请说明时段或次序/u);
  assert.equal(another?.actionStatus,"needs_clarification");
});

test("semantic acceptance is grounded in the complete current reply and bound to the shown plan",()=>{
  const history=[{role:"assistant" as const,text:`名称：${command.title}\n具体行为：${command.action}`}];
  const reply="是的，麻烦落实这个方案";
  assert.equal(authorizeAssistantCommand({...command,proposalResponse:{decision:"accept",quote:reply}},reply,[],history).intent,"create_habit");
  assert.equal(authorizeAssistantCommand({...command,proposalResponse:{decision:"accept",quote:"是的"}},reply,[],history).intent,"clarify");
  assert.equal(authorizeAssistantCommand({...command,proposalResponse:{decision:"accept",quote:"好，但先别建立"}},"好，但先别建立",[],history).intent,"clarify");
  assert.equal(authorizeAssistantCommand({...command,proposalResponse:{decision:"defer",quote:"好"}},"好",[],history).intent,"clarify");
  for(const reply of ["好，但不要直接创建这个习惯","我不想建立这个习惯"]){
    const rejected={...command,proposalResponse:{decision:"defer" as const,quote:reply}};
    assert.equal(authorizeAssistantCommand(rejected,reply,[],history).intent,"clarify");
    assert.equal(requestsHabitCreation(reply,rejected,history),false);
  }
});

test("the latest named habit question wins over older topics and a wrong model habit cannot override it", () => {
  const other = { id: "00000000-0000-4000-8000-000000000042", title: "每日复盘" };
  const history = [{ role: "assistant" as const, text: "每日复盘今天怎么样？" },
    { role: "user" as const, text: "说完了，接下来聊多假设思考" },
    { role: "assistant" as const, text: "多假设思考今天怎么样？" }];
  const raw = { ...command, intent: "record_opportunity", habitId: habit.id, status: "done", when: "today" };
  assert.equal(authorizeAssistantCommand(raw, "今天上午做了", [habit, other], history).target?.id, habit.id);
  assert.equal(authorizeAssistantCommand({ ...raw, habitId: other.id }, "今天上午做了", [habit, other], history).intent, "clarify");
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

test("a date correction excludes the rejected day and revises the referenced occurrence", () => {
  const eventId = "00000000-0000-4000-8000-000000000043";
  const message = "多假设思考，刚才日期说错了，是昨天上午做的，不是今天上午。";
  const raw = { ...command, intent: "record_opportunity", habitId: habit.id, status: "done", when: "today",
    eventId, opportunityRelation: "correct", occurredOn: "2026-12-07" };
  const allowed = authorizeAssistantCommand(raw, message, [habit]);
  assert.equal(allowed.intent, "record_opportunity");
  assert.equal(assistantObservedDay("2026-12-09", allowed), "2026-12-08");
  const oldKey = "session:2026-12-09:morning";
  assert.deepEqual(resolveOpportunityIdentity("session:2026-12-08:morning", message, [{ id: eventId, opportunityKey: oldKey }],
    { eventId, relation: "correct" }), { kind: "existing", eventId, key: "session:2026-12-08:morning", refined: true });
  for (const text of ["今天和昨天都完成了多假设思考。", "多假设思考不是今天，也不是昨天做的。", "多假设思考日期错了，昨天不是我做的。"])
    assert.equal(authorizeAssistantCommand(raw, text, [habit]).intent, "clarify");
  assert.equal(authorizeAssistantCommand({ ...raw, eventId: null }, message, [habit]).intent, "clarify");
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

test("quoting the delegated or planned action verbatim cannot bypass personal attribution", () => {
  for (const [source, quote] of [
    ["我请 AI 提出修正方案", "我请 AI 提出修正方案"],
    ["如果我提出T=45000，就可能成功", "我提出T=45000"],
    ["同事说：“我独立推导出误差的上界。”", "我独立推导出误差的上界"],
    ["我独立完成了这项任务。", "我独立完成了这项任务。"]
  ] as const) assert.equal(canonicalContributionFromSupport(quote, [quote], [source]), null, source);
  const self = "我独立推导出误差的上界，并用反例检验了取等条件";
  assert.deepEqual(canonicalContributionFromSupport(self, [self], ["同事核对了输入。" + self]), { contribution: self });
});

test("explicitly declining AI assistance is not a declaration of AI collaboration", () => {
  for (const text of ["我没有使用 AI 协作，结论由我独自推导", "我未借助人工智能辅助校对", "我没用AI帮忙，也没有使用AI协助判断"]) {
    assert.equal(statedAiAssistance(text), undefined, text);
  }
  assert.equal(statedAiAssistance("我没有使用AI协作。第二稿我用AI协助查错。")?.quote, "第二稿我用AI协助查错");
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
