import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import {
  enqueueAbilityResearchJob,
  enqueueHabitFitCheck,
  processModelFitJobs
} from "../src/server/model-fit-queue";

const db = getDb();
const webRoot = resolve(import.meta.dirname, "..");
const dayKey = "2026-12-01";

beforeEach(async () => {
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "test_isolation_cleanup"
    }
  });
});

async function ownerWithHabits(count: number) {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  const habitIds = Array.from({ length: count }, () => randomUUID());
  await db.habit.createMany({
    data: habitIds.map((id, index) => ({
      id,
      userId: owner.id,
      title: `queue fixture ${index}`,
      action: "exercise the real queue"
    }))
  });
  return { userId: owner.id, habitIds };
}

async function enqueue(userId: string, habitId: string, consentScope: "persistent" | "one_shot" | null = null) {
  return enqueueHabitFitCheck(db, {
    userId,
    habitId,
    source: "new_evidence",
    scope: "postgres-queue-test",
    dayKey,
    consentScope
  });
}

async function runConcurrentWorkers() {
  const children: ChildProcess[] = [];
  const ready = new Set<ChildProcess>();
  const working = new Set<ChildProcess>();
  let timeout: NodeJS.Timeout | undefined;
  const runs = Array.from({ length: 2 }, () => new Promise<{ pid: number; summary: { completed: number } }>((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", resolve(import.meta.dirname, "model-fit-queue-child.ts")], {
      cwd: webRoot,
      env: process.env,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"]
    });
    children.push(child);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("message", (message) => {
      if (message !== "ready" && message !== "working") return;
      const arrivals = message === "ready" ? ready : working;
      if (arrivals.has(child)) return;
      arrivals.add(child);
      if (arrivals.size === 2) {
        for (const peer of children) peer.send(message === "ready" ? "start" : "finish", (error) => {
          if (error) reject(error);
        });
      }
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(`worker exited ${code}: ${stderr}`));
      try {
        resolveRun(JSON.parse(stdout.trim()));
      } catch {
        reject(new Error(`invalid worker output: ${stdout}\n${stderr}`));
      }
    });
  }));
  try {
    return await Promise.race([
      Promise.all(runs),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(`worker barrier timed out: ${ready.size} ready, ${working.size} claimed`)), 25_000);
      })
    ]);
  } finally {
    clearTimeout(timeout);
    for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill();
    await Promise.allSettled(runs);
  }
}

test("real receipts drain accepted backlog and reopen a completed revision", async () => {
  const owners = await Promise.all([ownerWithHabits(2), ownerWithHabits(2)]);
  const receipts = [];
  for (const owner of owners) {
    for (const habitId of owner.habitIds) receipts.push(await enqueue(owner.userId, habitId));
  }
  assert.ok(receipts.every((receipt) => receipt && receipt.merged === false && receipt.status === "PENDING"));
  assert.equal(new Set(receipts.map((receipt) => receipt?.jobId)).size, 4);

  const options = {
    batchSize: 2,
    jobConcurrency: 1,
    maxQueueDepth: 2,
    runFit: async () => ({ source: "queue_test" }) as any
  } as any;
  const first = await processModelFitJobs(db, options);
  const second = await processModelFitJobs(db, options);
  assert.equal(first.claimed + second.claimed, 4);
  const userIds = owners.map((owner) => owner.userId);
  const drained = await db.modelFitJob.findMany({ where: { userId: { in: userIds } } });
  assert.equal(drained.length, 4);
  assert.ok(drained.every((job) => job.status === "DONE"));

  const owner = owners[0]!;
  const habitId = owner.habitIds[0]!;
  const previous = drained.find((job) => job.subjectId === habitId)!;
  const reopened = await enqueue(owner.userId, habitId, "one_shot");
  assert.equal(reopened?.jobId, previous.id);
  assert.equal(reopened?.merged, true);
  assert.equal(reopened?.status, "PENDING");
  assert.equal(reopened?.consentScope, "one_shot");
  const nextRevision = await db.modelFitJob.findUniqueOrThrow({ where: { id: previous.id } });
  assert.equal(nextRevision.requestedRevision, previous.requestedRevision + 1);

  const mergedAutomatic = await enqueue(owner.userId, habitId);
  assert.equal(mergedAutomatic?.consentScope, null, "a later automatic revision must not reuse one-shot AI consent");
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: previous.id } })).requestedRevision, previous.requestedRevision + 2);
  assert.equal(await enqueue(owners[1]!.userId, habitId), null, "another owner must not receive a job receipt");
  await db.habit.update({ where: { id: owner.habitIds[1]! }, data: { archivedAt: new Date() } });
  assert.equal(await enqueue(owner.userId, owner.habitIds[1]!), null, "archived habits must not enqueue");
});

