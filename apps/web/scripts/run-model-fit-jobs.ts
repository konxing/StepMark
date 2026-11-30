import "dotenv/config";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  enqueueAbilityResearchCheck,
  enqueueHabitDriftChecks,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { runAbilityVolatilityResearch } from "../src/server/ability-research-service";
import { readWorkerConfig } from "../src/server/model-fit-worker-config";
import { resolveHabitPredictions } from "../src/server/prediction-record-service";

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

async function main() {
  const config = readWorkerConfig();
  if (!config.enabled) {
    process.stdout.write(JSON.stringify({ enabled: false, skipped: true }) + "\n");
    return;
  }
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      // Stop claiming new jobs; the current bounded batch is allowed to finish.
      stopping = true;
    });
  }
  const withDrift = !process.argv.includes("--no-drift");
  const ability = process.argv
    .find((value) => value.startsWith("--ability="))
    ?.slice("--ability=".length);
  const abilityUser = process.argv
    .find((value) => value.startsWith("--ability-user="))
    ?.slice("--ability-user=".length);
  let abilityQueued = false;
  if (ability && abilityUser) {
    abilityQueued = await enqueueAbilityResearchCheck(db, {
      userId: abilityUser,
      abilityCode: ability
    });
  }
  const driftQueued = !stopping && withDrift ? await enqueueHabitDriftChecks(db) : 0;
  const settled = await resolveHabitPredictions(db, { limit: 200 });
  const summary = await processModelFitJobs(db, {
    limit: config.jobConcurrency,
    maxQueueDepth: config.maxQueueDepth,
    fitTimeoutMs: config.fitTimeoutMs,
    shouldStop: () => stopping,
    runResearch: runAbilityVolatilityResearch
  });
  process.stdout.write(
    JSON.stringify({
      config: {
        jobConcurrency: config.jobConcurrency,
        computeThreads: config.computeThreads,
        maxQueueDepth: config.maxQueueDepth,
        fitTimeoutMs: config.fitTimeoutMs,
        memoryBudgetMb: config.memoryBudgetMb
      },
      driftQueued,
      abilityQueued,
      settled,
      ...summary
    }) + "\n"
  );
}

main()
  .catch(() => {
    process.stderr.write("Model fit worker failed\n");
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
