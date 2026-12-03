import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test, { after, type TestContext } from "node:test";
import { NextRequest } from "next/server";
import { GET as readFit } from "../src/app/api/v1/quant/habits/[id]/fit/route";
import { POST as submitStudy } from "../src/app/api/v1/quant/habits/[id]/fit/hierarchical/route";
import { getDb } from "../src/server/db";
import { sha256Text } from "../src/server/evidence-trace";
import { processModelFitJobs } from "../src/server/model-fit-queue";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import { createResearchRunner } from "../src/server/research/research-runner";
import { HIERARCHICAL_REVIEW_LEVEL } from "../src/server/research/hierarchical-habit-repository";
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
const modelCode = "habit-hier-map-v1";
const DAY = 86_400_000;
const shift = Math.floor(Date.now() / DAY) * DAY - 100 * DAY;
const webRoot = resolve(import.meta.dirname, "..");
const fixtures = resolve(webRoot, "../../packages/core/src/ai-native-research/fixtures");
const runtime = {
  native: readPinnedResearchAdapter(),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
};
const runResearch = createResearchRunner(runtime);
after(() => db.$disconnect());

type FixtureRating = { value: number; occurredAtMs: number; availableAtMs: number; transition: string };
type Fixture = {
  topics: Array<{
    topicKey: string; constructKey: string; measurementVersion: string; dimension: string;
    parameters: Record<string, unknown>; calibration: { calibrationVersion: string; effectiveFromMs: number };
    incumbent: Record<string, number>; ratings: FixtureRating[];
  }>;
};

async function owner(t: TestContext) {
  const { id } = await db.user.create({ data: {}, select: { id: true } });
  t.after(() => db.user.deleteMany({ where: { id } }));
  const { token } = await issueSession(id, "WECHAT");
  return { id, token };
}

async function seedStudy(ownerId: string, fixtureName: string, limit = 100) {
  const fixture: Fixture = JSON.parse(readFileSync(resolve(fixtures, `${fixtureName}.json`), "utf8")).payload.input;
  const target = fixture.topics[0]!;
  const constructKey = "b03-synthetic-" + randomUUID().slice(0, 8);
  const profile = {
    schemaVersion: 1, dataOrigin: "synthetic", sourceRef: fixtureName, constructKey,
    measurementVersion: target.measurementVersion, dimension: target.dimension, parameters: target.parameters,
    calibration: { ...target.calibration, effectiveFromMs: shift + target.calibration.effectiveFromMs },
    incumbent: target.incumbent
  };
  await db.construct.create({
    data: { code: constructKey, version: "1", title: "B03 synthetic construct", metadata: {} }
  });
  await db.modelVersion.upsert({
    where: { code_version: { code: modelCode, version: "0.1.0" } },
    create: { code: modelCode, version: "0.1.0", kind: "habit", status: "RESEARCH", config: { hierarchicalCalibration: profile } },
    update: { status: "RESEARCH", config: { hierarchicalCalibration: profile } }
  });
  const topics = [];
  for (const topic of fixture.topics) {
    const habit = await db.habit.create({
      data: { userId: ownerId, title: topic.topicKey, action: "Synthetic habit observation" },
      select: { id: true }
    });
    await db.habitAssociation.create({
      data: {
        habitId: habit.id, constructCode: constructKey, hypothesis: "Reviewed synthetic fixture topic",
        evidenceLevel: HIERARCHICAL_REVIEW_LEVEL
      }
    });
    const ratings = topic.ratings.slice(0, limit).map((row) => ({ ...row, id: randomUUID() }));
    await db.habitReflection.createMany({
      data: ratings.map((row) => ({
        id: row.id, habitId: habit.id, initiationLevel: row.value, aiConsent: false, timePrecision: "day",
        observedAt: new Date(shift + row.occurredAtMs), createdAt: new Date(shift + row.availableAtMs),
        note: "private-synthetic-note"
      }))
    });
    topics.push({
      habitId: habit.id,
      transitions: ratings.slice(0, -1).flatMap(({ id, transition }, index) => transition === "none" ? [] : [{
        fromEvidenceId: id, fromRevision: 1, toEvidenceId: ratings[index + 1]!.id, toRevision: 1, transition
      }])
    });
  }
  const targetFromMs = Date.now() + 60_000;
  return {
    habitId: topics[0]!.habitId, constructKey, profile,
    input: {
      stage: "forecast", consentToResearch: true, calibrationVersion: profile.calibration.calibrationVersion,
      dimension: profile.dimension, topics, target: {
        targetFromMs, targetThroughMs: targetFromMs + 10_000, plannedTransition: "reinforcement"
      }
    }
  };
}

