import test, { beforeEach, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { NextRequest } from "next/server";
import { GET as fitGET } from "../src/app/api/v1/quant/habits/[id]/fit/route";
import { getDb } from "../src/server/db";
import {
  enqueueDualHabitResearch,
  enqueuePredictionFusionResearch,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readPredictionFusionSnapshot } from "../src/server/research/prediction-fusion-repository";
import {
  issueHabitPredictions,
  resolveHabitPredictions
} from "../src/server/prediction-record-service";
import { issueSession } from "../src/server/security";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const runResearch = createResearchRunner({
  native: new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 }
});
const now = new Date("2026-12-01T00:00:00.000Z");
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
      lastError: "research_fit_route_test_isolation"
    }
  });
});

async function ownerWithHabit(t: TestContext, label: string) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  t.after(async () => {
    await db.user.deleteMany({ where: { id: user.id } });
  });
  const habit = await db.habit.create({
    data: { userId: user.id, title: label, action: "exercise owner research reads" },
    select: { id: true }
  });
  const { token } = await issueSession(user.id, "WECHAT");
  return { userId: user.id, habitId: habit.id, token };
}

async function readFit(token: string, habitId: string) {
  const response = await fitGET(new NextRequest(
    `http://localhost:3000/api/v1/quant/habits/${habitId}/fit`,
    { headers: { authorization: `Bearer ${token}` } }
  ), { params: Promise.resolve({ id: habitId }) });
  const body = await response.json() as any;
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}

async function processOne() {
  return processModelFitJobs(db, {
    now,
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    runResearch
  });
}

async function addStandaloneRatings(habitId: string, count: number) {
  await db.habitReflection.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      habitId,
      initiationLevel: index % 5,
      executionLevel: 4 - (index % 5),
      observedAt: new Date(startMs + index * DAY),
      timePrecision: "exact",
      reviewStatus: "user_confirmed",
      confidence: 1,
      createdAt: new Date(startMs + index * DAY + 60_000)
    }))
  });
}

async function addOneFrozenFusionTarget(userId: string, habitId: string) {
  const targetFromMs = Date.parse("2026-11-01T00:00:00.000Z");
  const predictedAtMs = targetFromMs - 1000;
  const inputRevisionText = JSON.stringify({ fixture: "same-model-incumbent-and-candidate" });
  await issueHabitPredictions(db, {
    userId,
    habitId,
    predictedAt: new Date(predictedAtMs),
    targetAtMs: targetFromMs,
    inputRevision: 1,
    inputRevisionText,
    inputHash: createHash("sha256").update(inputRevisionText).digest("hex"),
    predictions: (["INCUMBENT", "CANDIDATE"] as const).map((predictionRole, index) => ({
      predictionRole,
      modelCode: "habit-state-space-v1",
      modelVersion: "2",
      parameterVersion: `sha256:${String(index + 1).repeat(64)}`,
      configHash: "b".repeat(64),
      engineVersion: "ts-habit-state-space-v1",
      distribution: [0.2, 0.2, 0.2, 0.2, 0.2]
    }))
  });
  // Place the really issued rows in their historical window; production timestamps
  // are already in the past by the time the fusion reader sees them.
  await db.predictionRecord.updateMany({
    where: { userId, subjectId: habitId },
    data: { createdAt: new Date(predictedAtMs) }
  });
  await db.habitReflection.create({
    data: {
      habitId,
      initiationLevel: 2,
      observedAt: new Date(targetFromMs + 3600_000),
      createdAt: new Date(targetFromMs + 3600_000),
      timePrecision: "exact",
      reviewStatus: "user_confirmed",
      confidence: 1,
      aiConsent: false
    }
  });
  assert.equal(
    (await resolveHabitPredictions(db, { now: new Date(targetFromMs + DAY), limit: 10 })).scored,
    2
  );
  const rows = await db.predictionRecord.findMany({
    where: { userId, subjectId: habitId },
    select: { modelCode: true, predictionRole: true, status: true }
  });
  assert.equal(rows.length, 2);
  assert.equal(new Set(rows.map((row) => row.modelCode)).size, 1);
  assert.deepEqual(new Set(rows.map((row) => row.predictionRole)), new Set(["INCUMBENT", "CANDIDATE"]));
  assert.ok(rows.every((row) => row.status === "SCORED"));
}

