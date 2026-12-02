import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import { canonicalJsonText } from "../src/server/evidence-trace";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";
import { readHabitObservationSnapshot } from "../src/server/quant-snapshots";
import { enqueueHabitFitCheck, processModelFitJobs } from "../src/server/model-fit-queue";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const engineVersion = "stepmark-habit-fit-c17-v1";
const binaryPath = resolve(coreRoot, "native/bin", process.platform === "win32" ? `${engineVersion}.exe` : engineVersion);
const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8")) as { binarySha256: string };
const control = { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 };
const runtime = {
  native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
  control
};
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

beforeEach(async () => {
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "native_integration_test_isolation"
    }
  });
});

async function ownerWithRatings(count = 40) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "native database integration", action: "exercise the real C17 worker" },
    select: { id: true }
  });
  const start = Date.parse("2026-10-01T12:00:00Z");
  await db.habitReflection.createMany({
    data: Array.from({ length: count }, (_, index) => ({
      habitId: habit.id,
      initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
      observedAt: new Date(start + index * 86_400_000),
      timePrecision: "day",
      aiConsent: false
    }))
  });
  return { userId: user.id, habitId: habit.id };
}

test("the real C17 worker commits database results with exact evidence and native traces", async () => {
  const owner = await ownerWithRatings();
  const other = await ownerWithRatings(1);
  const receipt = await enqueueHabitFitCheck(db, {
    ...owner,
    source: "new_evidence",
    scope: "native-postgres-integration",
    dayKey: "2026-12-01"
  });
  assert.ok(receipt);

  const expectedEvidence = await readHabitObservationSnapshot(db, owner.userId, owner.habitId, 500);
  const summary = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: runtime
  });
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.deepEqual(
    { summary, status: job.status, lastError: job.lastError, result: job.result },
    { summary: { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 }, status: "DONE", lastError: null, result: job.result }
  );
  assert.equal(summary.claimed, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.failed, 0);

  assert.equal(job.status, "DONE");
  assert.equal(job.engineVersion, engineVersion);
  assert.equal(job.engineSha256, manifest.binarySha256);
  assert.equal(job.protocolVersion, 1);
  assert.equal(job.schemaVersion, 1);
  assert.equal(job.modelVersion, "habit-state-space-v1@2");
  assert.ok(job.requestText && job.responseText && job.inputRevisionText);
  assert.equal(job.requestHash, sha256(job.requestText!));
  assert.equal(job.responseHash, sha256(job.responseText!));
  assert.equal(job.evidenceRevisionHash, sha256(job.inputRevisionText!));
  assert.equal(job.inputRevisionText, canonicalJsonText(expectedEvidence.evidence));
  assert.equal(JSON.parse(job.requestText!).operation, "personal-fit");
  assert.equal(JSON.parse(job.requestText!).request.maxThreads, 1);
  assert.equal(JSON.parse(job.requestText!).request.observations.length, 40);
  assert.equal((job.result as { nativeTraceCount?: number }).nativeTraceCount, 2);
  assert.match(job.parameterVersion!, /^sha256:[a-f0-9]{64}$/);

  const parameters = await db.personalModelParameter.findMany({
    where: { userId: owner.userId, scopeId: owner.habitId },
    include: { modelVersion: true }
  });
  assert.ok(parameters.length > 0);
  assert.ok(parameters.every((row) => row.modelVersion.code === "habit-state-space-v1"));
  assert.equal(await db.personalModelParameter.count({ where: { userId: other.userId } }), 0);
  assert.equal(await db.modelFitJob.count({ where: { userId: other.userId } }), 0);
  const predictions = await db.predictionRecord.findMany({ where: { userId: owner.userId, subjectId: owner.habitId } });
  assert.ok(predictions.every((row) => row.inputHash === sha256(job.inputRevisionText!)));
});

test("a pinned native binary failure is a failed job and never a TypeScript fallback", async () => {
  const owner = await ownerWithRatings();
  const receipt = await enqueueHabitFitCheck(db, {
    ...owner,
    source: "new_evidence",
    scope: "native-postgres-failure",
    dayKey: "2026-12-01"
  });
  assert.ok(receipt);
  const missingRuntime = {
    native: new CHabitFitAdapter({
      binaryPath: resolve(coreRoot, "native/bin/definitely-not-present.exe"),
      expectedSha256: manifest.binarySha256
    }),
    control
  };
  const summary = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: missingRuntime
  });
  assert.equal(summary.claimed, 1);
  assert.equal(summary.completed, 0);
  assert.equal(summary.failed, 1);
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "PENDING");
  assert.equal(job.attempts, 1);
  assert.equal(job.lastError, "NATIVE_BINARY_UNAVAILABLE");
  assert.equal(job.engineVersion, null);
  assert.equal(job.requestText, null);
  assert.equal(await db.personalModelParameter.count({ where: { userId: owner.userId } }), 0);
});