function request(token: string, habitId: string, body?: unknown) {
  const path = `http://localhost:3000/api/v1/quant/habits/${habitId}/fit`;
  const req = new NextRequest(path + (body ? "/hierarchical" : ""), {
    method: body ? "POST" : "GET", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {})
  });
  const ctx = { params: Promise.resolve({ id: habitId }) };
  return body ? submitStudy(req, ctx) : readFit(req, ctx);
}

async function post(token: string, habitId: string, body: unknown, expected: number) {
  const response = await request(token, habitId, body);
  const result = await response.json();
  assert.equal(response.status, expected, JSON.stringify(result));
  return result;
}

async function projection(token: string, habitId: string) {
  const result = await request(token, habitId);
  assert.equal(result.status, 200);
  const text = await result.text();
  for (const privateField of ["private-synthetic-note", "inputPayload", "requestText", "responseText"]) {
    assert.equal(text.includes(privateField), false);
  }
  return JSON.parse(text).researchJobs.hierarchical;
}

function workerCli() {
  const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"], {
    cwd: webRoot, encoding: "utf8", windowsHide: true, timeout: 40_000,
    env: { ...process.env, BATCH_SIZE: "1", JOB_CONCURRENCY: "1", COMPUTE_THREADS: "1" }
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout);
}

function workerBatch() {
  return processModelFitJobs(db, { batchSize: 1, runResearch, computeThreads: 1, fitTimeoutMs: 30_000 });
}

test("B03 issues a real forward forecast and scores one later independent label using the frozen lock", { timeout: 50_000 }, async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const study = await seedStudy(user.id, "hier-select");
  const admitted = await post(user.token, study.habitId, study.input, 202);
  assert.equal(admitted.status, "PENDING");
  assert.equal(admitted.adoptionAllowed, false);
  const repeated = await post(user.token, study.habitId, study.input, 202);
  assert.equal(repeated.jobId, admitted.jobId);
  assert.equal(repeated.queued, false);
  assert.equal(await projection(other.token, study.habitId), undefined);
  const summary = workerCli();
  const selector = { id: admitted.jobId };
  const job = await db.modelFitJob.findUniqueOrThrow({ where: selector });
  assert.equal(summary.completed, 1, JSON.stringify({ summary, error: job.lastError }));
  assert.equal(job.status, "DONE");
  assert.equal(job.leaseToken, null);
  assert.equal(job.engineSha256, process.env.RESEARCH_NATIVE_SHA256);
  const batch = job.result as any;
  assert.equal(batch.adoptionAllowed, false);
  assert.deepEqual(batch.executions.map((entry: any) => entry.result.stage), ["select", "predict"], JSON.stringify(
    batch.executions[0].result.output.transferEvaluation ?? batch.executions[0].result.reasonCodes
  ));
  const [selected, predicted] = batch.executions;
  assert.equal(selected.result.output.configHash, predicted.result.output.configHash);
  assert.match(predicted.trace.requestText, /"hMax":4\.0/u);
  assert.equal(sha256Text(predicted.trace.requestText), predicted.trace.requestHash);
  assert.equal(sha256Text(predicted.trace.responseText), predicted.trace.responseHash);
  assert.equal(JSON.parse(selected.trace.requestText).payload.dataOrigin, "synthetic");
  assert.equal(selected.result.output.transferEvaluation.improvesBaseline, true);
  const result = await projection(user.token, study.habitId);
  assert.equal(result.status, "OK");
  assert.equal(result.forecast.configHash, selected.result.output.configHash);
  assert.ok(result.forecast.issuedAtMs < result.forecast.targetFromMs);
  assert.equal(result.score, null);

  const score = { stage: "score", consentToResearch: true, forecastJobId: job.id };
  assert.equal((await post(user.token, study.habitId, score, 409)).error.code, "HIERARCHICAL_LABEL_WINDOW_OPEN");
  const through = study.input.target.targetThroughMs;
  t.mock.timers.enable({ apis: ["Date"], now: through + 60_000 });
  assert.equal((await post(user.token, study.habitId, score, 409)).error.code, "HIERARCHICAL_LABEL_UNAVAILABLE");
  const label = await db.habitReflection.create({
    data: {
      habitId: study.habitId, initiationLevel: 4, aiConsent: false, timePrecision: "exact",
      observedAt: new Date(study.input.target.targetFromMs + 1), createdAt: new Date(through + 1)
    },
    select: { id: true }
  });
  const scheduled = await post(user.token, study.habitId, score, 202);
  assert.notEqual(scheduled.jobId, job.id);
  const scored = await workerBatch();
  const scoredJob = await db.modelFitJob.findUniqueOrThrow({ where: { id: scheduled.jobId } });
  assert.equal(scored.completed, 1, JSON.stringify({ scored, error: scoredJob.lastError }));
  const scoreBatch = scoredJob.result as any;
  assert.deepEqual(scoreBatch.executions.map((entry: any) => entry.result.stage), ["score"]);
  const scoreRequest = JSON.parse(scoredJob.requestText!).payload.input;
  assert.deepEqual(scoreRequest.predictions, [predicted.result.output.prediction]);
  assert.deepEqual(scoreRequest.labels, [{
    targetKey: job.id, actual: 4, labelAvailableAtMs: through + 1
  }]);
  assert.equal((scoredJob.inputPayload as any).labelId, label.id);
  assert.equal((await projection(user.token, study.habitId)).score.metrics.targetsScored, 1);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: selector })).responseHash, job.responseHash);
  await db.user.update({
    where: { id: user.id },
    data: { personalModelAiConsentRevokedAt: new Date((job.inputPayload as any).authorizedAtMs + 1) }
  });
  const revoked = await projection(user.token, study.habitId);
  assert.equal(revoked.status, "UNAVAILABLE");
  assert.equal(revoked.forecast, null);
  assert.equal(revoked.score, null);
  assert.deepEqual(revoked.reasonCodes, ["HIERARCHICAL_AUTHORIZATION_REVOKED"]);
  await db.user.update({ where: { id: user.id }, data: { personalModelAiConsentRevokedAt: null } });
  await db.habitReflection.update({ where: { id: label.id }, data: { revision: 1, initiationLevel: 3 } });
  assert.equal((await projection(user.token, study.habitId)).score.status, "STALE");
  assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 0);
  assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);

  const sourceEvidenceId = study.input.topics[0]!.transitions[0]!.fromEvidenceId;
  await db.habitReflection.update({ where: { id: sourceEvidenceId }, data: { revision: { increment: 1 } } });
  const staleStudy = await projection(user.token, study.habitId);
  assert.equal(staleStudy.status, "STALE");
  assert.equal(staleStudy.forecast, null);
  assert.equal(staleStudy.score, null);
  assert.ok(staleStudy.reasonCodes.includes("HIERARCHICAL_TRANSITION_STALE"));
});

