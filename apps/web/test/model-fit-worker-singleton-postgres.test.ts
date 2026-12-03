import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getDb } from "../src/server/db";
import { enqueueHabitFitCheck, processModelFitJobs } from "../src/server/model-fit-queue";
import { acquireModelFitWorkerSingleton } from "../src/server/model-fit-worker-singleton";
import { runNativeJsonLine } from "../src/server/native/native-process";

const isolated = new URL(process.env.DATABASE_URL ?? "");
assert.equal(isolated.hostname, "127.0.0.1");
assert.equal(isolated.pathname, "/postgres");
assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
assert.ok(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT);

test("one database admits one worker and releases its lock with the owned connection", async () => {
  const first = await acquireModelFitWorkerSingleton(process.env.DATABASE_URL!);
  assert.ok(first);
  const second = await acquireModelFitWorkerSingleton(process.env.DATABASE_URL!);
  assert.equal(second, null);
  await first.release();
  await first.release();
  const third = await acquireModelFitWorkerSingleton(process.env.DATABASE_URL!);
  assert.ok(third);
  await third.release();
});

test("the real CLI rejects a duplicate loop and reaps its database ownership on stop", { timeout: 20_000 }, async () => {
  const webRoot = resolve(import.meta.dirname, "..");
  const env = { ...process.env, HABIT_FIT_ENGINE: "ts", WORKER_ENABLED: "true" };
  const first = spawn(process.execPath, [
    "--import", "tsx", "scripts/run-model-fit-jobs.ts", "--loop", "--interval-ms=60000", "--no-drift"
  ], { cwd: webRoot, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  first.stdin.on("error", () => undefined);
  let output = "";
  first.stdout.setEncoding("utf8");
  first.stderr.setEncoding("utf8");
  first.stdout.on("data", (chunk) => { output = (output + chunk).slice(-8000); });
  first.stderr.on("data", (chunk) => { output = (output + chunk).slice(-8000); });
  const closed = new Promise<number | null>((resolveClose) => first.once("close", resolveClose));
  let readyTimeout: NodeJS.Timeout | undefined;
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    first.stdout.on("data", () => {
      if (output.includes('"claimed":')) resolveReady();
    });
    readyTimeout = setTimeout(() => rejectReady(new Error(`worker did not become ready: ${output}`)), 10_000);
  });
  try {
    await ready;
    clearTimeout(readyTimeout);
    const duplicate = spawnSync(process.execPath, [
      "--import", "tsx", "scripts/run-model-fit-jobs.ts", "--no-drift"
    ], { cwd: webRoot, env, encoding: "utf8", windowsHide: true, timeout: 10_000 });
    assert.equal(duplicate.status, 0, duplicate.stderr);
    assert.equal(JSON.parse(duplicate.stdout).reason, "WORKER_ALREADY_RUNNING");
    first.stdin.end("stop\n");
    assert.equal(await closed, 0, output);
    const next = await acquireModelFitWorkerSingleton(process.env.DATABASE_URL!);
    assert.ok(next);
    await next.release();
  } finally {
    clearTimeout(readyTimeout);
    if (first.exitCode === null && first.signalCode === null) first.kill();
    if (first.exitCode === null && first.signalCode === null) await closed;
  }
});

test("losing the database singleton reaps active native work and leaves the next job unclaimed", {
  timeout: 20_000,
  skip: process.platform !== "win32" && "Windows Job Object acceptance"
}, async () => {
  const db = getDb();
  const scratch = process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!;
  const [identity] = await db.$queryRaw<{ directory: string }[]>`
    SELECT current_setting('data_directory') AS directory`;
  assert.equal(resolve(identity!.directory), resolve(scratch, "data"));
  const directory = mkdtempSync(join(scratch, "worker-lock-"));
  const marker = join(directory, "native-tree.json");
  const user = await db.user.create({ data: {}, select: { id: true } });
  const lock = await acquireModelFitWorkerSingleton(isolated.href);
  const stop = new AbortController();
  let running: ReturnType<typeof processModelFitJobs> | undefined;
  try {
    assert.ok(lock);
    lock.onLost(() => stop.abort(new Error("WORKER_LOCK_LOST")));
    const jobs = [];
    for (const title of ["first", "second"]) {
      const habit = await db.habit.create({
        data: { userId: user.id, title, action: "synthetic Worker ownership fixture" }, select: { id: true }
      });
      const job = await enqueueHabitFitCheck(db, {
        userId: user.id, habitId: habit.id, source: "new_evidence",
        scope: "lock-loss-test", priority: title === "first" ? 100 : 99
      });
      assert.ok(job);
      jobs.push({ ...job, habitId: habit.id });
    }
    const [first, second] = jobs;
    let nativeOutcome: string | undefined;
    running = processModelFitJobs(db, {
      batchSize: 2, jobConcurrency: 1, signal: stop.signal, fitTimeoutMs: 12_000,
      runFit: async (_db, input, fence) => {
        assert.equal(input.habitId, first!.habitId);
        try {
          await runNativeJsonLine({
            binaryPath: process.execPath,
            args: [resolve(import.meta.dirname, "native-process-child.mjs"), "tree", marker],
            expectedSha256: createHash("sha256").update(readFileSync(process.execPath)).digest("hex"),
            expectedEngineVersion: "test-engine-v1",
            protocolVersion: 1, schemaVersion: null,
            requestText: JSON.stringify({ protocolVersion: 1, requestId: 1, operation: "fit", request: {} }),
            control: { timeoutMs: 10_000, maxThreads: 1, memoryBudgetMb: 192, signal: fence?.signal }
          });
        } catch (error) {
          nativeOutcome = (error as { code?: string }).code;
          throw error;
        }
        throw new Error("fixture unexpectedly completed");
      }
    });
    const deadline = Date.now() + 5_000;
    while (!existsSync(marker) && Date.now() < deadline) await delay(20);
    assert.ok(existsSync(marker));
    const tree = JSON.parse(readFileSync(marker, "utf8")) as { parent: number; child: number };
    const sessions = await db.$queryRaw<{ pid: number }[]>`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND application_name = 'stepmark-model-fit-worker'`;
    assert.equal(sessions.length, 1);
    const [terminated] = await db.$queryRaw<{ stopped: boolean }[]>`
      SELECT pg_terminate_backend(${sessions[0]!.pid}::int) AS stopped`;
    assert.equal(terminated?.stopped, true);
    await running;
    assert.equal(nativeOutcome, "NATIVE_CANCELLED");
    assert.equal(stop.signal.reason.message, "WORKER_LOCK_LOST");
    for (const pid of [tree.parent, tree.child]) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    const queue = await db.modelFitJob.findMany({ where: { id: { in: [first!.jobId, second!.jobId] } } });
    assert.equal(queue.length, 2);
    assert.ok(queue.every((row) => row.status === "PENDING" && row.attempts === 0 &&
      row.leaseToken === null && row.result === null));
    const successor = await acquireModelFitWorkerSingleton(isolated.href);
    assert.ok(successor);
    try {
      const resumed = await processModelFitJobs(db, {
        batchSize: 2, runFit: async () => ({ recovered: true }) as never
      });
      assert.equal(resumed.completed, 2);
    } finally {
      await successor.release();
    }
  } finally {
    stop.abort(new Error("WORKER_STOPPED"));
    await running?.catch(() => undefined);
    await lock?.release();
    await db.user.deleteMany({ where: { id: user.id } });
    await db.$disconnect();
  }
});
