import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import {
  GET as readContext,
  POST as submitContext
} from "../src/app/api/v1/quant/abilities/[code]/context/route";
import { getDb } from "../src/server/db";
import { processModelFitJobs } from "../src/server/model-fit-queue";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readAbilityContextProjection } from "../src/server/research/ability-context-result";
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
const fixture = JSON.parse(readFileSync(resolve(
  webRoot, "../../packages/core/src/ai-native-research/fixtures/context-select.json"
), "utf8")).payload.input;
const runtime = {
  native: readPinnedResearchAdapter(),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const runResearch = createResearchRunner(runtime);
after(() => db.$disconnect());

async function owner(t: TestContext) {
  const { id } = await db.user.create({ data: {}, select: { id: true } });
  t.after(() => db.user.deleteMany({ where: { id } }));
  const { token } = await issueSession(id, "WECHAT");
  return { id, token };
}

async function seedStudy(t: TestContext, ownerId: string, withCalibration = true) {
  const suffix = randomUUID().slice(0, 8);
  const constructCode = `b05-synthetic-${suffix}`;
  const taskVersion = fixture.taskVersion as string;
  const calibrationVersion = `b05-synthetic-cal-${suffix}`;
  await db.construct.create({
    data: { code: constructCode, version: "1", title: "B05 synthetic independent task", metadata: {} }
  });
  const task = await db.task.create({
    data: {
      constructCode, version: "1", rubricVersion: taskVersion, skillCode: "logic",
      content: { synthetic: true, source: "context-select" },
      calibration: {
        calibrationVersion, rubricVersion: taskVersion,
        effectiveFrom: new Date(shift).toISOString()
      },
      publishedAt: new Date(shift)
    },
    select: { id: true }
  });
  t.after(async () => {
    await db.task.deleteMany({ where: { id: task.id } });
    await db.construct.deleteMany({ where: { code: constructCode } });
  });

  const baseline = {
    ...fixture.baseline,
    calibrationVersion,
    effectiveFromMs: shift
  };
  if (withCalibration) {
    const model = await db.modelVersion.upsert({
      where: { code_version: { code: "ability-context-v1", version: "0.1.0" } },
      create: {
        code: "ability-context-v1", version: "0.1.0", kind: "ability", status: "RESEARCH",
        config: { engine: "rust", adoptionAllowed: false }
      },
      update: {}
    });
    await db.quantStateSnapshot.create({
      data: {
        userId: ownerId, subjectType: "ability", subjectId: "thinking", modelVersionId: model.id,
        calculatedAt: new Date(shift), evidenceThrough: new Date(shift),
        state: {
          format: "ability-context-calibration-v1", dataOrigin: "synthetic", sourceRef: "context-select",
          taskId: task.id, taskVersion, abilityCode: "thinking", approvalStatus: "approved", baseline
        }
      }
    });
  }

  await db.workEvidence.createMany({
    data: fixture.ratings.slice(0, 60).map((row: any) => ({
      id: row.evidenceId = randomUUID(),
      userId: ownerId,
      domain: "thinking",
      abilityCode: "thinking",
      stage: 2,
      actionQuote: "private-synthetic-independent-task",
      outcomeQuote: "synthetic verified ordinal result",
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: new Date(shift + row.occurredAtMs).toISOString().slice(0, 10),
      modelId: "b05-synthetic-context-select",
      rubric: taskVersion,
      taskId: task.id,
      observedOn: new Date(shift + row.occurredAtMs),
      subdimension: "logic",
      behaviorLevel: row.value,
      assistanceLevel: "independent",
      independentContribution: true,
      taskDifficulty: "moderate",
      reviewStatus: "system_verified",
      confidence: 1,
      timePrecision: "day",
      revision: 0,
      createdAt: new Date(shift + row.availableAtMs),
      context: { ...row.context, reportedAtMs: shift + row.context.reportedAtMs }
    }))
  });

  const targetFromMs = (Math.floor(Date.now() / DAY) + 1) * DAY;
  const targetThroughMs = targetFromMs + DAY - 1;
  const targetContext = await db.workEvidence.create({
    data: {
      userId: ownerId, domain: "thinking", abilityCode: "thinking", stage: 1,
      actionQuote: "private-synthetic-context-report", outcomeQuote: null,
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: new Date().toISOString().slice(0, 10), modelId: "b05-synthetic-context-report",
      rubric: taskVersion, taskId: task.id, observedOn: new Date(), subdimension: "logic",
      behaviorLevel: null, assistanceLevel: "independent", independentContribution: true,
      taskDifficulty: "moderate", reviewStatus: "user_confirmed", confidence: 1,
      timePrecision: "exact", createdAt: new Date(),
      context: {
        sleepHours: 4.5, fatigue: 5, stress: 5, energy: 5, exerciseMinutes: 20,
        localTimeMinutes: 600, timezoneOffsetMinutes: 480, source: "self_report", consent: true,
        reportedAtMs: Date.now()
      }
    },
    select: { id: true, revision: true }
  });
  return {
    taskId: task.id, taskVersion, calibrationVersion, targetFromMs, targetThroughMs,
    request: {
      stage: "forecast", consentToResearch: true, taskId: task.id, taskVersion,
      contextEvidenceId: targetContext.id,
      target: { targetFromMs, targetThroughMs }
    }
  };
}

function request(token: string, body?: unknown) {
  const req = new NextRequest("http://localhost:3000/api/v1/quant/abilities/thinking/context", {
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const ctx = { params: Promise.resolve({ code: "thinking" }) };
  return body ? submitContext(req, ctx) : readContext(req, ctx);
}

async function post(token: string, body: unknown, expected: number) {
  const response = await request(token, body);
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function projection(token: string) {
  const response = await request(token);
  assert.equal(response.status, 200);
  const text = await response.text();
  for (const privateField of [
    "private-synthetic", "inputPayload", "requestText", "responseText", "sleepHours"
  ]) assert.equal(text.includes(privateField), false);
  return JSON.parse(text).research;
}

function workerCli() {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"], {
    cwd: webRoot, encoding: "utf8", windowsHide: true, timeout: 45_000,
    env: { ...process.env, BATCH_SIZE: "1", JOB_CONCURRENCY: "1", COMPUTE_THREADS: "1" }
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

test("B05 runs select then frozen predict and scores a later independent label for the owner", { timeout: 60_000 }, async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const study = await seedStudy(t, user.id);
  const admitted = await post(user.token, study.request, 202);
  assert.equal(admitted.status, "PENDING");
  assert.equal(admitted.adoptionAllowed, false);
  assert.equal(admitted.targetRef, `${study.taskId}@${study.taskVersion}`);
  const foreign = await projection(other.token);
  assert.equal(foreign.status, "UNAVAILABLE");
  assert.equal(foreign.jobId, null);
  assert.equal(foreign.longTerm, null);

  const summary = workerCli();
  const forecastJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.jobId } });
  assert.equal(summary.completed, 1, JSON.stringify({ summary, error: forecastJob.lastError }));
  assert.equal(forecastJob.status, "DONE");
  assert.equal(forecastJob.jobType, "ability_context");
  assert.equal(forecastJob.subjectType, "ability");
  assert.equal(forecastJob.subjectId, "thinking");
  assert.equal(forecastJob.modelCode, "ability-context-v1");
  assert.equal(forecastJob.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
  const batch = forecastJob.result as any;
  assert.equal(batch.adoptionAllowed, false);
  assert.deepEqual(batch.executions.map((entry: any) => entry.result.stage), ["select", "predict"]);
  const [selected, predicted] = batch.executions;
  assert.equal(selected.result.output.baselineModified, false);
  assert.ok(["context", "baseline"].includes(selected.result.output.effectiveModel));
  assert.equal(selected.result.output.configHash, predicted.result.output.configHash);
  assert.equal(predicted.result.output.details.longTermThetaModified, false);
  assert.equal(predicted.result.output.prediction.targetKey, forecastJob.id);
  const selectRequest = JSON.parse(selected.trace.requestText).payload;
  const predictRequest = JSON.parse(predicted.trace.requestText).payload;
  assert.equal(selectRequest.dataOrigin, "synthetic");
  assert.equal(selectRequest.input.ratings.length, 60);
  assert.ok(selectRequest.input.ratings.every((row: any) =>
    row.taskId === study.taskId && row.rubricVersion === study.taskVersion &&
    row.assistance === "independent" && row.independentContribution === true &&
    row.context.consent === true
  ));
  assert.deepEqual(predictRequest.input.locked, selected.result.output.locked);
  assert.equal(predictRequest.input.locked.theta, 0);

  const before = await projection(user.token);
  assert.equal(before.status, "OK");
  assert.equal(before.targetRef, admitted.targetRef);
  assert.equal(before.longTerm.theta, 0);
  assert.equal(before.longTerm.calibrationVersion, study.calibrationVersion);
  assert.equal(before.longTerm.modified, false);
  assert.equal(before.context.effectiveModel, selected.result.output.effectiveModel);
  assert.equal(before.context.baselineModified, false);
  assert.equal(before.context.configHash, selected.result.output.configHash);
  assert.equal(before.forecast.configHash, selected.result.output.configHash);
  assert.ok(before.forecast.issuedAtMs < before.forecast.targetFromMs);
  assert.equal(before.score, null);

  const score = { stage: "score", consentToResearch: true, forecastJobId: forecastJob.id };
  assert.equal((await post(user.token, score, 409)).error.code, "ABILITY_CONTEXT_LABEL_WINDOW_OPEN");
  t.mock.timers.enable({ apis: ["Date"], now: study.targetThroughMs + 60_000 });
  const laterToken = (await issueSession(user.id, "WECHAT")).token;
  assert.equal((await post(laterToken, score, 409)).error.code, "ABILITY_CONTEXT_LABEL_UNAVAILABLE");
  const label = await db.workEvidence.create({
    data: {
      userId: user.id, domain: "thinking", abilityCode: "thinking", stage: 2,
      actionQuote: "private-synthetic-later-label", outcomeQuote: "synthetic independent label",
      digest: randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", ""),
      reportDay: new Date(study.targetFromMs).toISOString().slice(0, 10),
      modelId: "b05-synthetic-independent-label", rubric: study.taskVersion, taskId: study.taskId,
      observedOn: new Date(study.targetFromMs), subdimension: "logic", behaviorLevel: 3,
      assistanceLevel: "independent", independentContribution: true, taskDifficulty: "moderate",
      reviewStatus: "system_verified", confidence: 1, timePrecision: "day",
      createdAt: new Date(study.targetThroughMs + 1)
    },
    select: { id: true }
  });
  const scheduled = await post(laterToken, score, 202);
  assert.notEqual(scheduled.jobId, forecastJob.id);
  const scored = await processModelFitJobs(db, {
    batchSize: 1, runResearch, computeThreads: 1, fitTimeoutMs: 30_000
  });
  const scoreJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: scheduled.jobId } });
  assert.equal(scored.completed, 1, JSON.stringify({ scored, error: scoreJob.lastError }));
  const scoreRequest = JSON.parse(scoreJob.requestText!).payload.input;
  assert.deepEqual(scoreRequest.predictions, [predicted.result.output.prediction]);
  assert.deepEqual(scoreRequest.labels, [{
    targetKey: forecastJob.id, actual: 3, labelAvailableAtMs: study.targetThroughMs + 1
  }]);
  assert.equal((scoreJob.inputPayload as any).labelId, label.id);
  const after = await projection(laterToken);
  assert.equal(after.score.status, "OK");
  assert.equal(after.score.metrics.targetsScored, 1);
  assert.equal(after.adoptionAllowed, false);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: forecastJob.id } })).responseHash,
    forecastJob.responseHash);
  assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.abilityEstimate.count({ where: { userId: user.id } }), 0);

  const secondAdmission = await post(laterToken, {
    ...study.request,
    target: {
      targetFromMs: study.targetFromMs + 2 * DAY,
      targetThroughMs: study.targetThroughMs + 2 * DAY
    }
  }, 202);
  assert.notEqual(secondAdmission.jobId, forecastJob.id);
  const secondSummary = await processModelFitJobs(db, {
    now: new Date(), batchSize: 1, runResearch, computeThreads: 1, fitTimeoutMs: 30_000
  });
  const secondJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: secondAdmission.jobId } });
  assert.equal(secondSummary.completed, 1, JSON.stringify({ secondSummary, error: secondJob.lastError }));
  assert.equal(secondJob.status, "DONE");
  const frozenOriginal = await readAbilityContextProjection(db, user.id, "thinking", forecastJob.id);
  assert.equal(frozenOriginal.jobId, forecastJob.id);
  assert.equal(frozenOriginal.forecast.configHash, before.forecast.configHash);
  assert.equal(frozenOriginal.score.metrics.targetsScored, 1);

  await db.user.update({
    where: { id: user.id },
    data: { personalModelAiConsentRevokedAt: new Date((secondJob.inputPayload as any).authorizedAtMs + 1) }
  });
  const revoked = await projection(laterToken);
  assert.equal(revoked.status, "UNAVAILABLE");
  assert.equal(revoked.longTerm, null);
  assert.equal(revoked.forecast, null);
  assert.equal(revoked.score, null);
  assert.deepEqual(revoked.reasonCodes, ["ABILITY_CONTEXT_AUTHORIZATION_REVOKED"]);
  await db.user.update({ where: { id: user.id }, data: { personalModelAiConsentRevokedAt: null } });
  await db.workEvidence.update({
    where: { id: study.request.contextEvidenceId },
    data: { revision: { increment: 1 } }
  });
  const stale = await projection(laterToken);
  assert.equal(stale.status, "STALE");
  assert.equal(stale.forecast, null);
  assert.equal(stale.score, null);
  assert.ok(stale.reasonCodes.includes("ABILITY_CONTEXT_EVIDENCE_STALE"));
});

test("B05 is unavailable without an approved effective calibration instead of inventing theta", async (t) => {
  const user = await owner(t);
  const study = await seedStudy(t, user.id, false);
  const unavailable = await projection(user.token);
  assert.equal(unavailable.status, "UNAVAILABLE");
  assert.equal(unavailable.jobId, null);
  assert.equal(unavailable.forecast, null);
  assert.ok(unavailable.reasonCodes.includes("ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE"));
  const rejected = await post(user.token, study.request, 409);
  assert.equal(rejected.error.code, "ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.abilityEstimate.count({ where: { userId: user.id } }), 0);
});
