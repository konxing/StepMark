import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import type { AssistantRequest } from "../src/server/assistant-request";
import type { ParsedAssistantCommand } from "../src/server/assistant-command";
import { PendingHabitCreation, readPendingHabitCreationContext, waitForPendingHabitCreation } from "../src/server/assistant-conversation-dependency";

const owner = "00000000-0000-4000-8000-000000000001";
const parentId = "00000000-0000-4000-8000-000000000002";
const childId = "00000000-0000-4000-8000-000000000003";
const now = new Date("2026-12-08T04:00:00Z");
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

function store(pending = true) {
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
      return pending ? [{ inputPayload: { body: parent }, notBefore: retryAt }] : [];
    }
  } } as unknown as PrismaClient;
  return { db, retryAt };
}

test("feedback waits for its accepted creation retry, preserving that retry deadline", async () => {
  const { db, retryAt } = store();
  assert.deepEqual(await readPendingHabitCreationContext(db, owner, body, []), [{
    requestId: parentId, title: "先列假设", action: "排查前写出两个可能原因", cue: "开始排查时"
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
  await waitForPendingHabitCreation(db, owner, body, { ...proposal, habitId: owner }, [{ id: owner, title: "阅读" }], now);
  await waitForPendingHabitCreation(db, owner, body, { ...proposal, intent: "chat" }, [], now);
});

test("a hypothetical or unrelated turn is not held behind the pending creation", async () => {
  const { db } = store();
  await waitForPendingHabitCreation(db, owner, { ...body, message: "假设今天上午完成了先列假设。" }, proposal, [], now);
  await waitForPendingHabitCreation(db, owner, { ...body, message: "今天完成了跑步。", history: [
    ...body.history!, { role: "user", text: "聊聊跑步。" }, { role: "assistant", text: "跑步感觉如何？" }
  ] }, proposal, [], now);
});

test("a completed or absent parent allows the feedback to proceed normally", async () => {
  const { db } = store(false);
  await waitForPendingHabitCreation(db, owner, body, proposal, [], now);
});
