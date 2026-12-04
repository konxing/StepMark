import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@/generated/prisma/client";
import type { AiAdmission } from "./ai-gateway";

type AdmissionDb = Pick<PrismaClient, "$transaction">;
type Lane = "foreground" | "background";
const LEASE_MS = 60_000;
const DAY_MS = 86_400_000;
// Two-int advisory keys are in a different PostgreSQL namespace from
// the Worker singleton and queue's bigint locks.
const ADMISSION_NAMESPACE = 0x534d4149;

function limit(value: string | undefined, fallback: number, max: number) {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= max ? parsed : fallback;
}

export class AiCapacityError extends Error {
  constructor(readonly retryAfter: number, readonly code: "AI_CAPACITY_EXCEEDED" | "AI_DAILY_LIMIT") {
    super(code);
  }
}

export async function acquireAiAdmission(db: AdmissionDb, lane: Lane, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const totalLimit = limit(process.env.AI_MAX_CONCURRENT, 4, 32);
  const backgroundLimit = Math.min(limit(process.env.AI_MAX_BACKGROUND, 1, 16), Math.max(1, totalLimit - 1));
  const dailyLimit = limit(process.env.AI_MAX_CALLS_PER_DAY, 300, 100_000);
  const leaseKey = `ai-live-v1:${randomUUID()}`;
  // Bound locally by elapsed time from before the transaction. A Node/DB wall-clock
  // discrepancy cannot extend the granted slot or reject a fresh reservation.
  const reservedBy = performance.now() + LEASE_MS;
  const dailyKey = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SET LOCAL lock_timeout = '750ms'`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADMISSION_NAMESPACE}::int, 1)`;
    signal?.throwIfAborted();
    const [clock] = await tx.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
    const now = clock!.at;
    const [active] = await tx.$queryRaw<{ total: number; background: number }[]>`
      SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE "hits" = 2)::int AS background
      FROM "RateLimitBucket" WHERE "key" LIKE 'ai-live-v1:%' AND "expiresAt" > ${now}
    `;
    if (active!.total >= totalLimit || (lane === "background" && active!.background >= backgroundLimit)) {
      throw new AiCapacityError(2, "AI_CAPACITY_EXCEEDED");
    }
    const day = Math.floor(now.getTime() / DAY_MS);
    const dailyKey = `ai-day-v1:${day}`;
    const resetAt = new Date((day + 1) * DAY_MS);
    const bucket = await tx.rateLimitBucket.upsert({ where: { key: dailyKey },
      create: { key: dailyKey, hits: 1, expiresAt: resetAt }, update: { hits: { increment: 1 } }, select: { hits: true } });
    if (bucket.hits > dailyLimit) throw new AiCapacityError(Math.ceil((resetAt.getTime() - now.getTime()) / 1000), "AI_DAILY_LIMIT");
    const expiresAt = new Date(now.getTime() + LEASE_MS);
    await tx.rateLimitBucket.create({ data: { key: leaseKey, hits: lane === "background" ? 2 : 1, expiresAt } });
    return dailyKey;
  }).catch((error: unknown) => {
    if (error instanceof Error && /\b55P03\b|canceling statement due to lock timeout/u.test(error.message)) {
      throw new AiCapacityError(2, "AI_CAPACITY_EXCEEDED");
    }
    throw error;
  });
  let sent = false;
  let released = false;
  const admission: AiAdmission = {
    markSent(timeoutMs) {
      signal?.throwIfAborted();
      if (released || sent || performance.now() + timeoutMs >= reservedBy) throw new AiCapacityError(2, "AI_CAPACITY_EXCEEDED");
      sent = true;
    }
  };
  return { admission, async release() {
    if (released) return;
    released = true;
    await db.$transaction(async (tx) => {
      const removed = await tx.rateLimitBucket.deleteMany({ where: { key: leaseKey } });
      if (removed.count && !sent) await tx.rateLimitBucket.updateMany({
        where: { key: dailyKey, hits: { gt: 0 } }, data: { hits: { decrement: 1 } }
      });
    }).catch(() => { /* A lost database connection leaves a bounded lease. */ });
  } };
}

export async function withAiAdmission<T>(db: AdmissionDb, lane: Lane, signal: AbortSignal | undefined,
  run: (admission: AiAdmission) => Promise<T>): Promise<T> {
  const permit = await acquireAiAdmission(db, lane, signal);
  try { return await run(permit.admission); }
  finally { await permit.release(); }
}
