import test, { beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import { POST as assistantPOST } from "../src/app/api/v1/assistant/route";
import { GET as fitGET } from "../src/app/api/v1/quant/habits/[id]/fit/route";
import { issueSession } from "../src/server/security";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import {
  cancelModelFitJobs,
  enqueueDualHabitResearch,
  enqueueEvidenceUtilityResearch,
  enqueueHabitAbilityResearch,
  enqueuePredictionFusionResearch,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readEvidenceUtilityFollowUpProposal } from "../src/server/research/evidence-utility-read";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const runtime = {
  native: new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const runResearch = createResearchRunner(runtime);
const now = new Date("2026-12-01T00:00:00.000Z");
const nowMs = now.getTime();
const startMs = Date.parse("2026-10-01T00:00:00.000Z");
const DAY = 86_400_000;

beforeEach(async () => {
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "research_worker_test_isolation"
    }
  });
});

async function ownerWithHabit(t: TestContext, label: string) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => {
    await db.user.deleteMany({ where: { id: user.id } });
  });
  const habit = await db.habit.create({
    data: { userId: user.id, title: label, action: "exercise real research queue" },
    select: { id: true }
  });
  return { userId: user.id, habitId: habit.id };
}

async function addStandaloneRatings(userId: string, habitId: string, count: number) {
  await db.habitReflection.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      habitId,
      initiationLevel: index % 5,
      executionLevel: 4 - (index % 5),
      observedAt: new Date(startMs + index * DAY),
      timePrecision: "exact",
      note: `private research note ${userId} ${index}`,
      reviewStatus: "user_confirmed",
      confidence: 1,
      createdAt: new Date(startMs + index * DAY + 60_000)
    }))
  });
}

async function processOne(nowOverride = now) {
  return processModelFitJobs(db, {
    now: nowOverride,
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    runResearch
  });
}

function assertNativeJob(job: any, code: string) {
  assert.equal(job.status, "DONE", job.lastError);
  assert.equal(job.lastError, null);
  assert.equal(job.modelVersion, `${code}@0.1.0`);
  assert.equal(job.engineVersion, "0.1.0");
  assert.equal(job.engineSha256, binarySha256);
  assert.equal(job.protocolVersion, 1);
  assert.equal(job.schemaVersion, 2);
  assert.ok(job.requestText && job.responseText && job.inputRevisionText);
  assert.equal(job.requestHash, createHash("sha256").update(job.requestText).digest("hex"));
  assert.equal(job.responseHash, createHash("sha256").update(job.responseText).digest("hex"));
  assert.equal(job.evidenceRevisionHash, createHash("sha256").update(job.inputRevisionText).digest("hex"));
  assert.equal(job.result.adoptionAllowed, false);
}

test("B02 real Worker persists a native batch, revision reopen and stale lease writes nothing", async (t) => {
  const owner = await ownerWithHabit(t, "B02 queue integration");
  const other = await ownerWithHabit(t, "B02 foreign owner");
  await addStandaloneRatings(owner.userId, owner.habitId, 18);
  await addStandaloneRatings(other.userId, other.habitId, 3);
  const receipt = await enqueueDualHabitResearch(db, { ...owner, source: "new_evidence" });
  assert.ok(receipt);
  const first = await processOne();
  assert.deepEqual(first, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  let job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assertNativeJob(job, "habit-dual-v1");
  assert.deepEqual(job.inputPayload, { schemaVersion: 1 });
  assert.equal(job.result.kind, "native_research_batch");
  assert.equal(job.result.modelCode, "habit-dual-v1");
  assert.equal(job.result.mode, "dual");
  assert.ok(job.result.executions.length >= 2);
  assert.ok(job.result.executions.every((entry: any) =>
    entry.result.adoptionAllowed === false && entry.result.engineLanguage === "rust"
  ));
  assert.equal(job.inputRevisionText.includes("private research note"), false);
  assert.equal(job.inputRevisionText.includes(other.userId), false);
  const firstRevision = job.evidenceRevisionHash;
  assert.equal(await db.personalModelParameter.count({ where: { userId: owner.userId } }), 0);
  assert.equal(await db.modelFitJob.count({ where: { userId: other.userId } }), 0);

  await db.habitReflection.updateMany({
    where: { habitId: owner.habitId },
    data: { revision: { increment: 1 } }
  });
  const reopened = await enqueueDualHabitResearch(db, { ...owner, source: "correction" });
  assert.equal(reopened?.jobId, receipt.jobId);
  assert.equal(reopened?.merged, true);
  job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "PENDING");
  assert.equal(job.result, null);
  assert.equal(job.requestedRevision, 2);
  assert.equal((await processOne()).completed, 1);
  job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assertNativeJob(job, "habit-dual-v1");
  assert.notEqual(job.evidenceRevisionHash, firstRevision);

  await enqueueDualHabitResearch(db, { ...owner, source: "correction" });
  const stale = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runResearch: async (jobDb, input, fence) => {
      const replaced = await jobDb.modelFitJob.updateMany({
        where: { id: input.jobId, leaseToken: fence.leaseToken, attempts: fence.attempt },
        data: { leaseToken: "newer-owner-lease" }
      });
      assert.equal(replaced.count, 1);
      return runResearch(jobDb, input, fence);
    }
  });
  assert.equal(stale.completed, 0);
  assert.equal(stale.failed, 0);
  job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "CLAIMED");
  assert.equal(job.leaseToken, "newer-owner-lease");
  assert.equal(job.result, null);
  assert.equal(job.requestText, null);
  assert.equal(job.responseText, null);
  assert.equal(job.engineSha256, null);
});

