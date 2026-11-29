import "dotenv/config";
import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import {
  enqueueAbilityResearchCheck,
  enqueueHabitDriftChecks,
  processModelFitJobs
} from "../src/server/model-fit-queue";
import { runAbilityVolatilityResearch } from "../src/server/ability-research-service";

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
  const driftQueued = withDrift ? await enqueueHabitDriftChecks(db) : 0;
  const summary = await processModelFitJobs(db, {
    runResearch: runAbilityVolatilityResearch
  });
  process.stdout.write(JSON.stringify({ driftQueued, abilityQueued, ...summary }) + "\n");
}

main()
  .catch(() => {
    process.stderr.write("Model fit worker failed\n");
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
