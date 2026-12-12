import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { PrismaClient } from "../src/generated/prisma/client";
import { analyzeAssistantRequest } from "../src/server/assistant-analysis";
import { CONVERSATION_ANALYSIS_JOB, CONVERSATION_ANALYSIS_MODEL } from "../src/server/assistant-conversation";
import { conversationAnalysisHandler } from "../src/server/assistant-conversation-jobs";
import { requireAssistantAccount } from "../src/server/assistant-request";
import { ApiError } from "../src/server/security";

const owner = randomUUID(), other = randomUUID();
const request = {
  requestId: randomUUID(), message: "我的习惯和能力怎么样？", localDate: "2026-12-12",
  consentToAI: true as const, responseMode: "conversation" as const, personalGrowthContext: "summary-v1" as const
};

test("legacy plain chat remains available while a bound client requires this account's consent", () => {
  const { personalGrowthContext: _growth, ...plain } = request;
  assert.doesNotThrow(() => requireAssistantAccount(owner, plain));
  assert.throws(() => requireAssistantAccount(owner, plain, true), { status: 409, code: "ASSISTANT_CONSENT_ACCOUNT_CHANGED" });
  assert.throws(() => requireAssistantAccount(owner, { ...plain, consentUserId: other }), { status: 409 });
  assert.doesNotThrow(() => requireAssistantAccount(owner, { ...request, consentUserId: owner }, true));
});

test("a queued analysis checks the snapshot account before even reading a replay receipt", async () => {
  const reads: string[] = [];
  const db = {
    assistantAction: { findUnique: async ({ where }: { where: { userId_requestId: { userId: string } } }) => {
      reads.push(where.userId_requestId.userId);
      return null;
    } },
    user: { findFirst: async () => null }
  } as unknown as PrismaClient;
  const run = async (consentUserId: string) => {
    const id = randomUUID();
    const handler = await conversationAnalysisHandler.prepare({ db,
      job: { id, userId: owner, subjectType: "conversation", subjectId: randomUUID(),
        jobType: CONVERSATION_ANALYSIS_JOB, modelCode: CONVERSATION_ANALYSIS_MODEL,
        attempts: 1, requestedRevision: 1, cancelRequestedAt: null, consentScope: null, requestSource: "conversation",
        inputPayload: { body: { ...request, consentUserId }, sessionBinding: "test" } },
      fence: { jobId: id, leaseToken: randomUUID(), attempt: 1, requestedRevision: 1, signal: new AbortController().signal }
    });
    return handler.run(new Date());
  };
  await assert.rejects(run(other), error => {
    assert.ok(error instanceof ApiError);
    assert.equal(error.code, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    assert.equal(conversationAnalysisHandler.terminalStatus?.(error), "CANCELLED");
    return true;
  });
  assert.deepEqual(reads, []);
  await assert.rejects(run(owner.toUpperCase()), /CONVERSATION_OWNER_UNAVAILABLE/u);
  assert.deepEqual(reads, [owner]);
});

test("direct analysis rejects absent or stale growth consent before reading account state", async () => {
  let reads = 0;
  const db = { user: { findUnique: async () => { reads++; return null; } } } as unknown as PrismaClient;
  for (const consentUserId of [undefined, other]) {
    await assert.rejects(analyzeAssistantRequest(db, owner, {
      ...request, consentUserId, consentToResearch: true, researchGrantAt: new Date().toISOString()
    }, "digest", "test", new AbortController().signal), /ASSISTANT_CONSENT_ACCOUNT_CHANGED/u);
  }
  assert.equal(reads, 0);
});
