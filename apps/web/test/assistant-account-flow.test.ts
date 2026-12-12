import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PrismaClient } from "../src/generated/prisma/client";
import { analyzeAssistantRequest } from "../src/server/assistant-analysis";
import { readAccountGoals, foregroundGoalContext } from "../src/server/assistant-account-context";
import { presentAnalysisResult } from "../src/server/assistant-conversation-jobs";
import { assistantRequestFingerprint, type AssistantRequest } from "../src/server/assistant-request";
import { makeMockTx } from "./fixtures/goal-transaction";

test("conversation analysis sends scoped data to the API and commits only grounded actions", async t => {
  const owner = randomUUID();
  const tx = makeMockTx();
  const habit = { id: randomUUID(), title: "晨间散步" };
  const foreign = await tx.goal.create({ data: { userId: randomUUID(), title: "其他账户的私有目标",
    progressMode: "open", goalType: "open" } });
  type Key = { where: { userId_requestId: { userId: string; requestId: string } } };
  type Receipt = { requestId: string; userId: string; result: unknown };
  const receipts = new Map<string, Receipt>();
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
    modelFitJob: { findFirst: async () => null },
    habit: { findMany: async ({ where }: { where: { userId: string } }) => { assert.equal(where.userId, owner); return [habit]; } },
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
    goalContext: { scope: string; selectedGoalId?: string } }[] = [];
  let goalAction: unknown = null;
  t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    const content = JSON.parse(String(init.body)).messages.at(-1).content;
    assert.doesNotMatch(content, /其他账户的私有目标/u);
    prompts.push(JSON.parse(content));
    const action = { intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
      when: null, initiationLevel: null, confidence: 1, quote: null, reply: "已为你添加了目标。", goalAction };
    return Response.json({ choices: [{ message: { content: JSON.stringify(action) } }] });
  });
  const request = (message: string): AssistantRequest => ({ requestId: randomUUID(), message,
    consentToAI: true, consentUserId: owner, responseMode: "conversation", includeGoalContext: true,
    localDate: new Date().toISOString().slice(0, 10) });
  async function send(body: AssistantRequest) {
    const result = await analyzeAssistantRequest(db, owner, body, assistantRequestFingerprint(owner, body),
      "test-session", new AbortController().signal);
    return presentAnalysisResult(result, "turn", body.message);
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
  const progress = { ...request("我今天又读了20页。"), selectedGoalId: goal.id };
  goalAction = { op: "record_progress", kind: "completed_content", quote: "今天又读了20页",
    progressKind: "delta", progressValue: 20, confidence: 1 };
  const saved = await send(progress);
  assert.equal(prompts.at(-1)?.goalContext.selectedGoalId, goal.id);
  assert.equal(prompts.at(-1)?.ownedGoals[0]?.title, goal.title);
  assert.match(saved.analysisNotice!, /进展已记录/u);
  const replayed = await send(progress);
  assert.equal(replayed.analysisNotice, saved.analysisNotice);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(tx.state.evidence[0]?.goalId, goal.id);
  assert.equal(tx.state.evidence[0]?.quote, "今天又读了20页");
  assert.equal(receipts.size, 2);
  const overview = await readAccountGoals(db, owner, request("我的目标进度如何？"), []);
  assert.equal(foregroundGoalContext(overview).goals[0]?.title, goal.title);
  const wrong = await send({ ...progress, requestId: randomUUID(), selectedGoalId: foreign.id });
  assert.match(wrong.analysisNotice!, /无法找到所选目标/u);
  assert.deepEqual(prompts.at(-1)?.ownedGoals, []);
  assert.equal(tx.state.evidence.length, 1);
  assert.equal(receipts.size, 2);
  goalAction = null;
  await send(request("聊聊晨间散步的好处"));
  assert.deepEqual(prompts.at(-1)?.ownedEvents, []);
});
