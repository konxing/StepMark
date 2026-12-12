import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import type { AssistantRequest } from "../src/server/assistant-request";
import { authorizeAssistantCommand, type ParsedAssistantCommand } from "../src/server/assistant-command";
import { PendingHabitCreation, PendingHabitFeedback, readPendingHabitCreationContext, recoverHabitCreationHistory,
  waitForPendingHabitCreation, waitForPreviousHabitFeedback, PendingConversationDependency,
  waitForPreviousGoal } from "../src/server/assistant-conversation-dependency";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_DEFERRED } from "../src/server/assistant-conversation";

const owner = "00000000-0000-4000-8000-000000000001";
const parentId = "00000000-0000-4000-8000-000000000002";
const childId = "00000000-0000-4000-8000-000000000003";
const now = new Date("2026-12-08T04:00:00Z");
test("goal follow-ups wait only for the same owner's referenced nonterminal analysis", async () => {
  const retryAt = new Date(now.getTime() + 30_000);
  let row: { status: string; notBefore?: Date; lastError?: string } | null = null;
  const db = { modelFitJob: { findFirst: async ({ where }: { where: unknown }) => {
    assert.deepEqual(where, { userId: owner, subjectType: "conversation", subjectId: parentId,
      jobType: CONVERSATION_ANALYSIS_JOB, inputPayload: { path: ["body", "requestId"], equals: childId } });
    return row;
  } } } as unknown as PrismaClient;
  const wait = () => waitForPreviousGoal(db, owner, parentId, childId, now);
  for (row of [null, { status: "DONE" }, { status: "FAILED" }, { status: "SKIPPED", lastError: "cancelled" }])
    await wait();
  for (row of [{ status: "PENDING", notBefore: retryAt }, { status: "CLAIMED", notBefore: now },
    { status: "SKIPPED", lastError: CONVERSATION_DEFERRED }]) {
    const expected = row.notBefore === retryAt ? retryAt : new Date(now.getTime() + 2_000);
    await assert.rejects(wait, (error: unknown) => {
      assert.ok(error instanceof PendingConversationDependency);
      assert.deepEqual(error.retryAt, expected);
      return true;
    });
  }
});
const history: NonNullable<AssistantRequest["history"]> = [
  { role: "user", text: "我想提升排查时验证假设的能力。" },
  { role: "assistant", text: "名称：先列假设\n具体行为：排查前写出两个可能原因\n触发情境：开始排查时\n可以按这个方案建立习惯。" }
];
const parent: AssistantRequest = { message: "好，就这样", requestId: parentId,
  responseMode: "conversation", localDate: "2026-12-08", consentToAI: true, history };
const body: AssistantRequest = { message: "今天上午完成了先列假设。", requestId: childId,
  responseMode: "conversation", localDate: "2026-12-08", consentToAI: true,
  history: [...history, { role: "user", text: parent.message }, { role: "assistant", text: "可以，按这个方案执行。" }] };
const proposal: ParsedAssistantCommand = { intent: "record_opportunity", habitId: null, title: null, action: null,
  cue: null, status: "done", when: "today", initiationLevel: null, confidence: 0.95, quote: null,
  reply: "收到。", requestRefit: false };

function store(pending = true, parentBody = parent, result?: unknown) {
  const retryAt = new Date(now.getTime() + 30_000);
  const db = { modelFitJob: {
    findFirst: async ({ where }: any) => {
      assert.equal(where.userId, owner);
      assert.equal(where.inputPayload.equals, childId);
      return { createdAt: now };
    },
    findMany: async ({ where }: any) => {
      assert.equal(where.userId, owner);
      assert.deepEqual(where.createdAt, { lt: now });
      return pending ? [{ inputPayload: { body: parentBody }, notBefore: retryAt,
        status: result === undefined ? "PENDING" : "DONE", result: result ?? null }] : [];
    }
  }, habit: { findFirst: async () => null } } as unknown as PrismaClient;
  return { db, retryAt };
}

