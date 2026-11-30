import { availableParallelism } from "node:os";

export type WorkerConfig = {
  enabled: boolean;
  jobConcurrency: number;
  computeThreads: number;
  maxQueueDepth: number;
  fitTimeoutMs: number;
  memoryBudgetMb: number;
};

const clamp = (value: number, min: number, max: number, fallback: number) =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, Math.trunc(value))) : fallback;

/**
 * Single-machine worker budget. Defaults stay small so chat and the database keep
 * a compute unit: `computeThreads` never exceeds `max(1, CPUs - 1)`. Numeric
 * computation currently runs on the Node thread, so this is a budget contract to
 * be honored by native/worker-thread engines rather than enforced isolation.
 */
export function readWorkerConfig(
  env: Record<string, string | undefined> = process.env,
  cpus = availableParallelism()
): WorkerConfig {
  const usable = Math.max(1, cpus - 1);
  const enabled = (env.WORKER_ENABLED ?? "true").toLowerCase() !== "false";
  return {
    enabled,
    jobConcurrency: clamp(Number(env.JOB_CONCURRENCY ?? 3), 1, 5, 3),
    computeThreads: clamp(Number(env.COMPUTE_THREADS ?? 1), 1, usable, 1),
    maxQueueDepth: clamp(Number(env.MAX_QUEUE_DEPTH ?? 200), 1, 100_000, 200),
    fitTimeoutMs: clamp(Number(env.FIT_TIMEOUT_MS ?? 120_000), 1_000, 600_000, 120_000),
    memoryBudgetMb: clamp(Number(env.MEMORY_BUDGET_MB ?? 512), 64, 65_536, 512)
  };
}
