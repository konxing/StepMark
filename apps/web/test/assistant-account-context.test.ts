import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { abilityCatalog, abilityCodes } from "@stepmark/core";
import type { PrismaClient } from "../src/generated/prisma/client";
import { listAssistantGoals, selectAssistantGoals, executeGoalAction } from "../src/server/goal-service";
import { allowLinkedGoal, authorizeAccountGoal, foregroundGoalContext, optionalPersonalContext, readAccountGoals } from "../src/server/assistant-account-context";
import { authorizeAssistantCommand, type SafeAssistantCommand } from "../src/server/assistant-command";
import { clarifyGoalAction } from "../src/server/assistant-goal-command";
import { executeAssistantHabitAction } from "../src/server/assistant-habit-actions";
import { readAssistantPersonalContext } from "../src/server/assistant-personal-context";
import { makeMockTx } from "./fixtures/goal-transaction";

const owner = randomUUID();
const request = (message: string) => ({ requestId: randomUUID(), message, consentToAI: true as const,
  consentUserId: owner, localDate: new Date().toISOString().slice(0, 10), includeGoalContext: true,
  personalGrowthContext: "summary-v1" as const });

async function sampleGoal() {
  const tx = makeMockTx();
  await tx.goal.create({ data: { userId: owner, title: "读完认知科学", goalType: "simple", status: "ACTIVE",
    progressMode: "quantity", quantityTotal: 240, quantityUnit: "页", dueDate: new Date("2027-04-30T00:00:00Z"),
    nextAction: "阅读第二章", derivedProgress: { percent: 0, completed: 0 } } });
  await tx.goal.create({ data: { userId: randomUUID(), title: "其他账户的目标", goalType: "simple", progressMode: "open" } });
  return tx;
}

test("a general request can see current goal progress and the actual next action without repeating a title", async () => {
  const tx = await sampleGoal();
  const list = await listAssistantGoals(tx, owner, { message: "我的目标进度如何，今天先做什么？" });
  assert.equal(list.length, 1);
  assert.equal(list[0]!.completed, 0);
  assert.equal(list[0]!.percent, 0);
  assert.equal(list[0]!.quantityTotal, 240);
  assert.equal(list[0]!.nextAction, "阅读第二章");
  assert.equal(list[0]!.dueDate, "2027-04-30");
  assert.equal(list[0]!.recentAmounts, undefined);
});

function habitFixture() {
  const habits = ["晨间散步", "晚间阅读", "整理笔记"].map(title => ({ id: randomUUID(), title }));
  const reads: string[][] = [];
  const db = {
    habit: { findMany: async ({ where, select }: { where: { userId: string; id: { in: string[] }; archivedAt: unknown }; select: Record<string, unknown> }) => {
      assert.equal(where.userId, owner);
      assert.equal(where.archivedAt, null);
      reads.push(where.id.in);
      return habits.filter(h => where.id.in.includes(h.id)).map(h => select.reflections
        ? { id: h.id, reflections: [] }
        : { id: h.id, action: "做两分钟", cue: "晚饭后", reviewEnabled: false, associations: [] });
    } },
    growthPractice: { findMany: async () => [] },
    $queryRaw: async () => [{ habitId: habits[0]!.id, eligible: 9, completed: 8, recentGroups: [{ eligible: 9, completed: 8 }],
      recentWindowEligible: 4, recentWindowCompleted: 3, todayEligible: 1, todayCompleted: 1, lastCompletedAt: new Date() }]
  } as unknown as PrismaClient;
  return { habits, reads, db };
}

test("an authorized overview uses a bounded batch for all requested habits, keeping no report distinct from a miss", async () => {
  const { habits, db, reads } = habitFixture();
  const body = request("我今天做了哪些习惯？还有什么值得关注？");
  const context = await readAssistantPersonalContext(db, owner, body, [], habits);
  assert.ok(context);
  assert.equal(context.habitOverview?.items.length, 3);
  assert.equal(context.habitOverview?.items[0]?.execution.completed, 8);
  assert.deepEqual(context.habitOverview?.items[0]?.execution.today, { eligible: 1, completed: 1 });
  assert.deepEqual(context.habitOverview?.items[1]?.execution.today, { eligible: 0, completed: 0 });
  assert.equal(context.habitOverview?.items[1]?.naturalInitiation.evidenceDays, 0);
  assert.ok(reads.length <= 3);
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 4096);
  reads.length = 0;
  assert.equal(await readAssistantPersonalContext(db, owner, { ...body, personalGrowthContext: undefined }, [], habits), undefined);
  assert.equal(await readAssistantPersonalContext(db, owner, request("你好"), [], habits), undefined);
  assert.deepEqual(reads, []);
});

