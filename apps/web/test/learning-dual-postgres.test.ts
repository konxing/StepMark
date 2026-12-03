import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { getDb } from "../src/server/db";
import { processModelFitJobs } from "../src/server/model-fit-queue";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readLearningDualProjection } from "../src/server/research/learning-dual-result";
import { issueSession } from "../src/server/security";

const isolated = new URL(process.env.DATABASE_URL ?? "");
assert.equal(isolated.hostname, "127.0.0.1");
assert.equal(isolated.pathname, "/postgres");
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
assert.ok(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT);
assert.ok(process.env.RESEARCH_NATIVE_BINARY);
assert.match(process.env.RESEARCH_NATIVE_SHA256 ?? "", /^[a-f0-9]{64}$/u);
process.env.WORKER_ENABLED = "true";

const db = getDb();
const DAY = 86_400_000;
const shift = Math.floor(Date.now() / DAY) * DAY - 200 * DAY;
const webRoot = resolve(import.meta.dirname, "..");
const runtime = {
  native: readPinnedResearchAdapter(),
  control: { timeoutMs: 60_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const runResearch = createResearchRunner(runtime);
after(() => db.$disconnect());

function fixture(name: "learning-select" | "learning-single-scale") {
  return JSON.parse(readFileSync(resolve(
    webRoot, `../../packages/core/src/ai-native-research/fixtures/${name}.json`
  ), "utf8")).payload.input;
}

async function owner(t: TestContext) {
  const { id } = await db.user.create({ data: {}, select: { id: true } });
  t.after(() => db.user.deleteMany({ where: { id } }));
  const { token } = await issueSession(id, "WECHAT");
  return { id, token };
}

async function createTask(t: TestContext, taskVersion: string, label: string) {
  const suffix = randomUUID().slice(0, 8);
  const constructCode = `b07-synthetic-${suffix}`;
  await db.construct.create({
    data: { code: constructCode, version: "1", title: label, metadata: {} }
  });
  const task = await db.task.create({
    data: {
      constructCode,
      version: "1",
      rubricVersion: taskVersion,
      skillCode: "recall",
      content: { synthetic: true, source: "learning-fixture", scale: "binary" },
      calibration: null,
      publishedAt: new Date(shift)
    },
    select: { id: true }
  });
  t.after(async () => {
    await db.task.deleteMany({ where: { id: task.id } });
    await db.construct.deleteMany({ where: { code: constructCode } });
  });
  return task;
}

async function seedStudy(
  t: TestContext,
  ownerId: string,
  name: "learning-select" | "learning-single-scale" = "learning-select",
  independentTests = true
) {
  const input = fixture(name);
  const taskVersion = input.taskVersion as string;
  const seriesKey = `learning.synthetic.${randomUUID().slice(0, 8)}`;
  const task = await createTask(t, taskVersion, "B07 synthetic trained binary recall task");
  await db.workEvidence.createMany({
    data: input.events.map((event: any) => {
      const atMs = shift + event.atMs;
      const availableAtMs = shift + event.availableAtMs;
      const testEvent = event.kind === "test";
      return {
        id: randomUUID(),
        userId: ownerId,
        domain: "learning",
        abilityCode: null,
        stage: testEvent ? 2 : 1,
        actionQuote: "private-synthetic-learning-practice",
        outcomeQuote: testEvent ? "synthetic independent binary recall result" : null,
        digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
        reportDay: new Date(atMs).toISOString().slice(0, 10),
        modelId: "learning-dual-event-v1",
        rubric: taskVersion,
        taskId: task.id,
        observedOn: new Date(atMs),
        subdimension: "recall",
        behaviorLevel: testEvent ? event.result : null,
        assistanceLevel: testEvent && !independentTests ? "guided" : "independent",
        independentContribution: testEvent ? independentTests : true,
        taskDifficulty: "moderate",
        reviewStatus: testEvent ? "system_verified" : "user_confirmed",
        confidence: 1,
        timePrecision: "exact",
        revision: 0,
        createdAt: new Date(availableAtMs),
        context: {
          format: "learning-dual-event-v1",
          dataOrigin: "synthetic",
          seriesKey,
          taskId: task.id,
          taskVersion,
          kind: event.kind,
          atMs,
          source: event.source,
          consent: true,
          transfer: false,
          ...(!testEvent ? {
            dose: {
              value: event.dose,
              unit: "explicit_fraction_0_1",
              normalization: "none"
            }
          } : {})
        }
      };
    })
  });
  const targetFromMs = (Math.floor(Date.now() / DAY) + 1) * DAY;
  const targetThroughMs = targetFromMs + DAY - 1;
  return {
    seriesKey,
    taskId: task.id,
    taskVersion,
    targetFromMs,
    targetThroughMs,
    request: {
      stage: "forecast",
      consentToResearch: true,
      taskId: task.id,
      taskVersion,
      target: { targetFromMs, targetThroughMs }
    }
  };
}

async function request(token: string, seriesKey: string, body?: unknown) {
  const route = await import("../src/app/api/v1/quant/learning/[seriesKey]/route");
  const req = new NextRequest(
    `http://localhost:3000/api/v1/quant/learning/${encodeURIComponent(seriesKey)}`,
    {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) })
    }
  );
  const ctx = { params: Promise.resolve({ seriesKey }) };
  return body === undefined ? route.GET(req, ctx) : route.POST(req, ctx);
}

