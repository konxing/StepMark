import { availableParallelism } from "node:os";

export type WorkerConfig = {
  enabled: boolean;
  batchSize: number;
  jobConcurrency: number;
  computeThreads: number;
  maxQueueDepth: number;
  fitTimeoutMs: number;
  memoryBudgetMb: number;
  habitEngine: "c17" | "ts";
};

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;

/**
 * Single-machine worker budget. Defaults stay small so chat and the database keep
 * a compute unit: `computeThreads` never exceeds `min(8, max(1, CPUs - 1))`. Numeric
 * computation currently runs on the Node thread, so this is a budget contract to
 * be honored by native/worker-thread engines rather than enforced isolation.
 */
export function readWorkerConfig(
  env: Record<string, string | undefined> = process.env,
  cpus = availableParallelism()
): WorkerConfig {
  const usable = Math.max(1, cpus - 1);
  const enabled = (env.WORKER_ENABLED ?? "true").toLowerCase() !== "false";
  const habitEngine = env.HABIT_FIT_ENGINE ?? "c17";
  if (habitEngine !== "c17" && habitEngine !== "ts") throw new Error("WORKER_ENGINE_UNSUPPORTED");
  return {
    enabled,
    batchSize: clamp(Number(env.BATCH_SIZE ?? 3), 1, 100, 3),
    jobConcurrency: clamp(Number(env.JOB_CONCURRENCY ?? 1), 1, 5, 1),
    computeThreads: clamp(Number(env.COMPUTE_THREADS ?? 1), 1, Math.min(8, usable), 1),
    maxQueueDepth: clamp(Number(env.MAX_QUEUE_DEPTH ?? 200), 1, 100_000, 200),
    fitTimeoutMs: clamp(Number(env.FIT_TIMEOUT_MS ?? 120_000), 1_000, 600_000, 120_000),
    memoryBudgetMb: clamp(Number(env.MEMORY_BUDGET_MB ?? 512), 64, 65_536, 512),
    habitEngine
  };
}

/** One DB-owned Windows Worker shares its native budget with its reusable C17 session. */
export function applyWindowsWorkerResourceLimits(config: WorkerConfig, cpus = availableParallelism()) {
  const computeThreadLimit = Math.min(8, Math.max(1, cpus - 1));
  const nativeCommitLimitMb = 1024;
  const memoryBudgetMb = Math.min(config.memoryBudgetMb, nativeCommitLimitMb / 2);
  const idleSessionSlots = config.habitEngine === "c17" ? 1 : 0;
  const jobConcurrency = Math.min(config.jobConcurrency, computeThreadLimit,
    Math.floor(nativeCommitLimitMb / memoryBudgetMb) - idleSessionSlots);
  const computeThreads = Math.min(config.computeThreads, Math.floor(computeThreadLimit / jobConcurrency));
  return { ...config, jobConcurrency, computeThreads, memoryBudgetMb, computeThreadLimit, nativeCommitLimitMb };
}
