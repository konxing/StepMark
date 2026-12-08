import { config as loadEnvironment } from "dotenv";
import { createInterface } from "node:readline";
import { resolveOperatorPath, resolveRuntimePaths } from "@stepmark/core/node/runtime-paths";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  enqueueAbilityResearchCheck,
  enqueueHabitDriftChecks,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import type { AbilityResearchRuntime } from "../src/server/ability-research-service";
import { createResearchRunner } from "../src/server/research/research-runner";
import {
  applyWindowsWorkerResourceLimits, readWorkerConfig, type WorkerConfig
} from "../src/server/model-fit-worker-config";
import { runtimeResourceSnapshot } from "./runtime-resource-snapshot.mjs";
import { periodicMaintenance } from "./model-fit-worker-maintenance.mjs";
import { createRetentionPool, pruneExpired } from "./prune-expired.mjs";
import {
  acquireModelFitWorkerSingleton,
  type ModelFitWorkerSingleton
} from "../src/server/model-fit-worker-singleton";
import { isAiProviderConfigured } from "../src/server/ai-gateway";
import { withAiAdmission } from "../src/server/ai-admission";
import { enqueuePendingHabitAnnotations } from "../src/server/habit-reflection-jobs";
import { admitConversationAnalysis } from "../src/server/assistant-conversation";
import { admitDeferredAbilityGrowth } from "../src/server/ability-growth-enqueue";
import { admitDeferredNaturalAbilityAssessments } from "../src/server/ability-assessment-enqueue";
import { proposeAiResearchPlan } from "../src/server/research/research-ai-planner";
import { resolveHabitPredictions } from "../src/server/prediction-record-service";
import { readPinnedResearchAdapter } from "../src/server/native/research-runtime";
import { readHabitFitRuntime } from "../src/server/native/habit-fit-runtime";
import type { HabitFitRuntime } from "../src/server/habit-model-fit-service";

/**
 * Server-only bounded worker. Run from the trusted scheduler, never from an HTTP
 * request. Claims <=3 jobs per invocation, enforces per-user daily limits and
 * leaves fit/validation decisions to the shared service.
 */
const paths = resolveRuntimePaths(import.meta.url);
loadEnvironment({
  path: process.env.DOTENV_CONFIG_PATH
    ? resolveOperatorPath(paths.root, process.env.DOTENV_CONFIG_PATH)
    : paths.envFiles,
  quiet: true
});
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL required");
const db = new PrismaClient({
  adapter: new PrismaPg({
    connectionString, max: 2, connectionTimeoutMillis: 3000, idleTimeoutMillis: 20_000,
    application_name: "stepmark-model-fit-pool"
  })
});
let habitFitRuntime: HabitFitRuntime | undefined;
let workerSingleton: ModelFitWorkerSingleton | undefined;
let retentionPool: ReturnType<typeof createRetentionPool> | undefined;
const workerAbort = new AbortController();

function createConfiguredResearchRunner(config: WorkerConfig) {
  let native: ReturnType<typeof readPinnedResearchAdapter>;
  try {
    native = readPinnedResearchAdapter(paths);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "NATIVE_BINARY_UNAVAILABLE") throw error;
    // Missing research configuration only fails research jobs.
    return async (): Promise<never> => { throw error; };
  }
  const runtime: AbilityResearchRuntime = {
    native,
    control: {
      timeoutMs: config.fitTimeoutMs,
      maxThreads: config.computeThreads,
      memoryBudgetMb: config.memoryBudgetMb
    },
    ...(isAiProviderConfigured("habit") ? { planner: (input, signal) =>
      withAiAdmission(db, "background", signal, (admission) => proposeAiResearchPlan(input, signal, admission)) } : {})
  };
  return createResearchRunner(runtime);
}

