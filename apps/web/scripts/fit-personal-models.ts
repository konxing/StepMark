import { getDb } from "../src/server/db";
import { runHabitModelFit } from "../src/server/habit-model-fit-service";
import { readWorkerConfig } from "../src/server/model-fit-worker-config";
import { readHabitFitRuntime } from "../src/server/native/habit-fit-runtime";

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv
    .slice(2)
    .find((value) => value.startsWith(prefix))
    ?.slice(prefix.length);
}

async function main() {
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const userId = argument("userId");
  const habitId = argument("habitId");
  if (!userId || !uuid.test(userId) || !habitId || !uuid.test(habitId)) {
    throw new Error("Usage: fit-personal-models --userId=<uuid> --habitId=<uuid> [--dry-run]");
  }
  const dryRun = process.argv.includes("--dry-run");
  const db = getDb();
  const runtime = readHabitFitRuntime(readWorkerConfig());
  try {
    const result = await runHabitModelFit(
      db,
      { userId, habitId, persist: !dryRun },
      undefined,
      undefined,
      runtime
    );
    console.log(JSON.stringify({
      userId,
      habitId,
      ...result,
      recorded: !dryRun && result.scoredDays >= 8
    }, null, 2));
  } finally {
    try {
      await runtime?.native.close?.();
    } finally {
      await db.$disconnect();
    }
  }
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : "PERSONAL_MODEL_FIT_FAILED");
  process.exitCode = 1;
});
