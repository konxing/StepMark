import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { acquireModelFitWorkerSingleton } from "../src/server/model-fit-worker-singleton";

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