async function main() {
  const requestedConfig = readWorkerConfig();
  const windowsConfig = process.platform === "win32" ? applyWindowsWorkerResourceLimits(requestedConfig) : null;
  const config = windowsConfig ?? requestedConfig;
  if (!config.enabled) {
    process.stdout.write(JSON.stringify({ enabled: false, skipped: true }) + "\n");
    return;
  }
  const loop = process.argv.includes("--loop");
  const intervalArgument = process.argv.find((value) => value.startsWith("--interval-ms="));
  const intervalMs = intervalArgument === undefined ? 5_000 : Number(intervalArgument.slice("--interval-ms=".length));
  if ((!loop && intervalArgument !== undefined) || !Number.isSafeInteger(intervalMs) || intervalMs < 10 || intervalMs > 60_000) {
    throw new Error("WORKER_LOOP_INTERVAL_INVALID");
  }
  workerSingleton = await acquireModelFitWorkerSingleton(connectionString);
  if (!workerSingleton) {
    process.stdout.write(JSON.stringify({ enabled: true, skipped: true, reason: "WORKER_ALREADY_RUNNING" }) + "\n");
    return;
  }
  let stopping = false;
  let wakeUp: (() => void) | undefined;
  const stopWithReason = (reason: string) => {
    stopping = true;
    workerAbort.abort(new Error(reason));
    wakeUp?.();
  };
  const stop = () => stopWithReason("WORKER_STOPPED");
  workerSingleton.onLost(() => {
    process.exitCode = 1;
    process.stderr.write("Model fit worker lost its database lock\n");
    stopWithReason("WORKER_LOCK_LOST");
  });
  if (stopping) return;
  const fitRuntime = readHabitFitRuntime(config, paths);
  habitFitRuntime = fitRuntime && {
    ...fitRuntime,
    control: { ...fitRuntime.control, signal: workerAbort.signal }
  };
  const runResearch = createConfiguredResearchRunner(config);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, stop);
  }
  const control = loop ? createInterface({ input: process.stdin }) : undefined;
  control?.on("line", (line) => {
    if (line.trim() === "stop") stop();
  });
  control?.on("close", stop);
  const withDrift = !process.argv.includes("--no-drift");
  const runRetentionWhenDue = loop && process.argv.includes("--retention")
    ? periodicMaintenance({
        intervalMs: 24 * 60 * 60 * 1000,
        retryMs: 15 * 60 * 1000,
        run: async () => {
          retentionPool ??= createRetentionPool(connectionString);
          const counts = await pruneExpired(retentionPool);
          process.stdout.write(JSON.stringify({ job: "retention_cleanup", ...counts }) + "\n");
        },
        onError: () => process.stderr.write("Retention cleanup failed; retry in 15 minutes.\n")
      })
    : undefined;
  const ability = process.argv
    .find((value) => value.startsWith("--ability="))
    ?.slice("--ability=".length);
  const abilityUser = process.argv
    .find((value) => value.startsWith("--ability-user="))
    ?.slice("--ability-user=".length);
  try {
    if (loop && !stopping && process.argv.includes("--report-ready")) {
      process.stdout.write("STEPMARK_WORKER_READY 1\n");
    }
    let abilityQueued = false;
    if (!stopping && ability && abilityUser) {
      abilityQueued = await enqueueAbilityResearchCheck(db, {
        userId: abilityUser,
        abilityCode: ability
      });
    }
    let driftAfter: Awaited<ReturnType<typeof enqueueHabitDriftChecks>>["next"];
    const checkDriftWhenDue = periodicMaintenance({
      intervalMs: 15 * 60 * 1000,
      run: async () => {
        const page = await enqueueHabitDriftChecks(db, {
          limit: 10, after: driftAfter, runtime: habitFitRuntime, signal: workerAbort.signal,
          onHabitError: loop ? () => { process.stderr.write("Habit drift check failed; will retry next sweep.\n"); } : undefined
        });
        driftAfter = page.next;
        return page.queued;
      },
      onError: (error: unknown) => {
        if (workerAbort.signal.aborted) return;
        if (!loop) throw error;
        process.stderr.write("Habit drift check failed; will retry.\n");
      }
    });
    while (!stopping) {
      await admitConversationAnalysis(db, config.maxQueueDepth);
      const settled = await resolveHabitPredictions(db, { limit: 200 });
      if (stopping) break;
      await admitDeferredAbilityGrowth(db, config.maxQueueDepth);
      if (stopping) break;
      const assessmentsQueued = await admitDeferredNaturalAbilityAssessments(db, config.maxQueueDepth);
      if (stopping) break;
      const annotationsQueued = await enqueuePendingHabitAnnotations(db, config.maxQueueDepth, workerAbort.signal);
      if (stopping) break;
      const driftQueued = withDrift ? (await checkDriftWhenDue() ?? 0) : 0;
      if (stopping) break;
      const summary = await processModelFitJobs(db, {
        batchSize: config.batchSize,
        jobConcurrency: config.jobConcurrency,
        computeThreads: config.computeThreads,
        fitTimeoutMs: config.fitTimeoutMs,
        habitFitRuntime,
        signal: workerAbort.signal,
        shouldStop: () => stopping,
        runResearch
      });
      process.stdout.write(
        JSON.stringify({
          config: {
            batchSize: config.batchSize,
            jobConcurrency: config.jobConcurrency,
            computeThreads: config.computeThreads,
            maxQueueDepth: config.maxQueueDepth,
            fitTimeoutMs: config.fitTimeoutMs,
            memoryBudgetMb: config.memoryBudgetMb,
            habitEngine: config.habitEngine,
            ...(windowsConfig ? {
              computeThreadLimit: windowsConfig.computeThreadLimit,
              nativeCommitLimitMb: windowsConfig.nativeCommitLimitMb
            } : {})
          },
          driftQueued,
          abilityQueued,
          settled,
          annotationsQueued,
          assessmentsQueued,
          ...summary,
          ...(process.env.STEPMARK_RESOURCE_DIAGNOSTICS === "1" ? { resources: runtimeResourceSnapshot() } : {})
        }) + "\n"
      );
      if (!stopping) await runRetentionWhenDue?.();
      if (loop && !stopping) {
        await new Promise<void>((resolveWait) => {
          const timer = setTimeout(() => {
            wakeUp = undefined;
            resolveWait();
          }, intervalMs);
          wakeUp = () => {
            clearTimeout(timer);
            wakeUp = undefined;
            resolveWait();
          };
        });
      }
      if (!loop) break;
    }
  } finally {
    control?.close();
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.off(signal, stop);
    }
    process.stdin.pause();
  }
}

main()
  .catch(() => {
    process.stderr.write("Model fit worker failed\n");
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await habitFitRuntime?.native.close?.();
    } finally {
      try {
        await workerSingleton?.release();
      } finally {
        try {
          await retentionPool?.end();
        } finally {
          // Conversation services may lazily create the shared application
          // client in this Worker process as well as the bounded job client.
          const sharedDb = (globalThis as { stepmarkPrisma?: PrismaClient }).stepmarkPrisma;
          try {
            if (sharedDb && sharedDb !== db) await sharedDb.$disconnect();
          } finally {
            await db.$disconnect();
          }
        }
      }
    }
  });
