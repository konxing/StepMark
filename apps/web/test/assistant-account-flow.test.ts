import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PrismaClient } from "../src/generated/prisma/client";
import { analyzeAssistantRequest } from "../src/server/assistant-analysis";
import { readAccountGoals, foregroundGoalContext } from "../src/server/assistant-account-context";
import { presentAnalysisResult } from "../src/server/assistant-conversation-jobs";
import { readConversationHistory } from "../src/server/assistant-conversation";
import { assistantRequestFingerprint, type AssistantRequest } from "../src/server/assistant-request";
import { makeMockTx } from "./fixtures/goal-transaction";

test("conversation analysis sends scoped data to the API and commits only grounded actions", async t => {
  const owner = randomUUID();
  const tx = makeMockTx();
  const habit = { id: randomUUID(), title: "晨间散步" };
  const foreign = await tx.goal.create({ data: { userId: randomUUID(), title: "其他账户的私有目标",
    progressMode: "open", goalType: "open" } });
  type Key = { where: { userId_requestId: { userId: string; requestId: string } } };
  type Receipt = { requestId: string; userId: string; intent?: string; result: unknown };
  const receipts = new Map<string, Receipt>();
  let waiting: { requestId: string; analysisId: string; notBefore: Date } | undefined;
  const db = {
    ...tx,
    assistantAction: {
      findUnique: async ({ where }: Key) => {
        assert.equal(where.userId_requestId.userId, owner);
        return receipts.get(where.userId_requestId.requestId) ?? null;
      },
      create: async ({ data }: { data: Receipt }) => {
        assert.equal(data.userId, owner);
        assert.equal(receipts.has(data.requestId), false);
        receipts.set(data.requestId, data);
      },
      count: async () => 0,
      updateMany: async ({ where, data }: { where: Receipt; data: Partial<Receipt> }) => {
        assert.equal(where.userId, owner);
        Object.assign(receipts.get(where.requestId)!, data);
        return { count: 1 };
      }
    },
    modelFitJob: { findFirst: async ({ where }: { where: { userId: string; subjectId?: string; inputPayload?: { equals: string } } }) => {
      if (!waiting || !where.subjectId || !where.inputPayload) return null;
      assert.equal(where.userId, owner);
      assert.equal(where.subjectId, waiting.requestId);
      assert.equal(where.inputPayload?.equals, waiting.analysisId);
      return { status: "PENDING", notBefore: waiting.notBefore };
    } },
    habit: {
      findMany: async ({ where }: { where: { userId: string } }) => { assert.equal(where.userId, owner); return [habit]; },
      findFirst: async () => assert.fail("a goal-only question must not request progress for the unrelated habit")
    },
    habitEvent: { findMany: async () => [{ id: randomUUID(), habitId: habit.id, completed: true,
      eligible: true, revision: 0, context: { sourceQuote: "PRIVATE_PREVIOUS_QUOTE" } }] },
    $transaction: async (run: (input: PrismaClient) => unknown): Promise<unknown> => run(db)
  } as unknown as PrismaClient;
  const state = globalThis as { stepmarkPrisma?: unknown };
  const originalDb = state.stepmarkPrisma;
  const env = process.env;
  t.after(() => { state.stepmarkPrisma = originalDb; process.env = env; });
  state.stepmarkPrisma = db;
  process.env = { NODE_ENV: "test", AI_ASSISTANT_DIGEST_SECRET: randomUUID(),
    AI_ASSISTANT_PROVIDER: "openai", AI_ASSISTANT_API_KEY: "synthetic", AI_ASSISTANT_MODEL: "fixture" };
  const prompts: { ownedEvents: unknown[]; ownedGoals: { id: string; title: string; reportedCompleted: number | null }[];
    goalContext: { scope: string; selectedGoalId?: string; correctionEvidenceId?: string } }[] = [];
  let goalAction: unknown = null;
  let attemptHabitLookup = false;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    const content = JSON.parse(String(init.body)).messages.at(-1).content;
    assert.doesNotMatch(content, /其他账户的私有目标/u);
    prompts.push(JSON.parse(content));
    const action = { intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
      when: null, initiationLevel: null, confidence: 1, quote: null, reply: "已为你添加了目标。", goalAction };
    const proposal = attemptHabitLookup ? { ...action, intent: "check_progress", habitId: habit.id } : action;
    return Response.json({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  });
  const request = (message: string): AssistantRequest => ({ requestId: randomUUID(), message,
    consentToAI: true, consentUserId: owner, responseMode: "conversation", includeGoalContext: true,
    localDate: new Date().toISOString().slice(0, 10) });
  async function send(body: AssistantRequest, previousConversationRequestId?: string) {
    const result = await analyzeAssistantRequest(db, owner, body, assistantRequestFingerprint(owner, body),
      "test-session", new AbortController().signal, undefined, undefined, undefined, previousConversationRequestId);
    return presentAnalysisResult(result, randomUUID(), body.message);
  }
  const create = request("帮我添加目标：读完认知科学");
  const disabled = await send({ ...create, includeGoalContext: false });
  assert.match(disabled.analysisNotice!, /未启用目标授权/u);
  assert.doesNotMatch(disabled.reply, /已为你添加/u);
  assert.equal(prompts.at(-1)?.goalContext.scope, "disabled");
  assert.equal(receipts.size, 0);
  const created = await send(create);
  assert.match(created.analysisNotice!, /已建立目标「读完认知科学」/u);
  const goal = tx.state.goals.find(g => g.userId === owner)!;
  assert.equal(goal.title, "读完认知科学");
  const remember = (body: AssistantRequest, receipt: Awaited<ReturnType<typeof send>>) => {
    const requestId = receipt.conversationRequestId;
    receipts.set(requestId, { requestId, userId: owner, intent: "conversation",
      result: { userMessage: body.message, analysisReceipt: receipt } });
    return [{ role: "user" as const, text: body.message }, { role: "assistant" as const, text: "请以处理结果为准。" }];
  };
  const progress = { ...request("今天又读了20页。"), history: remember(create, created) };
  goalAction = { op: "record_progress", kind: "completed_content", quote: "今天又读了20页",
    progressKind: "delta", progressValue: 20, confidence: 1 };
  const saved = await send(progress, created.conversationRequestId);
  assert.equal(prompts.at(-1)?.goalContext.selectedGoalId, goal.id);
  assert.equal(prompts.at(-1)?.ownedGoals[0]?.title, goal.title);
  assert.match(saved.analysisNotice!, /进展已记录/u);
  assert.equal(saved.encouragement, undefined);
  const replayed = await send(progress, created.conversationRequestId);
  assert.equal(replayed.analysisNotice, saved.analysisNotice);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(tx.state.evidence[0]?.goalId, goal.id);
  assert.equal(tx.state.evidence[0]?.quote, "今天又读了20页");
  assert.equal(receipts.size, 3);
  const overview = await readAccountGoals(db, owner, request("我的目标进度如何？"), []);
  assert.equal(foregroundGoalContext(overview).goals[0]?.title, goal.title);
  const wrong = await send({ ...progress, requestId: randomUUID(), selectedGoalId: foreign.id });
  assert.match(wrong.analysisNotice!, /无法找到所选目标/u);
  assert.deepEqual(prompts.at(-1)?.ownedGoals, []);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(receipts.size, 3);
  const progressHistory = remember(progress, saved);
  const switched = await readAccountGoals(db, owner, { ...request("今天又读了20分钟。"),
    historyRefs: [saved.conversationRequestId + ":user"] }, progressHistory);
  assert.notEqual(switched.scope, "selected");
  assert.deepEqual(switched.goals, []);
  const correction = { ...request("更正上一条，其实是12页。"), history: progressHistory };
  const parent = receipts.get(saved.conversationRequestId)!;
  const committed = parent.result;
  waiting = { requestId: saved.conversationRequestId, analysisId: progress.requestId, notBefore: new Date(Date.now() + 30_000) };
  parent.result = { userMessage: progress.message, analysisPending: true, analysisRequestId: progress.requestId };
  const calls = prompts.length;
  const retryTime = waiting.notBefore.getTime();
  await assert.rejects(send(correction, saved.conversationRequestId), (error: unknown) => error instanceof Error &&
    error.message === "ASSISTANT_GOAL_PROGRESS_PENDING" && "retryAt" in error &&
    error.retryAt instanceof Date && error.retryAt.getTime() === retryTime);
  assert.equal(prompts.length, calls);
  assert.equal(tx.state.evidence.length, 1);
  waiting = undefined;
  parent.result = committed;
  const evidenceId = tx.state.evidence[0]!.id;
  goalAction = { op: "record_progress", kind: "correction", quote: "其实是12页",
    evidenceId, progressKind: "delta", progressValue: 12, confidence: 1 };
  const corrected = await send(correction, saved.conversationRequestId);
  assert.equal(prompts.at(-1)?.goalContext.selectedGoalId, goal.id);
  assert.equal(prompts.at(-1)?.goalContext.correctionEvidenceId, evidenceId);
  assert.match(corrected.analysisNotice!, /进展已更正/u);
  assert.match(corrected.analysisNotice!, /读完认知科学.*当次新增 12 页/u);
  assert.equal(tx.state.evidence[0]?.reviewStatus, "corrected");
  assert.equal(tx.state.evidence[0]?.progressValue, 20);
  assert.equal(tx.state.evidence[1]?.supersedesId, evidenceId);
  assert.equal(tx.state.evidence[1]?.progressValue, 12);
  assert.equal(tx.state.evidence[1]?.occurredAt?.toISOString(), tx.state.evidence[0]?.occurredAt?.toISOString());
  const read = { ...request("进度呢？"), historyRefs: [corrected.conversationRequestId + ":user"] };
  const history = remember(correction, corrected);
  const selected = await readAccountGoals(db, owner, read, history);
  const projection = foregroundGoalContext(selected);
  assert.equal(projection.goals[0]?.completed, null);
  assert.equal(projection.goals[0]?.percent, null);
  assert.deepEqual(projection.goals[0]?.lastReportedAmount, { value: 12, kind: "delta", unit: "页" });
  assert.doesNotMatch(JSON.stringify(projection), /evidenceId|reviewStatus|其实是|目标的私有/u);
  attemptHabitLookup = true;
  const checked = await send({ ...read, history }, corrected.conversationRequestId);
  assert.equal(checked.progress, null);
  assert.ok(!checked.goal);
  assert.equal(checked.analysisNotice, undefined);
  assert.equal(prompts.at(-1)?.goalContext.selectedGoalId, goal.id);
  attemptHabitLookup = false;
  // A second attempt referencing the superseded evidence must not overwrite its replacement.
  const rejected = await send({ ...correction, requestId: randomUUID() }, saved.conversationRequestId);
  assert.match(rejected.analysisNotice!, /未执行/u);
  assert.equal(tx.state.evidence.length, 2);
  assert.equal(tx.state.evidence.filter(row => row.reviewStatus === "active").length, 1);
  goalAction = null;
  await send(request("聊聊晨间散步的好处"));
  assert.deepEqual(prompts.at(-1)?.ownedEvents, []);
  const complete = request("读完认知科学这个目标已完成。");
  goalAction = { op: "change_status", goalId: goal.id, status: "COMPLETED", quote: complete.message, confidence: 1 };
  const finished = await send(complete);
  assert.equal(goal.status, "COMPLETED");
  assert.equal(finished.encouragement, "trophy");
  const stored = receipts.get(complete.requestId)?.result as typeof finished;
  const archived = presentAnalysisResult(stored, finished.conversationRequestId, complete.message);
  assert.equal(archived.encouragement, "trophy");
  const row = { requestId: finished.conversationRequestId, result: { userMessage: complete.message,
    reply: "我来核对。", analysisRequestId: complete.requestId, analysisReceipt: archived } };
  const historyDb = { assistantAction: { findMany: async ({ where }: { where: { intent?: string } }) => where.intent ? [row] : [] },
    modelFitJob: { findMany: async () => [] } } as unknown as PrismaClient;
  const restored = await readConversationHistory(historyDb, owner);
  assert.deepEqual(restored.filter(item => item.receipt?.encouragement).map(item => item.id),
    [finished.conversationRequestId + ":assistant"]);
  assert.equal((await send({ ...complete, requestId: randomUUID() })).encouragement, undefined);
  assert.equal(tx.state.evidence.filter(item => item.kind === "status_change").length, 1);
});
