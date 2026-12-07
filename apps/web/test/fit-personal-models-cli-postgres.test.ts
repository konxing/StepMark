import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { habitFitEngineFixture } from "./fixtures/native-engines";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { getDb } from "../src/server/db";
import { enqueueHabitFitCheck } from "../src/server/model-fit-queue";

const db = getDb();

beforeEach(async () => {
  await db.modelFitJob.updateMany({
    where: { status: { in: ["PENDING", "CLAIMED"] } },
    data: {
      status: "CANCELLED",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: "fit_cli_test_isolation"
    }
  });
});

const appRoot = resolve(import.meta.dirname, "..");
const { manifestPath } = habitFitEngineFixture();

function runCli(userId: string, habitId: string, dryRun: boolean) {
  const run = spawnSync(process.execPath, [
    "--import",
    "tsx",
    "scripts/fit-personal-models.ts",
    `--userId=${userId}`,
    `--habitId=${habitId}`,
    ...(dryRun ? ["--dry-run"] : [])
  ], {
    cwd: appRoot,
    env: {
      ...process.env,
      HABIT_FIT_ENGINE: "c17",
      HABIT_FIT_NATIVE_MANIFEST: manifestPath
    },
    encoding: "utf8",
    timeout: 60_000,
    windowsHide: true
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  return JSON.parse(run.stdout) as Record<string, unknown>;
}

test("the personal-fit CLI shares real C17 service evaluation and persists only without dry-run", async () => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "CLI native fit", action: "exercise the shared service" },
    select: { id: true }
  });
  try {
    const start = Date.parse("2026-10-01T12:00:00Z");
    await db.habitReflection.createMany({
      data: Array.from({ length: 40 }, (_, index) => ({
        habitId: habit.id,
        initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
        observedAt: new Date(start + index * 86_400_000),
        createdAt: new Date(start + index * 86_400_000),
        timePrecision: "day",
        aiConsent: false
      }))
    });

    const dryRun = runCli(user.id, habit.id, true);
    assert.equal(dryRun.recorded, false);
    assert.ok((dryRun.nativeTraceCount as number) >= 2);
    assert.equal(await db.personalModelParameter.count({ where: { userId: user.id } }), 0);
    assert.equal(await db.modelValidationRun.count({ where: { userId: user.id } }), 0);
    assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 0);
    assert.equal(await db.modelFitProposal.count({ where: { userId: user.id } }), 0);

    const recorded = runCli(user.id, habit.id, false);
    assert.equal(recorded.recorded, true);
    assert.ok((recorded.nativeTraceCount as number) >= 2);
    assert.ok(await db.personalModelParameter.count({ where: { userId: user.id } }) > 0);
    assert.equal(await db.modelValidationRun.count({ where: { userId: user.id } }), 1);
    assert.equal(await db.predictionRecord.count({ where: { userId: user.id } }), 2);
  } finally {
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test("the production worker CLI executes and restarts a real C17 revision", async () => {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: { userId: user.id, title: "Worker CLI native fit", action: "exercise the production entry" },
    select: { id: true }
  });
  const runWorker = () => {
    const run = spawnSync(process.execPath, [
      "--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"
    ], {
      cwd: appRoot,
      env: {
        ...process.env,
        WORKER_ENABLED: "true",
        HABIT_FIT_ENGINE: "c17",
        HABIT_FIT_NATIVE_MANIFEST: manifestPath,
        BATCH_SIZE: "1",
        JOB_CONCURRENCY: "1",
        COMPUTE_THREADS: "1"
      },
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    return JSON.parse(run.stdout) as Record<string, unknown>;
  };
  try {
    const start = Date.parse("2026-10-01T12:00:00Z");
    await db.habitReflection.createMany({
      data: Array.from({ length: 40 }, (_, index) => ({
        habitId: habit.id,
        initiationLevel: [4, 3, 1, 2, 3, 4][index % 6],
        observedAt: new Date(start + index * 86_400_000),
        createdAt: new Date(start + index * 86_400_000),
        timePrecision: "day",
        aiConsent: false
      }))
    });
    const receipt = await enqueueHabitFitCheck(db, {
      userId: user.id,
      habitId: habit.id,
      source: "new_evidence",
      scope: "production-worker-cli",
      dayKey: "2026-12-01"
    });
    assert.ok(receipt);
    const first = runWorker();
    assert.equal(first.completed, 1, JSON.stringify(first));
    assert.equal(first.failed, 0);
    const firstDone = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
    assert.equal(firstDone.status, "DONE");
    assert.equal(firstDone.requestedRevision, 1);
    assert.equal(firstDone.engineVersion, "stepmark-habit-fit-c17-v1");
    assert.ok(firstDone.requestText && firstDone.responseText);

    const reopened = await enqueueHabitFitCheck(db, {
      userId: user.id,
      habitId: habit.id,
      source: "correction",
      scope: "production-worker-cli-restart",
      dayKey: "2026-12-01"
    });
    assert.equal(reopened?.status, "PENDING");
    const second = runWorker();
    assert.equal(second.completed, 1);
    assert.equal(second.failed, 0);
    const secondDone = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
    assert.equal(secondDone.status, "DONE");
    assert.equal(secondDone.requestedRevision, 2);
    assert.equal(secondDone.attempts, 1);
  } finally {
    await db.user.deleteMany({ where: { id: user.id } });
  }
});

test("the production worker loop stops on demand and can be restarted", { timeout: 30_000 }, async () => {
  const runUntilStopped = async () => {
    const child = spawn(process.execPath, [
      "--import", "tsx", "scripts/run-model-fit-jobs.ts",
      "--no-drift", "--loop", "--interval-ms=20"
    ], {
      cwd: appRoot,
      env: {
        ...process.env,
        WORKER_ENABLED: "true",
        HABIT_FIT_ENGINE: "c17",
        HABIT_FIT_NATIVE_MANIFEST: manifestPath,
        BATCH_SIZE: "1",
        JOB_CONCURRENCY: "1",
        COMPUTE_THREADS: "1"
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    child.stdin.on("error", () => {});
    let pending = "";
    let stderr = "";
    let summaries = 0;
    let stopSent = false;
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      pending += chunk;
      let newline = pending.indexOf("\n");
      while (newline >= 0) {
        const line = pending.slice(0, newline).trim();
        pending = pending.slice(newline + 1);
        if (line) {
          JSON.parse(line);
          summaries += 1;
          if (summaries === 2 && !stopSent) {
            stopSent = true;
            child.stdin.end("stop\n");
          }
        }
        newline = pending.indexOf("\n");
      }
    });
    try {
      const code = await new Promise<number | null>((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", resolveExit);
      });
      assert.equal(code, 0, stderr);
      assert.equal(stopSent, true, `expected two loop summaries, got ${summaries}: ${stderr}`);
      assert.equal(summaries, 2);
    } finally {
      if (child.exitCode === null) child.kill();
    }
  };

  await runUntilStopped();
  await runUntilStopped();
});

test("a loop startup failure exits even while stdin remains open", { timeout: 15_000 }, async () => {
  const child = spawn(process.execPath, [
    "--import", "tsx", "scripts/run-model-fit-jobs.ts",
    "--loop", "--ability=thinking", "--ability-user=00000000-0000-0000-0000-000000000001"
  ], {
    cwd: appRoot,
    env: {
      ...process.env,
      DATABASE_URL: "postgresql://stepmark@127.0.0.1:1/postgres?connect_timeout=1",
      DIRECT_URL: "postgresql://stepmark@127.0.0.1:1/postgres?connect_timeout=1",
      WORKER_ENABLED: "true",
      HABIT_FIT_ENGINE: "c17",
      HABIT_FIT_NATIVE_MANIFEST: manifestPath
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true
  });
  child.stdin.on("error", () => {});
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  let timer: NodeJS.Timeout | undefined;
  try {
    const exited = new Promise<number | null>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", resolveExit);
    });
    const expired = new Promise<"timeout">((resolveExpired) => {
      timer = setTimeout(() => resolveExpired("timeout"), 6_000);
    });
    const outcome = await Promise.race([exited, expired]);
    assert.equal(outcome, 1, `worker did not exit after startup failure: ${stderr}`);
    assert.match(stderr, /Model fit worker failed/);
  } finally {
    if (timer) clearTimeout(timer);
    if (child.exitCode === null) child.kill();
  }
});