async function addOneFrozenFusionTarget(userId: string, habitId: string) {
  const targetFromMs = Date.parse("2026-11-01T00:00:00.000Z");
  const targetThroughMs = targetFromMs + DAY - 1;
  const predictedAtMs = targetFromMs - 1000;
  const resolvedAtMs = targetFromMs + DAY;
  await db.predictionRecord.createMany({
    data: (["incumbent", "challenger"] as const).map((modelCode) => ({
      id: randomUUID(),
      userId,
      subjectType: "habit",
      subjectId: habitId,
      targetDefinition: "habit_initiation_next_day_ordinal",
      modelCode,
      parameterVersion: `${modelCode}-parameters`,
      modelVersion: `${modelCode}-v1`,
      engineVersion: "fixture-rust-v1",
      predictionRole: modelCode === "incumbent" ? "INCUMBENT" : "CANDIDATE",
      issuanceKey: createHash("sha256").update(`${habitId}:${modelCode}`).digest("hex"),
      inputHash: createHash("sha256").update("frozen-input").digest("hex"),
      configHash: "b".repeat(64),
      inputRevisionText: "frozen-input",
      inputRevision: 1,
      predictedAt: new Date(predictedAtMs),
      targetFrom: new Date(targetFromMs),
      targetThrough: new Date(targetThroughMs),
      distribution: [0.2, 0.2, 0.2, 0.2, 0.2],
      status: "SCORED",
      resolvedAt: new Date(resolvedAtMs),
      realizedLevel: 2,
      ordinalLogLoss: 0.5,
      outcomeEvidenceId: "fusion-evidence",
      outcomeEvidenceRevision: 1,
      createdAt: new Date(predictedAtMs)
    }))
  });
}

test("B04 real Worker persists honest INSUFFICIENT and owner cancellation prevents execution", async (t) => {
  const owner = await ownerWithHabit(t, "B04 queue integration");
  await addOneFrozenFusionTarget(owner.userId, owner.habitId);
  const receipt = await enqueuePredictionFusionResearch(db, { ...owner, source: "new_evidence" });
  assert.ok(receipt);
  await cancelModelFitJobs(db, { userId: owner.userId, habitId: owner.habitId });
  let runs = 0;
  const cancelled = await processModelFitJobs(db, {
    now,
    batchSize: 1,
    runResearch: async (...args) => {
      runs++;
      return runResearch(...args);
    }
  });
  assert.equal(cancelled.skipped, 1);
  assert.equal(runs, 0);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } })).status, "CANCELLED");

  const reopened = await enqueuePredictionFusionResearch(db, { ...owner, source: "correction" });
  assert.equal(reopened?.jobId, receipt.jobId);
  assert.equal((await processOne()).completed, 1);
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assertNativeJob(job, "stacking-time-v1");
  assert.deepEqual(job.inputPayload, { schemaVersion: 1 });
  assert.equal(job.result.kind, "native_research_batch");
  assert.equal(job.result.mode, "fusion");
  assert.equal(job.result.executions.length, 1);
  assert.equal(job.result.executions[0].result.status, "INSUFFICIENT");
  assert.equal(job.result.executions[0].result.adoptionAllowed, false);
});

