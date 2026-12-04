import { PrismaClient } from "../src/generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import { once } from "node:events";
import { processModelFitJobs } from "../src/server/model-fit-queue";

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error("DATABASE_URL required");
const db = new PrismaClient({
  adapter: new PrismaPg({ connectionString, max: 6, connectionTimeoutMillis: 3000 })
});

async function main() {
  await db.$queryRaw`SELECT 1`;
  await exchange("ready", "start");
  let first = true;
  const summary = await processModelFitJobs(db, {
    batchSize: 3,
    jobConcurrency: 1,
    runFit: async (_db, input) => {
      const startedAt = Date.now();
      if (first) {
        first = false;
        await exchange("working", "finish");
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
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

async function exchange(notification: string, instruction: string) {
  if (!process.send) throw new Error("worker fixture requires IPC");
  const message = once(process, "message");
  process.send(notification);
  if ((await message)[0] !== instruction) throw new Error("unexpected worker barrier message");
}

main().finally(async () => {
  if (process.connected) process.disconnect?.();
  await db.$disconnect();
});