test("a correction while claimed requeues the newer revision without spending a retry", async () => {
  const { userId, habitIds } = await ownerWithHabits(1);
  const habitId = habitIds[0]!;
  const receipt = await enqueue(userId, habitId);
  assert.ok(receipt);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => (release = resolve));
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => (markStarted = resolve));
  const running = processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    runFit: async () => {
      markStarted();
      await blocked;
      return { source: "claimed_revision" } as any;
    }
  });
  let correction;
  try {
    await started;
    correction = await enqueue(userId, habitId);
  } finally {
    release();
    await running;
  }
  assert.equal(correction?.jobId, receipt.jobId);
  assert.equal(correction?.status, "CLAIMED");
  assert.equal(correction?.merged, true);
  const pending = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.requestedRevision, 2);
  assert.equal(pending.attempts, 0);
  const finished = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    runFit: async () => ({ source: "new_revision" }) as any
  });
  assert.equal(finished.completed, 1);
  assert.equal((await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } })).status, "DONE");
});

test("a stale worker cannot reopen or overwrite a newer completed revision", async () => {
  const { userId, habitIds } = await ownerWithHabits(1);
  const habitId = habitIds[0]!;
  const receipt = await enqueue(userId, habitId);
  assert.ok(receipt);
  let releaseOld!: () => void;
  let markOldStarted!: () => void;
  const oldBlocked = new Promise<void>((resolve) => (releaseOld = resolve));
  const oldStarted = new Promise<void>((resolve) => (markOldStarted = resolve));
  const oldWorker = processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    runFit: async () => {
      markOldStarted();
      await oldBlocked;
      return { winner: "old" } as any;
    }
  });
  await oldStarted;
  await enqueue(userId, habitId);
  await db.modelFitJob.update({
    where: { id: receipt.jobId },
    data: { claimExpiresAt: new Date(Date.now() - 1000) }
  });
  let replacement;
  try {
    replacement = await processModelFitJobs(db, {
      batchSize: 1,
      jobConcurrency: 1,
      runFit: async () => ({ winner: "new" }) as any
    });
  } finally {
    releaseOld();
  }
  const oldSummary = await oldWorker;
  assert.equal(replacement.completed, 1);
  assert.equal(oldSummary.completed, 0);
  const current = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(current.status, "DONE");
  assert.equal(current.requestedRevision, 2);
  assert.equal(current.attempts, 2);
  assert.deepEqual(current.result, { winner: "new" });
});

test("a real PostgreSQL lease is renewed while work runs and cleared on completion", async () => {
  const { userId, habitIds } = await ownerWithHabits(1);
  const receipt = await enqueue(userId, habitIds[0]!);
  assert.ok(receipt);
  let initialExpiry: Date | null = null;
  let renewedExpiry: Date | null = null;
  const summary = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    leaseRenewIntervalMs: 10,
    runFit: async () => {
      initialExpiry = (await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } })).claimExpiresAt;
      await new Promise((resolve) => setTimeout(resolve, 60));
      renewedExpiry = (await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } })).claimExpiresAt;
      return { source: "postgres_lease_renewal" } as any;
    }
  });
  assert.equal(summary.completed, 1);
  assert.ok(initialExpiry && renewedExpiry);
  assert.ok(renewedExpiry.getTime() > initialExpiry.getTime());
  const current = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(current.status, "DONE");
  assert.equal(current.claimExpiresAt, null);
});

