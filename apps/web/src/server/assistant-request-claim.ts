import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";

type ClaimDb = Pick<Prisma.TransactionClient, "$queryRaw" | "$executeRaw">;
const REQUEST_RETENTION_MS = 30 * 86_400_000;
const PRUNE_INTERVAL_MS = 5 * 60_000;
const PRUNE_BATCH_SIZE = 512;
let nextPruneAt = 0;

function claimKey(ownerId: string, requestId: string) {
  return createHash("sha256").update(`assistant-decision-request:${ownerId}:${requestId}`).digest("hex");
}

export async function hasAssistantRequestAttempt(
  db: Pick<Prisma.TransactionClient, "rateLimitBucket">, ownerId: string, requestId: string
): Promise<boolean> {
  const keys = [...new Set([claimKey(ownerId.toLowerCase(), requestId.toLowerCase()), claimKey(ownerId, requestId)])];
  return Boolean(await db.rateLimitBucket.findFirst({
    where: { key: { in: keys }, expiresAt: { gt: new Date() } },
    select: { key: true }
  }));
}

async function pruneExpiredWindowsBuckets(db: ClaimDb, now: Date) {
  if (process.platform !== "win32" || now.getTime() < nextPruneAt) return;
  nextPruneAt = now.getTime() + PRUNE_INTERVAL_MS;
  // The local Windows release has no separate retention process. Bound each sweep
  // and skip rows owned by a concurrent admission or rate-limit update.
  await db.$executeRaw`
    WITH expired AS (
      SELECT "key" FROM "RateLimitBucket" WHERE "expiresAt" <= ${now}
      ORDER BY "expiresAt" LIMIT ${PRUNE_BATCH_SIZE} FOR UPDATE SKIP LOCKED
    )
    DELETE FROM "RateLimitBucket" AS bucket USING expired
    WHERE bucket."key" = expired."key" AND bucket."expiresAt" <= ${now}
  `.catch(() => {
    // Expiry is enforced by the claim itself. Cleanup can wait for the next sweep.
  });
}

/** Admit one paid attempt across Web processes without storing a chat or opening a long transaction. */
export async function claimAssistantRequest(db: ClaimDb, ownerId: string, requestId: string): Promise<boolean> {
  const key = claimKey(ownerId.toLowerCase(), requestId.toLowerCase());
  const legacyKey = claimKey(ownerId, requestId);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + REQUEST_RETENTION_MS);
  const claimed = await db.$queryRaw<{ key: string }[]>`
    INSERT INTO "RateLimitBucket" ("key", "hits", "expiresAt")
    SELECT ${key}, 1, ${expiresAt}
    WHERE NOT EXISTS (
      SELECT 1 FROM "RateLimitBucket"
      WHERE "key" = ${legacyKey} AND "key" <> ${key} AND "expiresAt" > ${now}
    )
    ON CONFLICT ("key") DO UPDATE
      SET "hits" = 1, "expiresAt" = EXCLUDED."expiresAt"
      WHERE "RateLimitBucket"."expiresAt" <= ${now}
    RETURNING "key"
  `;
  if (claimed.length !== 1) return false;
  await pruneExpiredWindowsBuckets(db, now);
  return true;
}
