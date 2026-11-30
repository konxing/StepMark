import test from "node:test";
import assert from "node:assert/strict";
import { readWorkerConfig } from "../src/server/model-fit-worker-config";

test("worker defaults keep a compute unit free and stay low-resource", () => {
  const config = readWorkerConfig({}, 8);
  assert.equal(config.enabled, true);
  assert.equal(config.jobConcurrency, 3);
  assert.equal(config.computeThreads, 1);
  assert.equal(config.maxQueueDepth, 200);
  assert.equal(config.fitTimeoutMs, 120_000);
  assert.equal(config.memoryBudgetMb, 512);
  // Even a generous request cannot claim every core.
  assert.equal(readWorkerConfig({ COMPUTE_THREADS: "16" }, 4).computeThreads, 3);
  assert.equal(readWorkerConfig({ COMPUTE_THREADS: "4" }, 1).computeThreads, 1);
});

test("worker settings clamp and honor an explicit disable", () => {
  const config = readWorkerConfig(
    {
      WORKER_ENABLED: "false",
      JOB_CONCURRENCY: "99",
      MAX_QUEUE_DEPTH: "0",
      FIT_TIMEOUT_MS: "1",
      MEMORY_BUDGET_MB: "abc"
    },
    8
  );
  assert.equal(config.enabled, false);
  assert.equal(config.jobConcurrency, 5);
  assert.equal(config.maxQueueDepth, 1);
  assert.equal(config.fitTimeoutMs, 1_000);
  assert.equal(config.memoryBudgetMb, 512);
});
