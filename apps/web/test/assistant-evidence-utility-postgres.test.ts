import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import {
  GET as assistantGET,
  POST as assistantPOST
} from "../src/app/api/v1/assistant/route";
import { issueSession } from "../src/server/security";
import { buildAssistantEvidenceUtilityInput } from "../src/server/assistant-evidence-utility";
import {
  enqueueEvidenceUtilityResearch,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readEvidenceUtilityFollowUpDecision } from "../src/server/research/evidence-utility-read";

const db = getDb();
const providerFollowUp = "开始时你通常是什么感觉？";
const message = "帮我添加一个每天早晨阅读10页的习惯";
const binaryPath = resolve(
  import.meta.dirname,
  "../../../packages/core/native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const runResearch = createResearchRunner({
  native: new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
});

async function processOneResearchJob() {
  return processModelFitJobs(db, {
    now: new Date(),
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    runResearch
  });
}

function localDate() {
  const date = new Date();
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0")
  ].join("-");
}

async function owner(t: TestContext) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => { await db.user.deleteMany({ where: { id: user.id } }); });
  const token = (await issueSession(user.id, "WECHAT")).token;
  return { userId: user.id, token };
}

function mockProvider(t: TestContext) {
  const oldFetch = globalThis.fetch;
  const oldEnvironment = {
    provider: process.env.AI_ASSISTANT_PROVIDER,
    key: process.env.AI_ASSISTANT_API_KEY,
    model: process.env.AI_ASSISTANT_MODEL
  };
  process.env.AI_ASSISTANT_PROVIDER = "openai";
  process.env.AI_ASSISTANT_API_KEY = "isolated-test-only";
  process.env.AI_ASSISTANT_MODEL = "isolated-json-model";
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      intent: "create_habit",
      habitId: null,
      title: "晨起阅读",
      action: "每天早晨阅读10页",
      cue: "起床以后",
      status: null,
      when: null,
      initiationLevel: null,
      confidence: 0.94,
      quote: null,
      reply: "可以。",
      followUp: providerFollowUp
    }) } }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  t.after(() => {
    globalThis.fetch = oldFetch;
    for (const [key, value] of [
      ["AI_ASSISTANT_PROVIDER", oldEnvironment.provider],
      ["AI_ASSISTANT_API_KEY", oldEnvironment.key],
      ["AI_ASSISTANT_MODEL", oldEnvironment.model]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  return () => calls;
}

function assistantRequest(token: string, requestId: string) {
  return new NextRequest("http://localhost:3000/api/v1/assistant", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      message,
      requestId,
      localDate: localDate(),
      consentToAI: true
    })
  });
}

function assistantStatusRequest(token: string, requestId: string) {
  return new NextRequest(
    `http://localhost:3000/api/v1/assistant?requestId=${encodeURIComponent(requestId)}`,
    { headers: { authorization: `Bearer ${token}` } }
  );
}