test("B08 real Worker reconstructs every DTO field and persists the current request proposal", async (t) => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => { await db.user.deleteMany({ where: { id: user.id } }); });
  const requestId = randomUUID();
  const questionTextByKey = { diagnostic: "开始前你通常是什么感觉？" };
  const input = {
    states: [{ stateKey: "s0", posterior: 0.5 }, { stateKey: "s1", posterior: 0.5 }],
    questions: [{
      questionKey: "diagnostic",
      answerKeys: ["yes", "no"],
      answerProbabilities: [
        { stateKey: "s0", probabilities: [0.95, 0.05] },
        { stateKey: "s1", probabilities: [0.05, 0.95] }
      ],
      burden: 0.1,
      privacyCost: 0.1,
      consent: true,
      cooldownActive: false
    }],
    utility: { informationWeight: 1, burdenWeight: 0.2, privacyWeight: 0.2 },
    posteriorSupported: true,
    minimumNetUtility: 0,
    questionTextByKey,
    dataOrigin: "synthetic" as const
  };
  const receipt = await enqueueEvidenceUtilityResearch(db, { userId: user.id, requestId, input });
  assert.deepEqual(await db.modelFitJob.findUniqueOrThrow({
    where: { id: receipt.jobId }, select: { inputPayload: true }
  }).then((row) => row.inputPayload), { schemaVersion: 1, ...input });
  const processed = await processOne();
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(processed.completed, 1, `${job.status}:${job.lastError}`);
  assertNativeJob(job, "evidence-utility-v1");
  assert.equal(job.result.kind, "native_research_batch");
  assert.equal(job.result.mode, "utility");
  assert.equal(job.result.executions[0].result.stage, "decide");
  assert.equal(job.result.executions[0].result.output.decision, "ask");
  assert.deepEqual(job.result.followUpProposal, {
    modelCode: "evidence-utility-v1",
    questionKey: "diagnostic",
    followUp: questionTextByKey.diagnostic,
    inputRevision: job.result.inputRevision,
    adoptionAllowed: false
  });
  assert.equal(JSON.stringify(job.inputPayload).includes("raw user message"), false);
  assert.deepEqual(await readEvidenceUtilityFollowUpProposal(db, {
    userId: user.id,
    requestId,
    requestedRevision: 1,
    inputRevision: job.result.inputRevision
  }), job.result.followUpProposal);
  assert.equal(await readEvidenceUtilityFollowUpProposal(db, {
    userId: user.id, requestId, requestedRevision: 2
  }), null, "a stale requestedRevision must not read");
  const other = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => { await db.user.deleteMany({ where: { id: other.id } }); });
  assert.equal(await readEvidenceUtilityFollowUpProposal(db, {
    userId: other.id, requestId
  }), null, "another owner must not read the proposal");
  assert.equal(await readEvidenceUtilityFollowUpProposal(db, {
    userId: user.id, requestId: randomUUID()
  }), null, "another request must not consume the current AI proposal");

  const oldFetch = globalThis.fetch;
  const oldProvider = process.env.AI_ASSISTANT_PROVIDER;
  const oldKey = process.env.AI_ASSISTANT_API_KEY;
  const oldModel = process.env.AI_ASSISTANT_MODEL;
  try {
    process.env.AI_ASSISTANT_PROVIDER = "openai";
    process.env.AI_ASSISTANT_API_KEY = "isolated-test-only";
    process.env.AI_ASSISTANT_MODEL = "isolated-json-model";
    let providerCalls = 0;
    globalThis.fetch = async (_input, _init) => {
      providerCalls++;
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
        followUp: "这是 provider 的另一条追问吗？"
      }) } }] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const token = (await issueSession(user.id, "WECHAT")).token;
    const date = new Date();
    const localDate = [
      date.getFullYear(),
      String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0")
    ].join("-");
    const response = await assistantPOST(new NextRequest("http://localhost:3000/api/v1/assistant", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        message: "帮我添加一个每天早晨阅读10页的习惯",
        requestId,
        localDate,
        consentToAI: true
      })
    }));
    const body = await response.json() as any;
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(providerCalls, 1);
    assert.equal(body.followUp, questionTextByKey.diagnostic);
    assert.notEqual(body.followUp, "这是 provider 的另一条追问吗？");
    assert.equal(await db.assistantAction.count({
      where: { userId: user.id, requestId, followUpAsked: true }
    }), 1);
  } finally {
    globalThis.fetch = oldFetch;
    for (const [key, value] of [
      ["AI_ASSISTANT_PROVIDER", oldProvider],
      ["AI_ASSISTANT_API_KEY", oldKey],
      ["AI_ASSISTANT_MODEL", oldModel]
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

async function addLaggedSeries(userId: string, habitId: string, count: number) {
  await db.workEvidence.createMany({
    data: Array.from({ length: count }, (_, index) => {
      const occurred = new Date(startMs + index * DAY);
      return {
        userId,
        domain: "thinking",
        abilityCode: "thinking",
        stage: 2,
        actionQuote: `private lagged action ${randomUUID()}`,
        outcomeQuote: `private lagged outcome ${randomUUID()}`,
        digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        reportDay: occurred.toISOString().slice(0, 10),
        modelId: "b10-queue-test",
        rubric: "work-evidence-v2",
        taskId: `lagged-target-${userId}-${index}`,
        observedOn: occurred,
        behaviorLevel: index % 5,
        assistanceLevel: "independent",
        independentContribution: true,
        taskDifficulty: "moderate",
        reviewStatus: "system_verified",
        timePrecision: "day",
        createdAt: new Date(occurred.getTime() + 60_000)
      };
    })
  });
  await db.habitEvent.createMany({
    data: Array.from({ length: count }, (_, index) => {
      const occurredMs = startMs + index * DAY - 2 * DAY;
      return {
        habitId,
        opportunityKey: `lagged-${randomUUID()}`,
        eligible: true,
        completed: index % 2 === 0,
        occurredAt: new Date(occurredMs),
        source: "b10_queue_test",
        createdAt: new Date(occurredMs + 60_000)
      };
    })
  });
}

test("B10 real Worker uses inputPayload ability identity and keeps owner/habit/ability jobs independent", async (t) => {
  const owner = await ownerWithHabit(t, "B10 queue integration");
  const other = await ownerWithHabit(t, "B10 foreign owner");
  await addLaggedSeries(owner.userId, owner.habitId, 34);
  const thinking = await enqueueHabitAbilityResearch(db, {
    ...owner, abilityCode: "thinking", source: "new_evidence"
  });
  const prediction = await enqueueHabitAbilityResearch(db, {
    ...owner, abilityCode: "prediction", source: "new_evidence"
  });
  assert.ok(thinking && prediction);
  assert.notEqual(thinking.jobId, prediction.jobId);
  assert.equal((await processOne()).completed, 1);
  assert.equal((await processOne()).completed, 1);
  const first = await db.modelFitJob.findUniqueOrThrow({ where: { id: thinking.jobId } });
  assertNativeJob(first, "habit-ability-lag-v1");
  assert.deepEqual(first.inputPayload, {
    schemaVersion: 1, abilityCode: "thinking", habitIndicator: "practice_volume"
  });
  assert.equal(first.result.kind, "habit_ability_research_result");
  assert.equal(first.result.abilityCode, "thinking");
  assert.equal(first.result.habitId, owner.habitId);
  assert.equal(first.result.participantKey, owner.userId);
  assert.equal(first.result.select.status, "OK");
  assert.equal(first.result.score.status, "OK");
  assert.equal(first.result.score.output.pairedParticipants, 1);
  assert.equal(first.result.score.output.improvementInterval95, null);
  assert.equal(first.result.score.output.interpretation, "insufficient_evidence");
  assert.equal(first.result.score.adoptionAllowed, false);
  assert.equal(first.result.score.reasonCodes.includes("INSUFFICIENT_PARTICIPANTS"), false);
  assert.equal(first.result.calibration.status, "uncalibrated");
  assert.equal(first.requestText.includes("private lagged action"), false);
  const second = await db.modelFitJob.findUniqueOrThrow({ where: { id: prediction.jobId } });
  assertNativeJob(second, "habit-ability-lag-v1");
  assert.equal(second.result.abilityCode, "prediction");
  assert.equal(second.result.select.status, "INSUFFICIENT");
  assert.equal(await db.modelFitJob.count({ where: { userId: other.userId } }), 0);
});