test("feedback waits for its accepted creation retry, preserving that retry deadline", async () => {
  const { db, retryAt } = store();
  assert.deepEqual(await readPendingHabitCreationContext(db, owner, body, []), [{
    requestId: parentId, title: "先列假设", action: "排查前写出两个可能原因", cue: "开始排查时",
    acceptance: "accepted", response: parent.message
  }]);
  await assert.rejects(waitForPendingHabitCreation(db, owner, body, proposal, [], now),
    (error: unknown) => error instanceof PendingHabitCreation && error.retryAt.getTime() === retryAt.getTime());
});

test("an immediate unnamed feedback can bind the recent unique accepted proposal", async () => {
  const { db } = store();
  await assert.rejects(waitForPendingHabitCreation(db, owner, { ...body, message: "今天上午做了。" }, proposal, [], now), PendingHabitCreation);
});

test("independent owned feedback and ordinary chat do not wait for a creation", async () => {
  const db = {} as PrismaClient;
  await waitForPendingHabitCreation(db, owner, { ...body, message: "今天上午完成了阅读。" },
    { ...proposal, habitId: owner }, [{ id: owner, title: "阅读" }], now);
  await waitForPendingHabitCreation(db, owner, body, { ...proposal, intent: "chat" }, [], now);
});

test("a stale owned model ID or prior feeling quote cannot bypass the accepted creation dependency", async () => {
  const { db } = store();
  const other = { id: owner, title: "阅读" };
  const current = { ...body, message: "今天上午做了。" };
  await assert.rejects(waitForPendingHabitCreation(db, owner, current, null, [other], now), PendingHabitCreation);
  await assert.rejects(waitForPendingHabitCreation(db, owner, current,
    { ...proposal, habitId: other.id, intent: "record_reflection", when: null, confidence: .6, quote: "这次开始得很自然" },
    [other], now), PendingHabitCreation);
  const feeling = { ...body, message: "这次开始得很自然。", history: [...body.history!,
    { role: "user" as const, text: current.message }, { role: "assistant" as const, text: "先列假设这次感觉怎么样？" }] };
  await assert.rejects(waitForPendingHabitCreation(db, owner, feeling,
    { ...proposal, habitId: other.id, intent: "record_reflection", when: null, quote: feeling.message }, [other], now), PendingHabitCreation);
});

test("a hypothetical or unrelated turn is not held behind the pending creation", async () => {
  const { db } = store();
  await waitForPendingHabitCreation(db, owner, { ...body, message: "假设今天上午完成了先列假设。" }, proposal, [], now);
  await waitForPendingHabitCreation(db, owner, { ...body, message: "今天完成了跑步。" }, { ...proposal, title: "跑步" }, [], now);
  assert.deepEqual(await readPendingHabitCreationContext(db, owner, { ...body, history: [] }, []), []);
  await waitForPendingHabitCreation(db, owner, { ...body, message: "今天完成了跑步。", history: [
    ...body.history!, { role: "user", text: "聊聊跑步。" }, { role: "assistant", text: "跑步感觉如何？" }
  ] }, proposal, [], now);
});

test("a completed or absent parent allows the feedback to proceed normally", async () => {
  const { db } = store(false);
  await waitForPendingHabitCreation(db, owner, body, proposal, [], now);
});

test("natural assent survives failure before interpretation and binds only the actual created habit on retry", async () => {
  const naturalParent = { ...parent, message: "这个安排适合我，照这份方案落实吧。" };
  const feedback = { ...body, message: "今天上午做了。", history: [
    ...history, { role: "user" as const, text: naturalParent.message },
    { role: "assistant" as const, text: "可以，按这个方案执行。" }
  ] };
  const pending = store(true, naturalParent);
  const context = await readPendingHabitCreationContext(pending.db, owner, feedback, []);
  assert.equal(context[0]?.acceptance, "awaiting_interpretation");
  assert.equal(context[0]?.requestId, parentId);
  await assert.rejects(waitForPendingHabitCreation(pending.db, owner, feedback, proposal, [], now), PendingHabitCreation);
  assert.deepEqual(await recoverHabitCreationHistory(pending.db, owner, feedback, []), feedback.history);

  const habit = { id: "00000000-0000-4000-8000-000000000004", title: "先列假设" };
  const completed = store(true, naturalParent, { change: { kind: "habit_created", habitId: habit.id, habitTitle: habit.title } });
  const recovered = await recoverHabitCreationHistory(completed.db, owner, feedback, [habit]);
  const command = authorizeAssistantCommand(proposal, feedback.message, [habit], recovered);
  assert.equal(command.intent, "record_opportunity");
  assert.equal(command.target?.id, habit.id);
  await waitForPendingHabitCreation(completed.db, owner, { ...feedback, history: recovered }, command, [habit], now);
  // A real result from an absent/archived/other user's habit is not a binding.
  assert.deepEqual(await recoverHabitCreationHistory(completed.db, owner, feedback, []), feedback.history);
});