async function post(token: string, seriesKey: string, body: unknown, expected: number) {
  const response = await request(token, seriesKey, body);
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function projection(token: string, seriesKey: string) {
  const response = await request(token, seriesKey);
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const privateField of [
    "private-synthetic", "inputPayload", "requestText", "responseText", "actionQuote", "dose"
  ]) assert.equal(text.includes(privateField), false);
  return JSON.parse(text).research;
}

function workerCli() {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"], {
    cwd: webRoot,
    encoding: "utf8",
    windowsHide: true,
    timeout: 90_000,
    env: { ...process.env, BATCH_SIZE: "1", JOB_CONCURRENCY: "1", COMPUTE_THREADS: "1" }
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

async function createLaterLabel(
  ownerId: string,
  study: { seriesKey: string; taskId: string; taskVersion: string; targetFromMs: number; targetThroughMs: number }
) {
  return db.workEvidence.create({
    data: {
      userId: ownerId,
      domain: "learning",
      abilityCode: null,
      stage: 2,
      actionQuote: "private-synthetic-later-recall-test",
      outcomeQuote: "synthetic independent later binary result",
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: new Date(study.targetFromMs).toISOString().slice(0, 10),
      modelId: "learning-dual-event-v1",
      rubric: study.taskVersion,
      taskId: study.taskId,
      observedOn: new Date(study.targetFromMs),
      subdimension: "recall",
      behaviorLevel: 1,
      assistanceLevel: "independent",
      independentContribution: true,
      taskDifficulty: "moderate",
      reviewStatus: "system_verified",
      confidence: 1,
      timePrecision: "exact",
      createdAt: new Date(study.targetThroughMs + 1),
      context: {
        format: "learning-dual-event-v1",
        dataOrigin: "synthetic",
        seriesKey: study.seriesKey,
        taskId: study.taskId,
        taskVersion: study.taskVersion,
        kind: "test",
        atMs: study.targetFromMs,
        source: "task_verified",
        consent: true,
        transfer: false
      }
    },
    select: { id: true }
  });
}

test("B07 runs real dual select, frozen predict and later independent binary score", { timeout: 120_000 }, async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const study = await seedStudy(t, user.id);
  const admitted = await post(user.token, study.seriesKey, study.request, 202);
  assert.equal(admitted.status, "PENDING");
  assert.equal(admitted.jobType, "learning_dual");
  assert.equal(admitted.subjectType, "learning");
  assert.equal(admitted.subjectId, study.seriesKey);
  assert.equal(admitted.targetRef, `${study.taskId}@${study.taskVersion}`);
  assert.equal(admitted.adoptionAllowed, false);
  assert.equal(await projection(other.token, study.seriesKey), null);

  const summary = workerCli();
  const forecastJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.jobId } });
  assert.equal(summary.completed, 1, JSON.stringify({ summary, error: forecastJob.lastError }));
  assert.equal(forecastJob.status, "DONE");
  assert.equal(forecastJob.modelCode, "learning-dual-v1");
  assert.equal(forecastJob.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
  const batch = forecastJob.result as any;
  assert.equal(batch.adoptionAllowed, false);
  assert.deepEqual(batch.executions.map((entry: any) => entry.result.stage), ["select", "predict"]);
  const [selected, predicted] = batch.executions;
  assert.equal(selected.result.status, "OK");
  assert.equal(selected.result.output.chosenModel, "dual");
  assert.equal(selected.result.output.dualIdentifiable, true);
  assert.equal(predicted.result.status, "OK");
  assert.equal(predicted.result.output.details.stateModel, "dual");
  assert.equal(predicted.result.output.details.transfer, "trained_task_only");
  assert.equal(predicted.result.output.prediction.targetKey, forecastJob.id);
  assert.equal(predicted.result.output.prediction.scale, "binary");
  assert.equal(predicted.result.output.configHash, selected.result.output.configHash);
  const selectRequest = JSON.parse(selected.trace.requestText).payload;
  const predictRequest = JSON.parse(predicted.trace.requestText).payload;
  assert.equal(selectRequest.dataOrigin, "synthetic");
  assert.ok(selectRequest.input.events.every((event: any) =>
    event.taskId === study.taskId && event.taskVersion === study.taskVersion && event.consent === true
  ));
  assert.ok(selectRequest.input.events.filter((event: any) => event.kind === "practice")
    .every((event: any) => typeof event.dose === "number" && event.source === "self_report"));
  assert.ok(selectRequest.input.events.filter((event: any) => event.kind === "test")
    .every((event: any) => (event.result === 0 || event.result === 1) && event.source === "task_verified"));
  assert.deepEqual(predictRequest.input.locked, selected.result.output.locked);

  const before = await projection(user.token, study.seriesKey);
  assert.equal(before.status, "OK");
  assert.equal(before.selection.chosenModel, "dual");
  assert.equal(before.selection.dualIdentifiable, true);
  assert.equal(before.selection.configHash, selected.result.output.configHash);
  assert.equal(before.selection.comparison.holdout.tests, 4);
  assert.equal(before.forecast.configHash, selected.result.output.configHash);
  assert.equal(before.forecast.details.stateModel, "dual");
  assert.equal(before.transfer, "unknown");
  assert.equal(before.score, null);

  const score = { stage: "score", consentToResearch: true, forecastJobId: forecastJob.id };
  assert.equal((await post(user.token, study.seriesKey, score, 409)).error.code, "LEARNING_LABEL_WINDOW_OPEN");
  t.mock.timers.enable({ apis: ["Date"], now: study.targetThroughMs + 60_000 });
  const laterToken = (await issueSession(user.id, "WECHAT")).token;
  const laterOtherToken = (await issueSession(other.id, "WECHAT")).token;
  assert.equal((await post(laterToken, study.seriesKey, score, 409)).error.code, "LEARNING_LABEL_UNAVAILABLE");
  assert.equal((await post(laterOtherToken, study.seriesKey, score, 404)).error.code, "NOT_FOUND");
  const label = await createLaterLabel(user.id, study);
  const scheduled = await post(laterToken, study.seriesKey, score, 202);
  assert.notEqual(scheduled.jobId, forecastJob.id);
  const scored = await processModelFitJobs(db, {
    batchSize: 1,
    runResearch,
    computeThreads: 1,
    fitTimeoutMs: 60_000
  });
  const scoreJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: scheduled.jobId } });
  assert.equal(scored.completed, 1, JSON.stringify({ scored, error: scoreJob.lastError }));
  assert.equal(scoreJob.status, "DONE");
  assert.equal(scoreJob.engineSha256, forecastJob.engineSha256);
  assert.equal(scoreJob.engineVersion, forecastJob.engineVersion);
  const scoreRequest = JSON.parse(scoreJob.requestText!).payload.input;
  assert.deepEqual(scoreRequest.predictions, [predicted.result.output.prediction]);
  assert.deepEqual(scoreRequest.labels, [{
    targetKey: forecastJob.id,
    actual: 1,
    labelAvailableAtMs: study.targetThroughMs + 1
  }]);
  assert.equal(scoreRequest.taskId, study.taskId);
  assert.equal(scoreRequest.taskVersion, study.taskVersion);
  assert.equal((scoreJob.inputPayload as any).labelId, label.id);
  const after = await projection(laterToken, study.seriesKey);
  assert.equal(after.score.status, "OK");
  assert.equal(after.score.metrics.targetsScored, 1);
  assert.equal(after.adoptionAllowed, false);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: forecastJob.id } })).responseHash,
    forecastJob.responseHash);
  assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.abilityEstimate.count({ where: { userId: user.id } }), 0);

  await db.user.update({
    where: { id: user.id },
    data: { personalModelAiConsentRevokedAt: new Date((forecastJob.inputPayload as any).authorizedAtMs + 1) }
  });
  const revoked = await projection(laterToken, study.seriesKey);
  assert.equal(revoked.status, "UNAVAILABLE");
  assert.equal(revoked.selection, null);
  assert.equal(revoked.forecast, null);
  assert.equal(revoked.score, null);
  assert.deepEqual(revoked.reasonCodes, ["LEARNING_AUTHORIZATION_REVOKED"]);
  await db.user.update({ where: { id: user.id }, data: { personalModelAiConsentRevokedAt: null } });
  const practice = await db.workEvidence.findFirstOrThrow({
    where: { userId: user.id, taskId: study.taskId, behaviorLevel: null }, select: { id: true }
  });
  await db.workEvidence.update({ where: { id: practice.id }, data: { revision: { increment: 1 } } });
  const stale = await projection(laterToken, study.seriesKey);
  assert.equal(stale.status, "STALE");
  assert.equal(stale.selection, null);
  assert.equal(stale.forecast, null);
  assert.equal(stale.score, null);
  assert.ok(stale.reasonCodes.includes("LEARNING_EVIDENCE_STALE"));
});

