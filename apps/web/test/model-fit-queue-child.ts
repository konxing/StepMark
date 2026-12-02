import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { processModelFitJobs } from "../src/server/model-fit-queue";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL required");
const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString, max: 6, connectionTimeoutMillis: 3000 })
});

async function main() {
  const summary = await processModelFitJobs(db, {
    batchSize: 3,
    jobConcurrency: 2,
    runFit: async (_db, input) => {
      const startedAt = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 100));
      return {
        source: "worker_test",
        habitId: input.habitId,
        workerPid: process.pid,
        startedAt,
        finishedAt: Date.now()
      } as any;
    }
  });
  process.stdout.write(JSON.stringify({ pid: process.pid, summary }) + "\n");
}

main().finally(() => db.$disconnect());
