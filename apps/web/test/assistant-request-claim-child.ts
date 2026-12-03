import assert from "node:assert/strict";
import { claimAssistantRequest } from "../src/server/assistant-request-claim";
import { getDb } from "../src/server/db";

async function main() {
  assert.ok(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT);
  const target = new URL(process.env.DATABASE_URL ?? "");
  assert.equal(target.hostname, "127.0.0.1");
  assert.equal(target.pathname, "/postgres");
  assert.equal(process.env.DIRECT_URL, process.env.DATABASE_URL);
  const [ownerId, requestId] = process.argv.slice(2);
  assert.ok(ownerId && requestId);
  const db = getDb();
  try {
    process.stdout.write(await claimAssistantRequest(db, ownerId, requestId) ? "claimed\n" : "duplicate\n");
  } finally {
    await db.$disconnect();
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "CLAIM_TEST_FAILED"}\n`);
  process.exitCode = 1;
});