test("natural habit questions include the same progress, trigger and direct evidence as the habit page", async () => {
  const { habits, db } = habitFixture();
  for (const message of ["我正在养成什么习惯？", "看看我养成的习惯", "我在培养哪些习惯", "哪些习惯已经养成了？", "我的习惯执行情况呢？"]) {
    const context = await readAssistantPersonalContext(db, owner, request(message), [], habits);
    const first = context?.habitOverview?.items[0];
    assert.equal(first?.execution.completed, 8, message);
    assert.equal(first?.execution.eligible, 9);
    assert.equal(first?.trigger, "晚饭后");
    assert.equal(typeof first?.progress, "number");
    assert.equal(first?.naturalInitiation.directRatingDays, 0);
    assert.equal(context?.abilityOverview, undefined);
    assert.equal(context?.abilities.length, 0);
  }
});

test("a summary needs an explicit binding to this account even when called outside the HTTP route", async () => {
  const { db, habits, reads } = habitFixture();
  const body = { ...request("我的习惯有哪些？"), consentUserId: undefined };
  assert.equal(await readAssistantPersonalContext(db, owner, body, [], habits), undefined);
  assert.deepEqual(reads, []);
});

test("habit execution does not narrow an all-scores question and every catalog title supports drill-down", async () => {
  const { habits, db } = habitFixture();
  Object.assign(db, {
    $transaction: async (read: (tx: unknown) => unknown) => read({
      modelVersion: { findUnique: async () => null }, modelFitJob: { findMany: async () => [] }, $queryRaw: async () => []
    })
  });
  const mixed = await readAssistantPersonalContext(db, owner, request("我的习惯执行情况和已有能力评分"), [], habits);
  assert.equal(mixed?.habitOverview?.items[0]?.execution.completed, 8);
  assert.ok(mixed?.abilityOverview?.some(row => row.abilityCode === "expression"));
  const plan = await readAssistantPersonalContext(db, owner, {
    ...request("根据我最近的表现，推荐今天练什么"), responseMode: "conversation"
  }, [], habits);
  assert.equal(plan?.habitOverview?.items[0]?.execution.completed, 8);
  assert.deepEqual(plan?.abilityOverview, []);
  for (const code of abilityCodes) {
    const title = abilityCatalog[code].title;
    const named = await readAssistantPersonalContext(db, owner, request("我的" + title + "现在多少分？"), [], habits);
    assert.deepEqual(named?.abilities.map(row => row.abilityCode), [code], title);
    assert.equal(named?.abilities[0]?.overallScore, null);
  }
  const followUp = await readAssistantPersonalContext(db, owner, request("那我现在多少分？"), [], habits, 0, "刚才说的是元认知。");
  assert.equal(followUp?.abilities[0]?.abilityCode, "metacognition");
  const unrelated = await readAssistantPersonalContext(db, owner, request("给我讲个故事"), [], habits, 0, "刚才说的是元认知。");
  assert.equal(unrelated, undefined);
});

test("an explicit growth profile joins current account facts without importing unrelated notes or assigning traits", async () => {
  const { habits, reads, db } = habitFixture();
  const goals = await sampleGoal();
  const source = Object.assign(db, { goal: goals.goal, goalStage: goals.goalStage,
    growthPractice: { findMany: async () => assert.fail("unrelated feedback is private") },
    $transaction: async (read: (tx: unknown) => unknown) => read({
      modelVersion: { findUnique: async () => null }, modelFitJob: { findMany: async () => [] }, $queryRaw: async () => []
    })
  }) as unknown as PrismaClient;
  const body = { ...request("看看我的成长画像"), responseMode: "conversation" as const };
  const selected = await readAccountGoals(source, owner, body, []);
  assert.equal(selected.scope, "overview");
  assert.equal(selected.goals[0]?.nextAction, "阅读第二章");
  assert.doesNotMatch(JSON.stringify(selected), /其他账户/);
  const profile = await readAssistantPersonalContext(source, owner, body, selected.goals, habits);
  assert.equal(profile?.habitOverview?.items[0]?.execution.completed, 8);
  assert.equal(profile?.habitOverview?.items[0]?.execution.eligible, 9);
  assert.equal(profile?.habitOverview?.items[0]?.naturalInitiation.directRatingDays, 0);
  assert.equal(profile?.habitOverview?.items[0]?.trigger, "晚饭后");
  assert.equal(profile?.abilityOverview?.length, 0);
  assert.ok(Buffer.byteLength(JSON.stringify(profile)) <= 4096);
  const many = Array.from({length: 24}, (_, i) => ({ id: randomUUID(), title: "练习".repeat(40) + i }));
  habits.push(...many);
  const crowded = await readAssistantPersonalContext(source, owner, body, selected.goals, habits);
  assert.equal(crowded?.truncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(crowded)) <= 4096);
  reads.length = 0;
  assert.equal(await readAssistantPersonalContext(source, owner, { ...body, personalGrowthContext: undefined }, [], habits), undefined);
  assert.equal(await readAssistantPersonalContext(source, owner, { ...body, consentUserId: randomUUID() }, [], habits), undefined);
  assert.deepEqual(reads, []);
});