test("B07 preserves an unidentifiable single model and keeps transfer unknown", { timeout: 120_000 }, async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user.id, "learning-single-scale");
  const admitted = await post(user.token, study.seriesKey, study.request, 202);
  const summary = workerCli();
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.jobId } });
  assert.equal(summary.completed, 1, JSON.stringify({ summary, error: job.lastError }));
  const [selected, predicted] = (job.result as any).executions;
  assert.equal(selected.result.status, "INSUFFICIENT");
  assert.deepEqual(selected.result.reasonCodes, ["DUAL_SCALE_NOT_IDENTIFIABLE"]);
  assert.equal(selected.result.output.chosenModel, "single");
  assert.equal(selected.result.output.dualIdentifiable, false);
  assert.equal(selected.result.output.locked.stateModel, "single");
  assert.equal(selected.result.output.locked.covariance, null);
  assert.equal(predicted.result.status, "OK");
  assert.equal(predicted.result.output.details.stateModel, "single");
  assert.equal(predicted.result.output.details.probabilityInterval95, null);
  const projected = await projection(user.token, study.seriesKey);
  assert.equal(projected.status, "INSUFFICIENT");
  assert.deepEqual(projected.reasonCodes, ["DUAL_SCALE_NOT_IDENTIFIABLE"]);
  assert.equal(projected.selection.chosenModel, "single");
  assert.equal(projected.selection.dualIdentifiable, false);
  assert.equal(projected.selection.baselineHalfLifeDays, 120);
  assert.equal(projected.forecast.details.stateModel, "single");
  assert.equal(projected.forecast.details.probabilityInterval95, null);
  assert.equal(projected.transfer, "unknown");

  const transferTask = await createTask(t, study.taskVersion, "B07 synthetic untrained transfer task");
  const transferRequest = {
    ...study.request,
    target: {
      targetFromMs: study.targetFromMs,
      targetThroughMs: study.targetThroughMs,
      transfer: true,
      taskId: transferTask.id,
      taskVersion: study.taskVersion
    }
  };
  const transferAdmission = await post(user.token, study.seriesKey, transferRequest, 202);
  assert.equal(transferAdmission.targetRef, `${transferTask.id}@${study.taskVersion}`);
  const transferSummary = workerCli();
  const transferJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: transferAdmission.jobId } });
  assert.equal(transferSummary.completed, 1, JSON.stringify({ transferSummary, error: transferJob.lastError }));
  const transferPredict = (transferJob.result as any).executions[1];
  assert.equal(transferPredict.result.status, "INSUFFICIENT");
  assert.deepEqual(transferPredict.result.reasonCodes, ["NO_INDEPENDENT_TRANSFER_EVIDENCE"]);
  assert.equal(transferPredict.result.output.prediction, null);
  assert.equal(transferPredict.result.output.details.transfer, "unknown");
  const transferProjection = await projection(user.token, study.seriesKey);
  assert.equal(transferProjection.status, "INSUFFICIENT");
  assert.equal(transferProjection.selection.chosenModel, "single");
  assert.equal(transferProjection.selection.dualIdentifiable, false);
  assert.equal(transferProjection.forecast, null);
  assert.equal(transferProjection.transfer, "unknown");
  assert.ok(transferProjection.reasonCodes.includes("NO_INDEPENDENT_TRANSFER_EVIDENCE"));
  const frozenOriginal = await readLearningDualProjection(db, user.id, study.seriesKey, job.id);
  assert.equal(frozenOriginal?.jobId, job.id);
  assert.equal(frozenOriginal?.forecast.details.stateModel, "single");
  assert.equal(frozenOriginal?.forecast.details.transfer, "trained_task_only");
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
});