test("an unresolved response never becomes a saved habit when interpretation declines creation", async () => {
  const declined = { ...parent, message: "先不要保存，聊聊别的。" };
  const db = store(true, declined, { change: null }).db;
  assert.deepEqual(await readPendingHabitCreationContext(db, owner, body, []), []);
  assert.deepEqual(await recoverHabitCreationHistory(db, owner, body, []), body.history);
});

test("a just-committed exact owned creation defers a stale snapshot and a fresh snapshot proceeds", async () => {
  const habit = { id: "00000000-0000-4000-8000-000000000004", title: "先列假设" };
  const { db } = store(true, parent, { change: { kind: "habit_created", habitId: habit.id, habitTitle: habit.title } });
  let available = true, lookups = 0;
  db.habit.findFirst = (async ({ where, select }: any) => {
    lookups++;
    assert.deepEqual(where, { id: habit.id, userId: owner, title: habit.title, archivedAt: null });
    assert.deepEqual(select, { id: true });
    return available ? { id: habit.id } : null;
  }) as typeof db.habit.findFirst;
  const before = Date.now();
  await assert.rejects(recoverHabitCreationHistory(db, owner, body, []), (error: unknown) =>
    error instanceof PendingHabitCreation && error.retryAt.getTime() >= before + 2_000);
  assert.equal(lookups, 1);
  const fresh = await recoverHabitCreationHistory(db, owner, body, [habit]);
  assert.equal(fresh.at(-1)?.text, "已建立「先列假设」。");assert.equal(lookups, 1);
  // The exact owner/active predicate returns null for foreign, archived or absent rows.
  available = false;
  assert.deepEqual(await recoverHabitCreationHistory(db, owner, body, []), body.history);assert.equal(lookups, 2);
  assert.deepEqual(await recoverHabitCreationHistory(db, owner, { ...body, history: [] }, []), []);
  assert.equal(lookups, 2);
});

test("restated routine acknowledgements keep the original parent and prefer its real committed habit", async () => {
  const completionId = "00000000-0000-4000-8000-000000000006";
  const habit = { id: "00000000-0000-4000-8000-000000000004", title: "先列假设" };
  const completion = { ...body, requestId: completionId, history: [
    ...history, { role: "user" as const, text: parent.message }, history[1]!
  ] };
  const feeling = { ...body, message: "这次开始得很自然，不用刻意提醒。", history: [
    ...completion.history, { role: "user" as const, text: completion.message },
    { role: "assistant" as const, text: "先列假设这次开始时感觉怎么样？" }
  ] };
  const { db, retryAt } = store();
  const row = (input: AssistantRequest, status = "PENDING", result: unknown = null) =>
    ({ inputPayload: { body: input }, notBefore: retryAt, status, result });
  let rows = [row(completion), row(parent)]; // The existing query is newest first.
  db.modelFitJob.findMany = (async () => rows) as unknown as typeof db.modelFitJob.findMany;
  assert.deepEqual((await readPendingHabitCreationContext(db, owner, feeling, [])).map(plan => plan.requestId), [parentId]);
  await assert.rejects(waitForPendingHabitCreation(db, owner, feeling,
    { ...proposal, intent: "record_reflection", when: null, quote: feeling.message }, [], now), PendingHabitCreation);
  // An older same-routine response absent from this conversation cannot win.
  rows.push(row({ ...parent, requestId: owner, message: "好的，执行这个安排。" }));
  assert.deepEqual((await readPendingHabitCreationContext(db, owner, feeling, [])).map(plan => plan.requestId), [parentId]);
  rows = [row(completion), row(parent, "DONE", { change: { kind: "habit_created", habitId: habit.id, habitTitle: habit.title } })];
  assert.deepEqual(await readPendingHabitCreationContext(db, owner, feeling, [habit]), []);
  assert.equal((await recoverHabitCreationHistory(db, owner, feeling, [habit])).at(-1)?.text, "已建立「先列假设」。");
  const distinct = { ...parent, requestId: "00000000-0000-4000-8000-000000000007", message: "可以", history: [
    { role: "user" as const, text: "换一种更短的行动。" },
    { role: "assistant" as const, text: "名称：先列假设\n具体行为：写下一条待验证问题" }
  ] };
  const both = { ...feeling, history: [...parent.history!, { role: "user" as const, text: parent.message },
    ...distinct.history, { role: "user" as const, text: distinct.message },
    { role: "assistant" as const, text: "先列假设开始时感觉如何？" }] };
  rows = [row(distinct), row(parent)];
  assert.equal((await readPendingHabitCreationContext(db, owner, both, [])).length, 2);
  const another = { ...habit, id: "00000000-0000-4000-8000-000000000008" };
  rows = [row(completion, "DONE", { change: { kind: "habit_created", habitId: another.id, habitTitle: another.title } }),
    row(parent, "DONE", { change: { kind: "habit_created", habitId: habit.id, habitTitle: habit.title } })];
  assert.deepEqual(await recoverHabitCreationHistory(db, owner, feeling, [habit, another]), feeling.history);
});