test("the server query answer distinguishes today's opportunities from totals and unknowns", async () => {
  const { habits, db } = habitFixture();
  const answer = async (habit: typeof habits[number]) => {
    const body = request(habit.title + "今天完成了吗？");
    const command = authorizeAssistantCommand({ intent: "check_progress", habitId: habit.id, title: null, action: null, cue: null,
      when: null, status: null, confidence: 1, initiationLevel: null, reply: "检查进度", quote: null }, body.message, habits);
    const tx = { ...db, habit: { ...db.habit, findFirst: async () => ({ ...habit, reviewEnabled: false }) },
      habitReflection: { findMany: async () => [] } } as unknown as PrismaClient;
    return (await executeAssistantHabitAction({ tx, userId: owner, command, localDate: body.localDate,
      message: body.message, model: "fixture" }))!.reply;
  };
  const reply = await answer(habits[0]!);
  assert.match(reply, /今天.*1 次.*完成 1 次/u);
  assert.match(reply, /累计.*9 次.*完成 8 次/u);
  assert.match(await answer(habits[1]!), /今天暂无已确认的执行机会/u);
});

test("optional reads fail closed and never turn unavailable data into empty records", async () => {
  const body = request("帮我添加目标：准备读书会");
  const broken = { goal: { findMany: async () => { throw new Error("sensitive internals"); } } } as unknown as PrismaClient;
  for (const [input, expected] of [[body, "unavailable"], [{ ...body, includeGoalContext: false }, "disabled"],
    [{ ...body, consentUserId: randomUUID() }, "disabled"]] as const) {
    const selection = await readAccountGoals(broken, owner, input, []);
    assert.equal(selection.scope, expected);
    assert.equal(authorizeAccountGoal(selection, input, [], null)?.op, "none");
    assert.deepEqual(selection.goals, []);
    assert.doesNotMatch(JSON.stringify(selection), /sensitive/);
  }
  const summary = await optionalPersonalContext(broken, owner, body, [], []);
  assert.deepEqual(summary, { growthUnavailable: true, personalGrowth: undefined });
  const { habits, reads, db } = habitFixture();
  assert.equal(await readAssistantPersonalContext(db, owner, { ...request("我的习惯怎么样"), consentUserId: randomUUID() }, [], habits), undefined);
  assert.deepEqual(reads, []);
});

