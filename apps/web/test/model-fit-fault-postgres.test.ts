import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import { runHabitModelFit } from "../src/server/habit-model-fit-service";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";
import {
  cancelModelFitJobs,
  enqueueHabitFitCheck,
  processModelFitJobs
} from "../src/server/model-fit-queue";

const db = getDb();
const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const engineVersion = "stepmark-habit-fit-c17-v1";
const binaryPath = resolve(coreRoot, "native/bin", process.platform === "win32" ? `${engineVersion}.exe` : engineVersion);
const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8")) as { binarySha256: string };
const runtime = {
  native: new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 }),
  control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 }
};

beforeEach(async () => {
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "native_fault_test_isolation"
    }
  });
});

async function ownerWithRatings(label: string) {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: label, action: "verify native failure isolation" },
    select: { id: true }
  });
  const start = Date.parse("2026-10-01T12:00:00Z");
  await db.habitReflection.createMany({
    data: Array.from({ length: 40 }, (_, index) => ({
      habitId: habit.id,
      initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
      observedAt: new Date(start + index * 86_400_000),
      timePrecision: "day",
      aiConsent: false
    }))
  });
  return { userId: user.id, habitId: habit.id };
}

async function enqueue(owner: { userId: string; habitId: string }, scope: string) {
  const receipt = await enqueueHabitFitCheck(db, {
    ...owner,
    source: "new_evidence",
    scope,
    dayKey: "2026-12-01"
  });
  assert.ok(receipt);
  return receipt;
}

async function parametersFor(userId: string) {
  return JSON.stringify(await db.personalModelParameter.findMany({
    where: { userId },
    orderBy: { id: "asc" },
    include: { modelVersion: true }
  }));
}

test("an expired native lease writes nothing and a later worker recovers it", async () => {
  const owner = await ownerWithRatings("expired native lease");
  await enqueue(owner, "fault-initial");
  const initial = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: runtime
  });
  assert.equal(initial.completed, 1);
  const before = await parametersFor(owner.userId);

  const expired = await db.modelFitJob.create({
    data: {
      userId: owner.userId,
      subjectType: "habit",
      subjectId: owner.habitId,
      modelCode: "habit-state-space-v1",
      requestSource: "correction",
      jobType: "habit_fit",
      dedupeKey: `expired:${randomUUID()}`,
      status: "CLAIMED",
      leaseToken: "expired-native-lease",
      attempts: 1,
      requestedRevision: 1,
      claimExpiresAt: new Date(Date.now() - 1000)
    }
  });
  await assert.rejects(
    runHabitModelFit(db, owner, undefined, {
      jobId: expired.id,
      leaseToken: "expired-native-lease",
      attempt: 1,
      computeThreads: 1,
      consentScope: null
    }, runtime),
    /JOB_LEASE_LOST/
  );
  assert.equal(await parametersFor(owner.userId), before);
  const rejected = await db.modelFitJob.findUniqueOrThrow({ where: { id: expired.id } });
  assert.equal(rejected.status, "CLAIMED");
  assert.equal(rejected.requestText, null);

  const recovered = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: runtime
  });
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.completed, 1);
  const finished = await db.modelFitJob.findUniqueOrThrow({ where: { id: expired.id } });
  assert.equal(finished.status, "DONE");
  assert.equal(finished.attempts, 2);
  assert.notEqual(finished.leaseToken, "expired-native-lease");
  assert.equal(finished.engineSha256, manifest.binarySha256);
});

test("a native failure after a valid result preserves the last valid parameters", async () => {
  const owner = await ownerWithRatings("preserve previous native parameters");
  await enqueue(owner, "fault-preserve");
  assert.equal((await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: runtime
  })).completed, 1);
  const before = await parametersFor(owner.userId);
  const validations = await db.modelValidationRun.count({ where: { userId: owner.userId } });
  await enqueue(owner, "fault-preserve-reopened");

  const failed = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: {
      native: new CHabitFitAdapter({
        binaryPath: resolve(coreRoot, "native/bin/not-present-for-fault.exe"),
        expectedSha256: manifest.binarySha256
      }),
      control: runtime.control
    }
  });
  assert.equal(failed.failed, 1);
  assert.equal(failed.completed, 0);
  assert.equal(await parametersFor(owner.userId), before);
  assert.equal(await db.modelValidationRun.count({ where: { userId: owner.userId } }), validations);
  const job = await db.modelFitJob.findFirstOrThrow({
    where: { userId: owner.userId, subjectId: owner.habitId },
    orderBy: { updatedAt: "desc" }
  });
  assert.equal(job.status, "PENDING");
  assert.equal(job.lastError, "NATIVE_BINARY_UNAVAILABLE");
});

test("cancellation during native work cannot commit and another owner still completes", async () => {
  const cancelledOwner = await ownerWithRatings("cancel native work");
  const healthyOwner = await ownerWithRatings("healthy independent native work");
  const cancelledReceipt = await enqueue(cancelledOwner, "fault-cancel");
  const healthyReceipt = await enqueue(healthyOwner, "fault-healthy");
  const summary = await processModelFitJobs(db, {
    batchSize: 2,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    runFit: async (tx, input, fence) => {
      if (input.habitId === cancelledOwner.habitId) {
        await cancelModelFitJobs(tx, { userId: input.userId, habitId: input.habitId });
      }
      return runHabitModelFit(tx, input, undefined, fence, runtime);
    }
  });
  assert.equal(summary.skipped, 1);
  assert.equal(summary.completed, 1);
  const cancelled = await db.modelFitJob.findUniqueOrThrow({ where: { id: cancelledReceipt.jobId } });
  const healthy = await db.modelFitJob.findUniqueOrThrow({ where: { id: healthyReceipt.jobId } });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.lastError, "cancelled_by_owner");
  assert.equal(cancelled.requestText, null);
  assert.equal(healthy.status, "DONE");
  assert.equal(healthy.engineSha256, manifest.binarySha256);
  assert.equal(await db.personalModelParameter.count({ where: { userId: cancelledOwner.userId } }), 0);
  assert.ok(await db.personalModelParameter.count({ where: { userId: healthyOwner.userId } }) > 0);
});
