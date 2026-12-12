import type { PrismaClient } from "@/generated/prisma/client";
import type { ClaimedJob, JobHandler, QueueAttempt } from "./contracts";
import { finishClaim, readLeaseState, renewLease } from "./job-store";

type AttemptOptions = {
  now: () => Date;
  computeThreads: number;
  fitTimeoutMs: number;
  leaseRenewIntervalMs: number;
  cancelPollIntervalMs: number;
  workerSignal: AbortSignal;
  cleanupAbort: AbortController;
};

/** Bound one attempt and keep late work observed after timeout or cancellation. */
function withTimeout<T>(work: Promise<T>, timeoutMs: number, controller: AbortController, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      complete();
    };
    const onAbort = () => {
      const reason: unknown = signal.reason;
      settle(() => reject(reason instanceof Error ? reason : new Error("JOB_ABORTED")));
    };
    work.then((value) => settle(() => resolve(value)), (error: unknown) => settle(() => reject(error)));
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => controller.abort(new Error("FIT_TIMEOUT")), timeoutMs);
    }
  });
}

async function waitForCancelledWork(work: Promise<unknown>) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function executeClaimedJob(db: PrismaClient, claim: ClaimedJob, handler: JobHandler, options: AttemptOptions) {
  const { job, lease } = claim;
  const attemptController = new AbortController();
  const signal = AbortSignal.any([attemptController.signal, options.workerSignal]);
  const attempt: QueueAttempt = {
    db,
    job,
    fence: {
      jobId: job.id,
      leaseToken: lease.leaseToken,
      attempt: lease.attempts,
      requestedRevision: job.requestedRevision,
      computeThreads: options.computeThreads,
      consentScope: (job.consentScope as "persistent" | "one_shot" | null) ?? null,
      signal
    }
  };
  // Async authorization is part of the same attempt budget. If it finishes
  // after cancellation, it must never start a new native or AI request.
  const work = Promise.resolve().then(async () => {
    signal.throwIfAborted();
    const prepared = await handler.prepare(attempt);
    signal.throwIfAborted();
    return { prepared, result: await prepared.run(options.now()) };
  });
  let renewal: Promise<void> | null = null;
  let nextRenewalAt = Date.now() + options.leaseRenewIntervalMs;
  const heartbeat = setInterval(() => {
    if (renewal) return;
    renewal = (async () => {
      const owned = await readLeaseState(db, lease);
      if (handler.commitsDuringRun && owned?.status === "DONE" && owned.requestedRevision === job.requestedRevision) return;
      if (owned?.cancelRequestedAt) {
        attemptController.abort(new Error("cancelled_by_owner"));
        return;
      }
      if (owned?.status !== "CLAIMED" || owned.leaseToken !== lease.leaseToken ||
          !owned.claimExpiresAt || owned.claimExpiresAt <= options.now() ||
          owned.requestedRevision !== job.requestedRevision) {
        attemptController.abort(new Error("JOB_LEASE_LOST"));
        return;
      }
      if (Date.now() < nextRenewalAt) return;
      nextRenewalAt = Date.now() + options.leaseRenewIntervalMs;
      const renewed = await renewLease(db, claim, options.now());
      if (renewed.count !== 1 && !handler.commitsDuringRun) attemptController.abort(new Error("JOB_LEASE_LOST"));
    })().catch(() => {
      attemptController.abort(new Error("JOB_LEASE_CHECK_FAILED"));
    }).finally(() => {
      renewal = null;
    });
  }, options.cancelPollIntervalMs);
  heartbeat.unref();
  let completed: Awaited<typeof work>;
  try {
    completed = await withTimeout(work, options.fitTimeoutMs, attemptController, signal);
  } catch (error) {
    // Keep this lane reserved until native teardown settles or the Worker must stop.
    if (signal.aborted && !await waitForCancelledWork(work)) {
      options.cleanupAbort.abort(new Error("WORKER_CLEANUP_TIMEOUT"));
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
    if (renewal) await renewal;
  }
  signal.throwIfAborted();
  const { prepared, result } = completed;
  const completion = prepared.completion(result, options.now());
  const committed = await finishClaim(db, claim, completion, options.now());
  if (committed.count !== 1) await prepared.verifyAfterConflict?.();
  return { committed: committed.count === 1, result: completion.data.result };
}