test("a previous goal receipt can ground a scoped follow-up and progress is read back from the same goal", async () => {
  const tx = await sampleGoal();
  const [goal, foreign] = tx.state.goals;
  const id = randomUUID();
  const text = "帮我创建目标：读完认知科学";
  const history = [{ role: "user" as const, text }, { role: "assistant" as const, text: "可以从第一章开始。" }];
  const db = Object.assign(tx, { assistantAction: { findUnique: async ({ where }: { where: unknown }) => {
    assert.deepEqual(where, { userId_requestId: { userId: owner, requestId: id } });
    return { intent: "conversation", result: { userMessage: text, analysisReceipt: { goal: { op: "create_goal", goalId: goal!.id } } } };
  } } }) as unknown as PrismaClient;
  const body = { ...request("这个目标今天又读了20页。"), responseMode: "conversation" as const, historyRefs: [id + ":user"] };
  const selected = await readAccountGoals(db, owner, body, history);
  assert.equal(selected.scope, "selected");
  const projection = foregroundGoalContext(selected);
  assert.equal(projection.goals[0]?.completed, 0);
  assert.doesNotMatch(JSON.stringify(projection), /其他账户|recentAmounts|revision|goalId|"id"/u);
  const raw = { ...clarifyGoalAction(null), op: "record_progress" as const, kind: "completed_content" as const,
    quote: "今天又读了20页", progressValue: 20, progressKind: "delta" as const, confidence: 1 };
  const { followUp: _, ...proposal } = raw;
  const action = authorizeAccountGoal(selected, body, history, proposal);
  assert.ok(action && action.op === "record_progress");
  assert.equal(action.goalId, goal!.id);
  await executeGoalAction(tx, { userId: owner, action, requestId: body.requestId, messageDigest: "9".repeat(64), model: "mock" });
  const after = await readAccountGoals(db, owner, request("我的目标进度如何"), []);
  assert.equal(foregroundGoalContext(after).goals[0]?.completed, 20);
  assert.equal(tx.state.evidence.length, 1);
  const other = await readAccountGoals(db, owner, { ...body, selectedGoalId: foreign!.id }, history);
  assert.equal(other.scope, "missing");
  assert.equal(authorizeAccountGoal(other, body, history, proposal)?.op, "none");
  const stale = await readAccountGoals(db, owner, body, [{ role: "user", text: "另一个话题" }]);
  assert.equal(stale.scope, "titles");
  assert.equal(authorizeAccountGoal(stale, body, history, proposal)?.op, "none");

  const follow = { ...body, message: "今天又读了 20 页。" };
  const progress = { ...proposal, quote: "又读了 20 页" };
  const match = await readAccountGoals(db, owner, follow, history);
  assert.equal(match.scope, "selected");
  assert.equal(authorizeAccountGoal(match, follow, history, progress)?.goalId, goal!.id);
  for (const bad of [{ ...progress, quote: "又读了 20" }, { ...progress, progressValue: null, progressKind: null },
    { ...progress, kind: "stage_complete" as const }, { ...progress, goalId: foreign!.id }])
    assert.notEqual(authorizeAccountGoal(match, follow, history, bad)?.op, "record_progress");
  for (const message of ["明天再读20页", "今天又写了 20 页", "我今天又读了 20 分钟", "她今天又读了 20 页",
    "今天又读了 20 页，跟上次那本无关", "今天又读了 20 页吗？", "今天又读了 20 页，不要记"]) {
    const attempt = { ...follow, message };
    assert.notEqual((await readAccountGoals(db, owner, attempt, history)).scope, "selected", message);
  }
  await tx.goal.create({ data: { userId: owner, title: "读完统计学", goalType: "simple", status: "ACTIVE", progressMode: "open" } });
  const ambiguous = await readAccountGoals(db, owner, follow, history);
  assert.equal(ambiguous.scope, "conflict");
  assert.deepEqual(ambiguous.goals, []);
  assert.notEqual(authorizeAccountGoal(ambiguous, follow, history, { ...progress, goalId: goal!.id })?.op, "record_progress");
  assert.equal((await readAccountGoals(db, owner, body, history)).scope, "selected");
});

test("short follow-ups bind only the referenced receipt and preserve the distinction between reading and correcting", async () => {
  const tx = await sampleGoal();
  const goal = tx.state.goals[0]!;
  const evidence = await tx.goalProgressEvidence.create({ data: {
    userId: owner, goalId: goal.id, requestId: randomUUID(), messageDigest: "a".repeat(64), kind: "completed_content",
    progressKind: "absolute", progressValue: 20, quote: "今天读到第20页", source: "assistant"
  } });
  const id = randomUUID();
  const saved = { conversationRequestId: id, goal: { op: "record_progress", goalId: goal.id, evidenceId: evidence.id } };
  let receipt: unknown = saved;
  const history = [{ role: "user" as const, text: evidence.quote }, { role: "assistant" as const, text: "收到。" }];
  const db = Object.assign(tx, { assistantAction: { findUnique: async () => ({
    intent: "conversation", result: { userMessage: evidence.quote, analysisReceipt: receipt }
  }) } }) as unknown as PrismaClient;
  const ask = (message: string) => ({ ...request(message), responseMode: "conversation" as const, historyRefs: [id + ":user"] });
  const read = ask("现在进度怎么样？");
  const selected = await readAccountGoals(db, owner, read, history);
  assert.equal(selected.readOnly, true);
  assert.deepEqual(foregroundGoalContext(selected).goals[0]?.lastReportedAmount,
    { value: 20, kind: "absolute", unit: "页" });
  const { followUp: _, ...empty } = clarifyGoalAction(null);
  const action = { ...empty, op: "record_progress" as const, kind: "correction" as const, quote: "其实是12页",
    progressKind: "absolute" as const, progressValue: 12, evidenceId: evidence.id, confidence: 1 };
  assert.equal(authorizeAccountGoal(selected, read, history, action), null);
  const edit = ask("更正上一条，其实是12页");
  const selection = await readAccountGoals(db, owner, edit, history);
  assert.equal(selection.correctionEvidenceId, evidence.id);
  const other = await readAccountGoals(db, owner, { ...edit, selectedGoalId: randomUUID() }, history);
  assert.equal(other.scope, "conflict");
  for (const bad of [null, { ...action, evidenceId: randomUUID() }, { ...action, kind: "completed_content" as const }])
    assert.equal(authorizeAccountGoal(selection, edit, history, bad)?.op, "none");
  for (receipt of [{ ...saved, change: {} }, { ...saved, linkedGoal: {} }, { ...saved, workEvidenceAdded: 1 },
    { ...saved, decision: {} }, { ...saved, conversationRequestId: randomUUID() }, { ...saved, actionStatus: "needs_clarification" }]) {
    const rejected = await readAccountGoals(db, owner, edit, history);
    assert.equal(rejected.correctionEvidenceId, undefined);
    assert.notEqual(authorizeAccountGoal(rejected, edit, history, action)?.op, "record_progress");
    const question = [history[0]!, { role: "assistant" as const, text: "读完认知科学读了多少？" }];
    const unverified = await readAccountGoals(db, owner, edit, question);
    assert.notEqual(authorizeAccountGoal(unverified, edit, question, { ...action, goalId: goal.id })?.op, "record_progress");
    assert.ok(!unverified.goals.some(item => item.recentAmounts?.length));
  }
  receipt = saved;
  const renamed = await readAccountGoals(db, owner, ask("我今天做了哪些习惯？"), history);
  assert.equal(renamed.scope, "titles");
  receipt = { ...saved, goal: { ...saved.goal, evidenceId: randomUUID() } };
  assert.equal((await readAccountGoals(db, owner, edit, history)).scope, "stale");
});

