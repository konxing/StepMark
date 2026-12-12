import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { findJobHandler, type ClaimedJob, type JobCompletion, type JobLease, type JobRegistry } from "./contracts";

export const CLAIM_LEASE_MS = 10 * 60 * 1000;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60 * 1000;

export const clearedJobTrace = {
  claimExpiresAt: null,
  leaseToken: null,
  notBefore: null,
  cancelRequestedAt: null,
  lastError: null,
  result: Prisma.DbNull,
  requestText: null,
  responseText: null,
  requestHash: null,
  responseHash: null,
  evidenceRevisionHash: null,
  inputRevisionText: null,
  modelVersion: null,
  parameterVersion: null,
  engineVersion: null,
  engineSha256: null,
  protocolVersion: null,
  schemaVersion: null
} as const;

const jobSelection = {
  id: true,
  userId: true,
  subjectType: true,
  subjectId: true,
  jobType: true,
  modelCode: true,
  attempts: true,
  requestedRevision: true,
  cancelRequestedAt: true,
  consentScope: true,
  inputPayload: true,
  requestSource: true
} as const;

type ClaimResult =
  | { kind: "empty" }
  | { kind: "retry" }
  | { kind: "skipped"; claimed: number; skipped: number }
  | { kind: "claimed"; claim: ClaimedJob };

export async function recoverExpiredClaims(db: PrismaClient, now: Date) {
  return db.modelFitJob.updateMany({
    where: { status: "CLAIMED", claimExpiresAt: { lt: now } },
    data: { status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: now }
  });
}

