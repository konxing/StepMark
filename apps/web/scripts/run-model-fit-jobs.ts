import "dotenv/config";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  enqueueAbilityResearchCheck,
  enqueueHabitDriftChecks,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import type { AbilityResearchRuntime } from "../src/server/ability-research-service";
import { createResearchRunner } from "../src/server/research/research-runner";
import { readWorkerConfig, type WorkerConfig } from "../src/server/model-fit-worker-config";
import { isAiProviderConfigured } from "../src/server/ai-gateway";
import { proposeAiResearchPlan } from "../src/server/research/research-ai-planner";
import { resolveHabitPredictions } from "../src/server/prediction-record-service";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { readHabitFitRuntime } from "../src/server/native/habit-fit-runtime";
import type { HabitFitRuntime } from "../src/server/habit-model-fit-service";

/**
 * Server-only bounded worker. Run from the trusted scheduler, never from an HTTP
 * request. Claims <=3 jobs per invocation, enforces per-user daily limits and
 * leaves fit/validation decisions to the shared service.
 */
const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL required");
const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString, max: 2, connectionTimeoutMillis: 3000 })
});
let habitFitRuntime: HabitFitRuntime | undefined;

function readResearchRuntime(config: WorkerConfig): AbilityResearchRuntime {
  const binaryPath = process.env.RESEARCH_NATIVE_BINARY
    ? resolve(process.env.RESEARCH_NATIVE_BINARY)
    : resolve(
        import.meta.dirname,
        `../../../packages/core/native-research/target/release/stepmark-research-engine${process.platform === "win32" ? ".exe" : ""}`
      );
  // The approved local release is pinned; another binary requires an explicit hash.
  const expectedSha256 = process.env.RESEARCH_NATIVE_SHA256 ??
    "ddea94a3022dbd53e88474d2ddc470220004b7bab5b5115fb828d1789fcf8042";
  if (!/^[0-9a-f]{64}$/u.test(expectedSha256)) throw new Error("NATIVE_BINARY_UNAVAILABLE");
  return {
    native: new RustResearchAdapter({ binaryPath, expectedSha256, expectedEngineVersion: "0.1.0" }),
    control: {
      timeoutMs: config.fitTimeoutMs,
      maxThreads: config.computeThreads,
      memoryBudgetMb: config.memoryBudgetMb
    },
    ...(isAiProviderConfigured("habit") ? { planner: proposeAiResearchPlan } : {})
  };
}

async function main() {
  const config = readWorkerConfig();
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
  habitFitRuntime = readHabitFitRuntime(config);
  const researchRuntime = readResearchRuntime(config);
  const runResearch = createResearchRunner(researchRuntime);
  let stopping = false;
  let wakeUp: (() => void) | undefined;
  const stop = () => {
    stopping = true;
    wakeUp?.();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, stop);
  }
  const control = loop ? createInterface({ input: process.stdin }) : undefined;
  control?.on("line", (line) => {
    if (line.trim() === "stop") stop();
  });
  control?.on("close", stop);
  const withDrift = !process.argv.includes("--no-drift");
  const ability = process.argv
    .find((value) => value.startsWith("--ability="))
    ?.slice("--ability=".length);
  const abilityUser = process.argv
    .find((value) => value.startsWith("--ability-user="))
    ?.slice("--ability-user=".length);
  try {
    let abilityQueued = false;
    if (ability && abilityUser) {
      abilityQueued = await enqueueAbilityResearchCheck(db, {
        userId: abilityUser,
        abilityCode: ability
      });
    }
    const driftQueued = !stopping && withDrift
      ? await enqueueHabitDriftChecks(db, { runtime: habitFitRuntime })
      : 0;
    do {
      const settled = await resolveHabitPredictions(db, { limit: 200 });
      const summary = await processModelFitJobs(db, {
        batchSize: config.batchSize,
        jobConcurrency: config.jobConcurrency,
        computeThreads: config.computeThreads,
        fitTimeoutMs: config.fitTimeoutMs,
        habitFitRuntime,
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
            habitEngine: config.habitEngine
          },
          driftQueued,
          abilityQueued,
          settled,
          ...summary
        }) + "\n"
      );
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
    } while (loop && !stopping);
  } finally {
    control?.close();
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
      await db.$disconnect();
    }
  });