test("topic matching precedes the provider cap, and conflicting or unrelated requests do not expose detail", async () => {
  const tx = await sampleGoal();
  for (let i = 0; i < 14; i++) await tx.goal.create({ data: {
    userId: owner, title: "调研课题" + String(i).padStart(2, "0"), goalType: "simple", progressMode: "open" } });
  const named = await selectAssistantGoals(tx, owner, { message: "调研课题13下一步做什么" });
  assert.equal(named.goals[0]?.title, "调研课题13");
  const conflict = await selectAssistantGoals(tx, owner, { message: "调研课题13今天写了摘要", goalId: tx.state.goals[0]!.id });
  assert.equal(conflict.scope, "conflict");
  assert.deepEqual(conflict.goals, []);
  const titles = await selectAssistantGoals(tx, owner, { message: "今天天气很好" });
  assert.equal(titles.truncated, true);
  assert.equal(titles.goals.length, 12);
  assert.doesNotMatch(JSON.stringify(foregroundGoalContext(titles)), /阅读第二章|quantity|2027-04-30/u);
});

test("the summary byte cap includes practice candidates and identifies omitted habits", async () => {
  const { db, habits } = habitFixture();
  const summary = await readAssistantPersonalContext(db, owner, request("我的习惯怎么样？"), [], habits, 3340);
  assert.ok(summary?.truncated);
  assert.ok(summary.habitOverview?.items.length);
  assert.equal(summary.habitOverview.totalActive, 3);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 756);
});

test("a model cannot turn a goal-only request into an additional habit, or invent a linked goal", () => {
  const message = "帮我添加目标：读完认知科学";
  const habit = { intent: "create_habit", title: "每天读书", action: "每天读书", cue: null, quote: null,
    habitId: null, when: null, status: null, confidence: 1, initiationLevel: null, reply: "好" };
  assert.notEqual(authorizeAssistantCommand(habit, message, []).intent, "create_habit");
  const selection = { scope: "titles" as const, goals: [], truncated: false };
  const command = { ...habit, target: null, habitPlan: { goalTitle: "提升阅读效率" } } as SafeAssistantCommand;
  assert.equal(allowLinkedGoal(selection, "创建每天读书习惯，不要关联目标提升阅读效率", [], command), false);
  assert.equal(allowLinkedGoal(selection, "创建每天读书习惯", [], command), false);
  const source = "名称：每天读书\n具体行为：每天读书\n成长目标：提升阅读效率";
  assert.equal(allowLinkedGoal(selection, "好", [{ role: "assistant", text: source }], command), true);
  assert.equal(allowLinkedGoal(selection, "好", [{ role: "assistant", text: "目的：提升阅读效率\n" +
    source.replace("成长目标：提升阅读效率", "成长目标：每月读一本书") }], command), false);
  assert.equal(allowLinkedGoal({ ...selection, scope: "disabled" }, "好", [{ role: "assistant", text: source }], command), false);
});