test("B03 rejects unapproved calibration, foreign topics, duplicate topics and stale annotations", async (t) => {
  const user = await owner(t);
  const other = await owner(t);
  const study = await seedStudy(user.id, "hier-select");
  const foreign = await db.habit.create({
    data: { userId: other.id, title: "foreign topic", action: "synthetic" }, select: { id: true }
  });
  const [target, transfer] = study.input.topics;
  const unavailable = await post(user.token, study.habitId, {
    ...study.input, calibrationVersion: "unapproved"
  }, 409);
  assert.equal(unavailable.error.code, "HIERARCHICAL_CALIBRATION_UNAVAILABLE");
  assert.equal((await post(user.token, study.habitId, {
    ...study.input, topics: [target, { ...transfer, habitId: foreign.id }]
  }, 404)).error.code, "NOT_FOUND");
  assert.equal((await post(user.token, study.habitId, { ...study.input, topics: [target, target] }, 400)).error.code, "INVALID_INPUT");
  const stale = structuredClone(study.input);
  stale.topics[0]!.transitions[0]!.fromRevision++;
  assert.equal((await post(user.token, study.habitId, stale, 409)).error.code, "HIERARCHICAL_TRANSITION_STALE");
  assert.equal(await db.modelFitJob.count({ where: { userId: user.id } }), 0);
});

test("B03 keeps low evidence and negative transfer visible without issuing a forecast", { timeout: 45_000 }, async (t) => {
  for (const scenario of [
    { fixture: "hier-select", limit: 6, reason: "INSUFFICIENT_TARGET_EVIDENCE" },
    { fixture: "hier-negative-transfer", limit: 100, reason: "HIERARCHICAL_TRANSFER_NOT_SUPPORTED" }
  ]) {
    const user = await owner(t);
    const study = await seedStudy(user.id, scenario.fixture, scenario.limit);
    const admitted = await post(user.token, study.habitId, study.input, 202);
    const summary = await workerBatch();
    const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: admitted.jobId } });
    assert.equal(summary.completed, 1, JSON.stringify({ summary, error: job.lastError }));
    const result = await projection(user.token, study.habitId);
    assert.equal(result.status, "INSUFFICIENT");
    assert.ok(result.reasonCodes.includes(scenario.reason), JSON.stringify(result.reasonCodes));
    assert.equal(result.forecast, null);
    assert.deepEqual((job.result as any).executions.map((entry: any) => entry.result.stage), ["select"]);
    if (scenario.fixture === "hier-negative-transfer") {
      assert.ok((job.result as any).executions[0].result.output.transferEvaluation.improvement < 0);
    }
  }
});
