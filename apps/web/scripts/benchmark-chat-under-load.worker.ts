import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { assertIsolatedChatBenchmarkDatabase } from "./benchmark-chat-under-load.ts";
import { getDb } from "../src/server/db";
import { processModelFitJobs, type ProcessJobsSummary } from "../src/server/model-fit-queue";
import { readWorkerConfig } from "../src/server/model-fit-worker-config";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";

let stopping = false;
process.on("message", (message: unknown) => {
  if ((message as { type?: unknown })?.type === "stop") stopping = true;
});

function send(message: unknown): Promise<void> {
  if (!process.send || !process.connected) return Promise.reject(new Error("WORKER_IPC_CLOSED"));
  return new Promise((resolveSend, rejectSend) => {
    process.send!(message, (error) => (error ? rejectSend(error) : resolveSend()));
  });
}

function addTotals(totals: ProcessJobsSummary, summary: ProcessJobsSummary): void {
  totals.recovered += summary.recovered;
  totals.claimed += summary.claimed;
  totals.completed += summary.completed;
  totals.failed += summary.failed;
  totals.skipped += summary.skipped;
}

async function main() {
  assertIsolatedChatBenchmarkDatabase(process.env);
  const workerId = process.env.BENCHMARK_CHAT_WORKER_ID;
  const binaryPath = process.env.BENCHMARK_C17_BINARY;
  const expectedSha256 = process.env.BENCHMARK_C17_SHA256;
  if (!workerId || !binaryPath || !expectedSha256) throw new Error("WORKER_CONFIG_MISSING");
  const actualSha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  assert.equal(actualSha256, expectedSha256, "NATIVE_BINARY_HASH_MISMATCH");
  const config = readWorkerConfig();
  if (!config.enabled || config.habitEngine !== "c17") throw new Error("REAL_C17_WORKER_REQUIRED");
  const runtime = {
    native: new CHabitFitAdapter({ binaryPath, expectedSha256 }),
    control: {
      timeoutMs: config.fitTimeoutMs,
      maxThreads: config.computeThreads,
      memoryBudgetMb: config.memoryBudgetMb
    }
  };
  const db = getDb();
  const started = Number(process.hrtime.bigint()) / 1e6;
  const cpuBefore = process.resourceUsage();
  const totals: ProcessJobsSummary = {
    recovered: 0,
    claimed: 0,
    completed: 0,
    failed: 0,
    skipped: 0
  };
  let batches = 0;
  try {
    await db.$connect();
    await send({ type: "ready", workerId, pid: process.pid, actualSha256 });
    while (!stopping) {
      const summary = await processModelFitJobs(db, {
        batchSize: config.batchSize,
        jobConcurrency: config.jobConcurrency,
        computeThreads: config.computeThreads,
        fitTimeoutMs: config.fitTimeoutMs,
        habitFitRuntime: runtime,
        shouldStop: () => stopping
      });
      addTotals(totals, summary);
      batches++;
      await send({ type: "batch", workerId, pid: process.pid, summary, totals: { ...totals } });
      if (summary.claimed === 0 && summary.recovered === 0) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 10));
      }
    }
    const wallMs = Number(process.hrtime.bigint()) / 1e6 - started;
    const cpuAfter = process.resourceUsage();
    const userCpuSeconds = (cpuAfter.userCPUTime - cpuBefore.userCPUTime) / 1e6;
    const systemCpuSeconds = (cpuAfter.systemCPUTime - cpuBefore.systemCPUTime) / 1e6;
    const totalCpuSeconds = userCpuSeconds + systemCpuSeconds;
    await send({
      type: "final",
      workerId,
      pid: process.pid,
      totals,
      batches,
      wallMs,
      cpu: {
        userCpuSeconds,
        systemCpuSeconds,
        totalCpuSeconds,
        cpuUtilizationRatio: wallMs > 0 ? (totalCpuSeconds * 1000) / wallMs : null,
        lifetimeMaxRssMb: cpuAfter.maxRSS / 1024,
        scope: "one Node.js worker process; native children and PostgreSQL are excluded"
      }
    });
  } catch (error) {
    try {
      await send({
        type: "fatal",
        workerId,
        pid: process.pid,
        code: error instanceof Error ? error.message.slice(0, 120) : "WORKER_FAILED"
      });
    } catch {
      // Parent still observes the nonzero close and marks load evidence invalid.
    }
    process.exitCode = 1;
  } finally {
    await db.$disconnect();
    if (process.connected) process.disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
  if (process.connected) process.disconnect();
});