test("two independent workers claim once and preserve per-user serialization", async (t) => {
  const firstOwner = await ownerWithHabits(2);
  const secondOwner = await ownerWithHabits(1);
  t.after(async () => { await db.user.deleteMany({ where: { id: { in: [firstOwner.userId, secondOwner.userId] } } }); });
  for (const owner of [firstOwner, secondOwner]) {
    for (const habitId of owner.habitIds) await enqueue(owner.userId, habitId);
  }
  const workers = await runConcurrentWorkers();
  assert.ok(workers.every((worker) => worker.summary.completed > 0));
  assert.equal(workers.reduce((sum, worker) => sum + worker.summary.completed, 0), 3);
  const jobs = await db.modelFitJob.findMany({
    where: { userId: { in: [firstOwner.userId, secondOwner.userId] } },
    orderBy: { createdAt: "asc" }
  });
  assert.equal(jobs.length, 3);
  assert.ok(jobs.every((job) => job.status === "DONE" && job.attempts === 1));
  const results = jobs.map((job) => ({ userId: job.userId, ...(job.result as any) }));
  for (const owner of [firstOwner, secondOwner]) {
    const owned = results.filter((result) => result.userId === owner.userId).sort((a, b) => a.startedAt - b.startedAt);
    for (let index = 1; index < owned.length; index++) {
      assert.ok(owned[index]!.startedAt >= owned[index - 1]!.finishedAt, "same-owner jobs must not overlap");
    }
  }
  const first = results.find((result) => result.userId === firstOwner.userId)!;
  const second = results.find((result) => result.userId === secondOwner.userId)!;
  assert.ok(first.startedAt < second.finishedAt && second.startedAt < first.finishedAt, "different owners should make independent progress");
  assert.equal(new Set(results.map((result) => result.workerPid)).size, 2, "both operating-system processes must participate");
});

test("an assistant authorization created after batch start uses the execution time", async () => {
  const owner = await db.user.create({ data: {}, select: { id: true } });
  let jobId = "";
  let authorizedAtMs = 0;
  let observedAsOfMs = 0;
  let injected = false;
  const modelFitJob = db.modelFitJob as any;
  const originalFindFirst = modelFitJob.findFirst;
  modelFitJob.findFirst = async (args: any) => {
    if (!injected && args?.where?.status === "PENDING" && args?.where?.user) {
      injected = true;
      authorizedAtMs = Date.now() + 10;
      const receipt = await enqueueAbilityResearchJob(db, {
        userId: owner.id,
        abilityCode: "all",
        assistantDecision: {
          decisionId: randomUUID(),
          authorizedAtMs,
          triggerRevision: "a".repeat(64),
          evidenceRevision: "b".repeat(64),
          goalRevisions: []
        }
      });
      assert.ok(receipt);
      jobId = receipt.jobId;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return originalFindFirst(args);
  };
  let summary;
  try {
    summary = await processModelFitJobs(db, {
      batchSize: 1,
      jobConcurrency: 1,
      runResearch: async (_db, input) => {
        observedAsOfMs = input.asOfMs;
        if (authorizedAtMs > input.asOfMs) throw new Error("ASSISTANT_RESEARCH_STALE");
        return { usable: false, reason: "queue_time_test" };
      }
    });
  } finally {
    modelFitJob.findFirst = originalFindFirst;
  }
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: jobId } });
  assert.ok(observedAsOfMs >= authorizedAtMs);
  assert.equal(summary.completed, 1);
  assert.equal(summary.skipped, 0);
  assert.equal(stored.status, "DONE");
  assert.equal(stored.lastError, null);
});

test("a fit timeout aborts the C17 control and retains FIT_TIMEOUT persistence", async () => {
  const { userId, habitIds } = await ownerWithHabits(1);
  const receipt = await enqueue(userId, habitIds[0]!);
  assert.ok(receipt);
  let observedSignal: AbortSignal | undefined;
  let aborts = 0;
  let markNativeStarted!: () => void;
  const nativeStarted = new Promise<void>((resolve) => { markNativeStarted = resolve; });
  const native = {
    engineVersion: "queue-timeout-test",
    prepare: async (_observations: unknown, _prior: unknown, _options: unknown, control: { signal?: AbortSignal }) => {
      observedSignal = control.signal;
      return new Promise<never>((_resolve, reject) => {
        const onAbort = () => {
          aborts++;
          reject(new Error("NATIVE_CANCELLED"));
        };
        if (control.signal?.aborted) onAbort();
        else control.signal?.addEventListener("abort", onAbort, { once: true });
        markNativeStarted();
      });
    }
  };
  const running = processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    fitTimeoutMs: 50,
    habitFitRuntime: {
      native: native as any,
      control: { timeoutMs: 60_000, maxThreads: 1, memoryBudgetMb: 128 }
    }
  });
  let startupTimer: NodeJS.Timeout | undefined;
  await Promise.race([
    nativeStarted,
    new Promise<never>((_resolve, reject) => {
      startupTimer = setTimeout(() => reject(new Error("C17_CONTROL_NOT_REACHED")), 1000);
    })
  ]).finally(() => clearTimeout(startupTimer));
  const summary = await running;
  const stored = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(aborts, 1);
  assert.equal(observedSignal?.aborted, true);
  assert.equal(summary.failed, 1);
  assert.equal(stored.status, "PENDING");
  assert.equal(stored.lastError, "FIT_TIMEOUT");
});