test("B02 owner GET exposes the current real Rust revision and reopens after correction", async (t) => {
  const owner = await ownerWithHabit(t, "B02 owner GET");
  const other = await ownerWithHabit(t, "B02 foreign GET");
  await addStandaloneRatings(owner.habitId, 18);
  const receipt = await enqueueDualHabitResearch(db, { ...owner, source: "new_evidence" });
  assert.ok(receipt);
  assert.equal((await processOne()).completed, 1);

  const first = await readFit(owner.token, owner.habitId);
  assert.equal(first.researchJobs.dual.id, receipt.jobId);
  assert.equal(first.researchJobs.dual.status, "DONE");
  assert.equal(first.researchJobs.dual.result.adoptionAllowed, false);
  assert.equal(first.researchJobs.dual.result.modelCode, "habit-dual-v1");
  const firstInputRevision = first.researchJobs.dual.result.inputRevision;
  assert.ok(firstInputRevision);

  await db.habitReflection.updateMany({
    where: { habitId: owner.habitId },
    data: { revision: { increment: 1 } }
  });
  await enqueueDualHabitResearch(db, { ...owner, source: "correction" });
  assert.equal((await processOne()).completed, 1);
  const second = await readFit(owner.token, owner.habitId);
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(stored.requestedRevision, 2);
  assert.equal(second.researchJobs.dual.status, "DONE");
  assert.equal(second.researchJobs.dual.result.inputRevision, (stored.result as any).inputRevision);
  assert.notEqual(second.researchJobs.dual.result.inputRevision, firstInputRevision);
  assert.equal(second.researchJobs.dual.result.adoptionAllowed, false);

  const foreign = await readFit(other.token, owner.habitId);
  assert.equal(foreign.researchJobs.dual, null);
  assert.equal(foreign.researchJobs.fusion, null);
  const unauthenticated = await fitGET(new NextRequest(
    `http://localhost:3000/api/v1/quant/habits/${owner.habitId}/fit`
  ), { params: Promise.resolve({ id: owner.habitId }) });
  assert.equal(unauthenticated.status, 401);
});

test("B04 owner GET exposes honest INSUFFICIENT without leaking it to another owner", async (t) => {
  const owner = await ownerWithHabit(t, "B04 owner GET");
  const other = await ownerWithHabit(t, "B04 foreign GET");
  await addOneFrozenFusionTarget(owner.userId, owner.habitId);
  const receipt = await enqueuePredictionFusionResearch(db, { ...owner, source: "new_evidence" });
  assert.ok(receipt);
  const processed = await processOne();
  const attempted = await db.modelFitJob.findUniqueOrThrow({
    where: { id: receipt.jobId },
    select: { lastError: true }
  });
  assert.equal(processed.completed, 1, attempted.lastError ?? "fusion job did not complete");

  const body = await readFit(owner.token, owner.habitId);
  assert.equal(body.researchJobs.fusion.id, receipt.jobId);
  assert.equal(body.researchJobs.fusion.status, "DONE");
  assert.equal(body.researchJobs.fusion.result.modelCode, "stacking-time-v1");
  assert.equal(body.researchJobs.fusion.result.adoptionAllowed, false);
  assert.equal(body.researchJobs.fusion.result.executions.length, 1);
  assert.equal(body.researchJobs.fusion.result.executions[0].result.status, "INSUFFICIENT");
  assert.deepEqual(body.researchJobs.fusion.result.executions[0].result.reasonCodes, ["INSUFFICIENT_TARGETS"]);

  const snapshot = await readPredictionFusionSnapshot(db, {
    userId: owner.userId,
    habitId: owner.habitId,
    asOfMs: now.getTime()
  });
  assert.equal(snapshot.targets.length, 1);
  assert.equal(snapshot.incumbentId, "habit-state-space-v1:incumbent");
  assert.deepEqual(
    snapshot.targets[0]!.candidates.map((candidate) => candidate.candidateId).sort(),
    ["habit-state-space-v1:candidate", "habit-state-space-v1:incumbent"]
  );
  const candidates = new Map(snapshot.targets[0]!.candidates.map((candidate) => [candidate.candidateId, candidate]));
  for (const [suffix, parameterDigit] of [["incumbent", "1"], ["candidate", "2"]] as const) {
    const candidate = candidates.get(`habit-state-space-v1:${suffix}`);
    assert.ok(candidate);
    assert.equal(candidate.candidateVersion, createHash("sha256").update(JSON.stringify({
      engineVersion: "ts-habit-state-space-v1",
      modelVersion: "2",
      parameterVersion: `sha256:${parameterDigit.repeat(64)}`
    })).digest("hex"));
  }
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(body.researchJobs.fusion.result.inputRevision, (stored.result as any).inputRevision);

  const foreign = await readFit(other.token, owner.habitId);
  assert.equal(foreign.researchJobs.fusion, null);
  assert.equal(foreign.researchJobs.dual, null);
});