test("production assistant POST persists same-request B08 input and replayable provider follow-up", async (t) => {
  const { userId, token } = await owner(t);
  const providerCalls = mockProvider(t);
  const requestId = randomUUID();

  const firstResponse = await assistantPOST(assistantRequest(token, requestId));
  const first = await firstResponse.json() as Record<string, unknown>;
  assert.equal(firstResponse.status, 200, JSON.stringify(first));
  assert.equal(first.followUp, providerFollowUp);

  const job = await db.modelFitJob.findFirst({
    where: {
      userId,
      dedupeKey: `research:${userId}:evidence_utility:${requestId}`
    }
  });
  assert.ok(job, "a normal production assistant POST must enqueue its own B08 job");
  assert.equal(job.status, "PENDING");
  assert.equal(job.requestedRevision, 1);
  assert.deepEqual(job.inputPayload, {
    schemaVersion: 1,
    states: [
      { stateKey: "posterior-unavailable-a", posterior: 0.5 },
      { stateKey: "posterior-unavailable-b", posterior: 0.5 }
    ],
    questions: [{
      questionKey: "assistant-follow-up",
      answerKeys: ["answer", "other"],
      answerProbabilities: [
        { stateKey: "posterior-unavailable-a", probabilities: [0.5, 0.5] },
        { stateKey: "posterior-unavailable-b", probabilities: [0.5, 0.5] }
      ],
      consent: true,
      cooldownActive: false
    }],
    posteriorSupported: false,
    minimumNetUtility: 0,
    questionTextByKey: { "assistant-follow-up": providerFollowUp },
    dataOrigin: "authorized_product_sample"
  });
  assert.equal(JSON.stringify(job.inputPayload).includes(message), false);

  const receipt = await db.assistantAction.findUniqueOrThrow({
    where: { userId_requestId: { userId, requestId } }
  });
  assert.deepEqual(receipt.result, first, "the first HTTP response and durable replay must agree");
  assert.equal(receipt.followUpAsked, true);

  const replayResponse = await assistantPOST(assistantRequest(token, requestId));
  const replay = await replayResponse.json();
  assert.equal(replayResponse.status, 200);
  assert.deepEqual(replay, first);
  assert.equal(providerCalls(), 1, "same-request replay must not call the provider again");

  assert.deepEqual(await processOneResearchJob(), {
    recovered: 0,
    claimed: 1,
    completed: 1,
    failed: 0,
    skipped: 0
  });
  const completed = await db.modelFitJob.findUniqueOrThrow({ where: { id: job.id } });
  assert.equal(completed.status, "DONE", completed.lastError ?? undefined);
  const outcome = completed.result as any;
  assert.equal(outcome.executions[0].result.output.decision, "no_action");
  assert.equal(outcome.executions[0].result.output.reasonCode, "POSTERIOR_UNSUPPORTED");
  assert.equal(outcome.adoptionAllowed, false);
  assert.equal(completed.engineSha256, binarySha256);

  const expectedDecision = {
    decision: "no_action",
    reasonCode: "POSTERIOR_UNSUPPORTED",
    inputRevision: outcome.inputRevision,
    adoptionAllowed: false
  };
  assert.deepEqual(await readEvidenceUtilityFollowUpDecision(db, {
    userId,
    requestId,
    requestedRevision: 1,
    inputRevision: outcome.inputRevision
  }), expectedDecision);
  assert.equal(await readEvidenceUtilityFollowUpDecision(db, {
    userId,
    requestId,
    requestedRevision: 2
  }), null, "a different requested revision is not a current result");
  assert.equal(await readEvidenceUtilityFollowUpDecision(db, {
    userId,
    requestId,
    inputRevision: `sha256:${"0".repeat(64)}`
  }), null, "a different input hash is not a current result");

  const ownerStatusResponse = await assistantGET(assistantStatusRequest(token, requestId));
  const ownerStatus = await ownerStatusResponse.json() as any;
  assert.equal(ownerStatusResponse.status, 200, JSON.stringify(ownerStatus));
  assert.deepEqual(ownerStatus.evidenceUtility, expectedDecision);
  assert.equal(ownerStatusResponse.headers.get("cache-control"), "private, no-store");

  const other = await owner(t);
  const otherStatusResponse = await assistantGET(assistantStatusRequest(other.token, requestId));
  const otherStatus = await otherStatusResponse.json() as any;
  assert.equal(otherStatusResponse.status, 200);
  assert.equal(otherStatus.evidenceUtility, null, "another owner cannot consume this request job");

  const afterWorkerReplay = await assistantPOST(assistantRequest(token, requestId));
  assert.equal(afterWorkerReplay.status, 200);
  assert.deepEqual(await afterWorkerReplay.json(), first);
  assert.equal(providerCalls(), 1);
});

test("current native no_action suppresses provider follow-up and survives replay without reopening", async (t) => {
  const { userId, token } = await owner(t);
  const providerCalls = mockProvider(t);
  const requestId = randomUUID();
  const receipt = await enqueueEvidenceUtilityResearch(db, {
    userId,
    requestId,
    input: buildAssistantEvidenceUtilityInput({
      followUp: providerFollowUp,
      cooldownActive: false
    })
  });
  assert.deepEqual(await processOneResearchJob(), {
    recovered: 0,
    claimed: 1,
    completed: 1,
    failed: 0,
    skipped: 0
  });
  const completed = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(completed.status, "DONE", completed.lastError ?? undefined);
  const nativeResult = completed.result as any;
  assert.equal(nativeResult.executions[0].result.output.decision, "no_action");
  assert.equal(nativeResult.executions[0].result.output.reasonCode, "POSTERIOR_UNSUPPORTED");
  assert.equal(nativeResult.followUpProposal, null);
  assert.equal(nativeResult.adoptionAllowed, false);

  const firstResponse = await assistantPOST(assistantRequest(token, requestId));
  const first = await firstResponse.json() as Record<string, unknown>;
  assert.equal(firstResponse.status, 200, JSON.stringify(first));
  assert.equal(first.followUp, null, "a current native no_action must veto the provider fallback");

  const action = await db.assistantAction.findUniqueOrThrow({
    where: { userId_requestId: { userId, requestId } }
  });
  assert.deepEqual(action.result, first);
  assert.equal(action.followUpAsked, false);
  assert.equal(
    await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } })
      .then((job) => job.requestedRevision),
    1,
    "reading a completed current decision must not enqueue a new revision"
  );

  const replayResponse = await assistantPOST(assistantRequest(token, requestId));
  assert.equal(replayResponse.status, 200);
  assert.deepEqual(await replayResponse.json(), first);
  assert.equal(providerCalls(), 1);
});