export async function claimNextJob(
  db: PrismaClient,
  input: { now: () => Date; shouldStop: () => boolean; registry: JobRegistry }
): Promise<ClaimResult> {
  const selected = await db.modelFitJob.findFirst({
    where: {
      status: "PENDING",
      OR: [{ notBefore: null }, { notBefore: { lte: input.now() } }],
      user: { modelFitJobs: { none: { status: "CLAIMED" } } }
    },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
    select: jobSelection
  });
  if (!selected) return { kind: "empty" };
  return db.$transaction(async (tx): Promise<ClaimResult> => {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${selected.userId}::uuid FOR UPDATE`;
    if (input.shouldStop()) return { kind: "retry" };
    const job = await tx.modelFitJob.findFirst({
      where: {
        id: selected.id,
        status: "PENDING",
        attempts: selected.attempts,
        OR: [{ notBefore: null }, { notBefore: { lte: input.now() } }]
      },
      select: jobSelection
    });
    if (!job || input.shouldStop()) return { kind: "retry" };
    if (job.cancelRequestedAt) {
      const canceled = await tx.modelFitJob.updateMany({
        where: { id: job.id, status: "PENDING" },
        data: { status: "CANCELLED", notBefore: null, lastError: "cancelled_by_owner" }
      });
      return { kind: "skipped", claimed: 0, skipped: canceled.count };
    }
    const lease: JobLease = { id: job.id, status: "CLAIMED", attempts: job.attempts + 1, leaseToken: randomUUID() };
    const updated = await tx.modelFitJob.updateMany({
      where: { id: job.id, status: "PENDING", attempts: job.attempts },
      data: {
        status: "CLAIMED",
        claimExpiresAt: new Date(input.now().getTime() + CLAIM_LEASE_MS),
        leaseToken: lease.leaseToken,
        attempts: { increment: 1 }
      }
    });
    if (updated.count !== 1) return { kind: "retry" };
    const otherClaims = await tx.modelFitJob.count({
      where: { userId: job.userId, status: "CLAIMED", id: { not: job.id } }
    });
    if (otherClaims > 0) {
      await releaseJobBeforeRun(tx, lease, input.now());
      return { kind: "skipped", claimed: 1, skipped: 0 };
    }
    const quota = findJobHandler(input.registry, job)?.dailyLimit;
    if (quota) {
      const dayStart = input.now();
      dayStart.setUTCHours(0, 0, 0, 0);
      const completedToday = await tx.modelFitJob.count({
        where: {
          userId: job.userId, status: "DONE", jobType: { in: [...quota.jobTypes] }, updatedAt: { gte: dayStart }
        }
      });
      if (completedToday >= quota.max) {
        const nextDay = new Date(dayStart.getTime() + 86_400_000);
        const deferred = await tx.modelFitJob.updateMany({
          where: lease,
          data: {
            status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: nextDay,
            attempts: { decrement: 1 }, lastError: "user_daily_limit"
          }
        });
        return { kind: "skipped", claimed: 1, skipped: deferred.count };
      }
    }
    return { kind: "claimed", claim: { job, lease } };
  });
}

export function releaseJobBeforeRun(db: Pick<PrismaClient, "modelFitJob">, lease: JobLease, now: Date) {
  return db.modelFitJob.updateMany({
    where: lease,
    data: {
      status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: now, attempts: { decrement: 1 }
    }
  });
}

export function readLeaseState(db: PrismaClient, lease: JobLease) {
  return db.modelFitJob.findFirst({
    where: { id: lease.id, attempts: lease.attempts },
    select: {
      status: true, leaseToken: true, claimExpiresAt: true, cancelRequestedAt: true, requestedRevision: true
    }
  });
}

export function renewLease(db: PrismaClient, claim: ClaimedJob, now: Date) {
  return db.modelFitJob.updateMany({
    where: {
      ...claim.lease, claimExpiresAt: { gt: now }, requestedRevision: claim.job.requestedRevision, cancelRequestedAt: null
    },
    data: { claimExpiresAt: new Date(Date.now() + CLAIM_LEASE_MS) }
  });
}

export function finishClaim(db: Pick<PrismaClient, "modelFitJob">, claim: ClaimedJob, completion: JobCompletion, now: Date) {
  if (completion.commit) return completion.commit();
  const { job, lease } = claim;
  return db.modelFitJob.updateMany({
    where: {
      ...lease,
      ...(completion.requireJobIdentity ? {
        userId: job.userId, subjectType: job.subjectType, subjectId: job.subjectId, modelCode: job.modelCode, jobType: job.jobType
      } : {}),
      claimExpiresAt: { gt: completion.authorizedOwner ? new Date() : now },
      ...(completion.authorizedOwner ? { user: completion.authorizedOwner } : {}),
      requestedRevision: job.requestedRevision, cancelRequestedAt: null
    },
    data: { status: "DONE", claimExpiresAt: null, leaseToken: null, notBefore: null, lastError: null, ...completion.data }
  });
}

export function readJobAfterAttempt(db: PrismaClient, lease: JobLease) {
  return db.modelFitJob.findFirst({
    where: { id: lease.id },
    select: { status: true, result: true, requestedRevision: true, cancelRequestedAt: true }
  });
}

export function cancelClaim(db: PrismaClient, lease: JobLease, requestedRevision: number, cancelRequestedAt: Date) {
  return db.modelFitJob.updateMany({
    where: { ...lease, requestedRevision, cancelRequestedAt },
    data: { status: "CANCELLED", claimExpiresAt: null, leaseToken: null, notBefore: null, lastError: "cancelled_by_owner" }
  });
}

export function skipUnsupportedClaim(db: PrismaClient, lease: JobLease, registered: boolean) {
  return db.modelFitJob.updateMany({
    where: lease,
    data: {
      status: "SKIPPED", claimExpiresAt: null, leaseToken: null,
      lastError: registered ? "unsupported_subject" : "unsupported_job"
    }
  });
}

export function terminateClaim(db: PrismaClient, claim: ClaimedJob, status: "CANCELLED" | "SKIPPED", message: string) {
  return db.modelFitJob.updateMany({
    where: { ...claim.lease, requestedRevision: claim.job.requestedRevision, cancelRequestedAt: null },
    data: { status, claimExpiresAt: null, leaseToken: null, notBefore: null, lastError: message }
  });
}

export function requeueSupersededClaim(
  db: PrismaClient, claim: ClaimedJob, result: JobCompletion["data"]["result"], keepResult: boolean
) {
  return db.modelFitJob.updateMany({
    where: { ...claim.lease, requestedRevision: { gt: claim.job.requestedRevision }, cancelRequestedAt: null },
    data: keepResult
      ? {
          status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: null, attempts: 0,
          lastError: null, result: result ?? Prisma.DbNull
        }
      : { ...clearedJobTrace, status: "PENDING", attempts: 0 }
  });
}

export function releaseInterruptedClaim(db: PrismaClient, claim: ClaimedJob, now: Date, message: string) {
  return db.modelFitJob.updateMany({
    where: { ...claim.lease, requestedRevision: claim.job.requestedRevision, cancelRequestedAt: null },
    data: {
      status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: now,
      attempts: { decrement: 1 }, lastError: message
    }
  });
}

export function recordClaimFailure(
  db: PrismaClient, claim: ClaimedJob, now: () => Date, message: string
) {
  const { lease } = claim;
  const resetLease = { claimExpiresAt: null, leaseToken: null, lastError: message } as const;
  const delayMs = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, lease.attempts - 1));
  return db.modelFitJob.updateMany({
    where: { ...lease, requestedRevision: claim.job.requestedRevision, cancelRequestedAt: null },
    data: lease.attempts >= 3
      ? { ...resetLease, status: "FAILED" }
      : { ...resetLease, status: "PENDING", notBefore: new Date(now().getTime() + delayMs) }
  });
}

export async function cancelModelFitJobs(
  db: Pick<PrismaClient, "modelFitJob">,
  input: { userId: string; habitId?: string }
) {
  return db.modelFitJob.updateMany({
    where: {
      userId: input.userId,
      ...(input.habitId ? { subjectType: "habit", subjectId: input.habitId } : {}),
      status: { in: ["PENDING", "CLAIMED"] }
    },
    data: { cancelRequestedAt: new Date() }
  });
}