test("B07 never turns assisted observations into independent tests", { timeout: 60_000 }, async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user.id, "learning-single-scale", false);
  const admitted = await post(user.token, study.seriesKey, study.request, 202);
  const summary = workerCli();
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.jobId } });
  assert.equal(summary.completed, 1, JSON.stringify({ summary, error: job.lastError }));
  const executions = (job.result as any).executions;
  assert.equal(executions.length, 1);
  assert.equal(executions[0].result.status, "INSUFFICIENT");
  assert.deepEqual(executions[0].result.reasonCodes, ["INSUFFICIENT_INDEPENDENT_TESTS"]);
  assert.equal(executions[0].result.output.target.tests, 0);
  const projected = await projection(user.token, study.seriesKey);
  assert.equal(projected.status, "INSUFFICIENT");
  assert.equal(projected.selection, null);
  assert.equal(projected.forecast, null);
  assert.equal(projected.transfer, "unknown");
});

test("B07 rejects unknown DTO fields, implicit dose and queue overflow without enqueueing", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user.id, "learning-single-scale");
  const unknown = await post(user.token, study.seriesKey, { ...study.request, unexpected: true }, 400);
  assert.equal(unknown.error.code, "INVALID_INPUT");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);

  const practice = await db.workEvidence.findFirstOrThrow({
    where: { userId: user.id, taskId: study.taskId, behaviorLevel: null },
    select: { id: true, context: true }
  });
  const original = practice.context as any;
  const { dose: _dose, ...withoutDose } = original;
  await db.workEvidence.update({ where: { id: practice.id }, data: { context: withoutDose } });
  const missingDose = await post(user.token, study.seriesKey, study.request, 409);
  assert.equal(missingDose.error.code, "LEARNING_PRACTICE_DOSE_UNAVAILABLE");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
  await db.workEvidence.update({ where: { id: practice.id }, data: { context: original } });

  const previousDepth = process.env.MAX_QUEUE_DEPTH;
  process.env.MAX_QUEUE_DEPTH = "1";
  t.after(() => {
    if (previousDepth === undefined) delete process.env.MAX_QUEUE_DEPTH;
    else process.env.MAX_QUEUE_DEPTH = previousDepth;
  });
  await db.modelFitJob.create({
    data: {
      userId: user.id,
      subjectType: "learning",
      subjectId: "learning.queue-blocker",
      modelCode: "learning-dual-v1",
      requestSource: "learning_dual_request",
      jobType: "learning_dual",
      dedupeKey: `b07-test-blocker-${randomUUID()}`,
      inputPayload: null
    }
  });
  const full = await post(user.token, study.seriesKey, study.request, 429);
  assert.equal(full.error.code, "MODEL_FIT_QUEUE_FULL");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 1);
});

test("B07 enforces one global queue high-water mark across concurrent owners", async (t) => {
  const users = [await owner(t), await owner(t)];
  const studies = [
    await seedStudy(t, users[0]!.id, "learning-single-scale"),
    await seedStudy(t, users[1]!.id, "learning-single-scale")
  ];
  const previousDepth = process.env.MAX_QUEUE_DEPTH;
  process.env.MAX_QUEUE_DEPTH = "1";
  t.after(() => {
    if (previousDepth === undefined) delete process.env.MAX_QUEUE_DEPTH;
    else process.env.MAX_QUEUE_DEPTH = previousDepth;
  });
  const responses = await Promise.all(users.map((user, index) =>
    request(user.token, studies[index]!.seriesKey, studies[index]!.request)
  ));
  assert.deepEqual(responses.map((response) => response.status).sort(), [202, 429]);
  assert.equal(await db.modelFitJob.count({
    where: { userId: { in: users.map((user) => user.id) }, status: { in: ["PENDING", "CLAIMED"] } }
  }), 1);
});
