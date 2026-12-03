import test from "node:test";
import assert from "node:assert/strict";
import { applyWindowsWorkerResourceLimits, readWorkerConfig } from "../src/server/model-fit-worker-config";

test("worker defaults keep a compute unit free and stay low-resource", () => {
  const config = readWorkerConfig({}, 8);
  assert.equal(config.enabled, true);
  assert.equal(config.batchSize, 3);
  assert.equal(config.jobConcurrency, 1);
  assert.equal(config.computeThreads, 1);
  assert.equal(config.maxQueueDepth, 200);
  assert.equal(config.fitTimeoutMs, 120_000);
  assert.equal(config.memoryBudgetMb, 512);
  assert.equal(config.habitEngine, "c17");
  // Even a generous request cannot claim every core.
  assert.equal(readWorkerConfig({ COMPUTE_THREADS: "16" }, 4).computeThreads, 3);
  assert.equal(readWorkerConfig({ COMPUTE_THREADS: "99" }, 64).computeThreads, 8);
  assert.equal(readWorkerConfig({ COMPUTE_THREADS: "4" }, 1).computeThreads, 1);
});

test("worker settings clamp and honor an explicit disable", () => {
  const config = readWorkerConfig(
    {
      WORKER_ENABLED: "false",
      JOB_CONCURRENCY: "99",
      BATCH_SIZE: "0",
      MAX_QUEUE_DEPTH: "0",
      FIT_TIMEOUT_MS: "1",
      MEMORY_BUDGET_MB: "abc"
    },
    8
  );
  assert.equal(config.enabled, false);
  assert.equal(config.jobConcurrency, 5);
  assert.equal(config.batchSize, 1);
  assert.equal(config.maxQueueDepth, 1);
  assert.equal(config.fitTimeoutMs, 1_000);
  assert.equal(config.memoryBudgetMb, 512);
});

test("native engine rollback is explicit and unknown engines fail closed", () => {
  assert.equal(readWorkerConfig({ HABIT_FIT_ENGINE: "ts" }, 8).habitEngine, "ts");
  assert.equal(readWorkerConfig({ HABIT_FIT_ENGINE: "c17" }, 8).habitEngine, "c17");
  assert.throws(
    () => readWorkerConfig({ HABIT_FIT_ENGINE: "misspelled" }, 8),
    /WORKER_ENGINE_UNSUPPORTED/
  );
});

test("Windows applies a shared thread and commit limit with room for an idle native session", () => {
  const requested = readWorkerConfig({ JOB_CONCURRENCY: "5", COMPUTE_THREADS: "8", MEMORY_BUDGET_MB: "256" }, 9);
  const config = applyWindowsWorkerResourceLimits(requested, 9);
  assert.equal(config.jobConcurrency, 3);
  assert.equal(config.computeThreads, 2);
  assert.ok(config.jobConcurrency * config.computeThreads <= config.computeThreadLimit);
  assert.equal((config.jobConcurrency + 1) * config.memoryBudgetMb, config.nativeCommitLimitMb);
});