test("an undated own feeling waits only for its exact preceding pending completion", async () => {
  const habit = { id: "00000000-0000-4000-8000-000000000004", title: "先列假设" };
  const other = { id: "00000000-0000-4000-8000-000000000005", title: "阅读" };
  const previous = { ...body, message: "今天上午完成了先列假设。" };
  const feeling: AssistantRequest = { ...body, message: "这次开始得很自然，不用刻意提醒。", history: [
    { role: "user", text: previous.message }, { role: "assistant", text: "先列假设这次开始时感觉怎么样？" }
  ] };
  const retryAt = new Date(now.getTime() + 10_000);
  let status = "PENDING", parentBody = previous, lastError: string | null = null, queries = 0;
  const db = { modelFitJob: { findFirst: async ({ where, select }: any) => {
    queries++;
    assert.deepEqual(where, { userId: owner, subjectType: "conversation", subjectId: parentId, jobType: "conversation_analysis" });
    assert.deepEqual(select, { inputPayload: true, status: true, lastError: true, notBefore: true });
    return { inputPayload: { body: parentBody }, status, lastError, notBefore: retryAt };
  } } } as unknown as PrismaClient;
  const wait = (input = feeling) => waitForPreviousHabitFeedback(db, owner, input, [habit, other], parentId, now);
  for (const pending of ["PENDING", "CLAIMED", "SKIPPED"]) {
    status = pending;lastError = pending === "SKIPPED" ? "CONVERSATION_AWAITING_CAPACITY" : null;
    await assert.rejects(wait(), (error: unknown) => error instanceof PendingHabitFeedback &&
      error instanceof PendingHabitCreation && error.retryAt.getTime() === retryAt.getTime());
  }
  for (const terminal of ["DONE", "FAILED", "CANCELLED", "SKIPPED"]) {
    status = terminal;lastError = null;await wait();
  }
  status = "PENDING";parentBody = { ...previous, message: "另一条完成反馈。" };await wait();
  parentBody = { ...previous, message: "假设今天上午完成了先列假设。" };
  await wait({ ...feeling, history: [{ role: "user", text: parentBody.message }, feeling.history![1]!] });
  parentBody = previous;
  const before = queries;
  for (const message of ["假设我这次开始得很自然。", "我的朋友这次开始得很自然。", "这次开始得很自然，不要保存。",
    "昨天开始得很自然。", "2026-12-07开始得很自然。", "阅读这次开始得很自然。", "现在聊天感觉很好。"])
    await wait({ ...feeling, message });
  await waitForPreviousHabitFeedback({} as PrismaClient, owner, feeling, [habit], undefined, now);
  assert.equal(queries, before);
});
