import type { PrismaClient } from "@/generated/prisma/client";
import { executeClaimedJob } from "./attempt";
import { findJobHandler, type ClaimedJob, type JobCompletion, type JobRegistry, type ProcessJobsSummary, type SchedulerOptions } from "./contracts";
import {
  CLAIM_LEASE_MS, cancelClaim, claimNextJob, readJobAfterAttempt, recordClaimFailure, recoverExpiredClaims,
  releaseInterruptedClaim, releaseJobBeforeRun, requeueSupersededClaim, skipUnsupportedClaim, terminateClaim
} from "./job-store";

/** Run a bounded batch of owned attempts, sharing the same admission rules across all lanes. */
export async function runModelFitBatch(db: PrismaClient, registry: JobRegistry, options: SchedulerOptions) {
  // Only callers that supply a test clock freeze it for the whole batch.
  const now = () => options.now === undefined ? new Date() : new Date(options.now);
  const started = now();
  const batchSize = Math.max(1, Math.min(100, options.batchSize ?? 3));
  const jobConcurrency = Math.max(1, Math.min(5, options.jobConcurrency ?? 1));
  const computeThreads = Math.max(1, Math.min(8, Math.trunc(options.computeThreads ?? 1)));
  const fitTimeoutMs = Math.max(1, options.fitTimeoutMs ?? 120_000);
  const leaseRenewIntervalMs = Math.max(1, Math.min(CLAIM_LEASE_MS / 2, Math.trunc(options.leaseRenewIntervalMs ?? 30_000)));
  const cancelPollIntervalMs = Math.max(1, Math.min(5_000, leaseRenewIntervalMs, Math.trunc(options.cancelPollIntervalMs ?? 1_000)));
  const cleanupAbort = new AbortController();
  const workerSignal = options.signal ? AbortSignal.any([options.signal, cleanupAbort.signal]) : cleanupAbort.signal;
  const shouldStop = () => workerSignal.aborted || (options.shouldStop?.() ?? false);
  const summary: ProcessJobsSummary = { recovered: 0, claimed: 0, completed: 0, failed: 0, skipped: 0 };
  if (shouldStop()) return summary;
  summary.recovered = (await recoverExpiredClaims(db, started)).count;
  if (shouldStop()) return summary;
  let reserved = 0;

  async function runClaim(claim: ClaimedJob) {
    const { job, lease } = claim;
    if (shouldStop()) {
      summary.claimed -= (await releaseJobBeforeRun(db, lease, now())).count;
      return;
    }
    const handler = findJobHandler(registry, job);
    if (!handler?.available) {
      summary.skipped += (await skipUnsupportedClaim(db, lease, Boolean(handler))).count;
      return;
    }

    let outcome: "completed" | "skipped" | "failed" = "completed";
    let result: JobCompletion["data"]["result"];
    try {
      const attempt = await executeClaimedJob(db, claim, handler, {
        now, computeThreads, fitTimeoutMs, leaseRenewIntervalMs, cancelPollIntervalMs, workerSignal, cleanupAbort
      });
      if (attempt.committed) {
        summary.completed++;
        return;
      }
      result = attempt.result;
    } catch (error) {
      const message = (error instanceof Error ? error.message : "FIT_FAILED").slice(0, 200);
      const terminalStatus = handler.terminalStatus?.(error);
      const deferred = terminalStatus ? undefined : handler.deferUntil?.(error, now());
      const interrupted = workerSignal.aborted && message === (workerSignal.reason as Error | undefined)?.message;
      // A correction can merge into a live lease. Only the claimed revision may
      // consume an attempt or inherit a delay, even on the last retry.
      const updated = terminalStatus
        ? await terminateClaim(db, claim, terminalStatus, message)
        : deferred || interrupted
          ? await releaseInterruptedClaim(db, claim, deferred ?? now(), message)
          : await recordClaimFailure(db, claim, now, message);
      outcome = terminalStatus || deferred ? "skipped" : "failed";
      if (updated.count) {
        summary[outcome]++;
        return;
      }
    }

    const keepResult = outcome === "completed" && Boolean(handler.keepResultOnRequeue);
    if ((await requeueSupersededClaim(db, claim, result, keepResult)).count) {
      summary[outcome]++;
      return;
    }
    const current = await readJobAfterAttempt(db, lease);
    if (current?.cancelRequestedAt) {
      summary.skipped += (await cancelClaim(db, lease, current.requestedRevision, current.cancelRequestedAt)).count;
    } else if (outcome === "completed" && current?.status === "DONE" &&
        (current.requestedRevision === job.requestedRevision || JSON.stringify(current.result) === JSON.stringify(result))) {
      summary.completed++;
    }
  }

  async function workLane() {
    while (reserved < batchSize) {
      if (shouldStop()) return;
      reserved++;
      const selection = await claimNextJob(db, { now, shouldStop, registry });
      if (selection.kind === "empty") return;
      if (selection.kind === "retry") {
        reserved--;
      } else if (selection.kind === "skipped") {
        summary.claimed += selection.claimed;
        summary.skipped += selection.skipped;
      } else {
        summary.claimed++;
        await runClaim(selection.claim);
      }
    }
  }

  const lanes = Array.from({ length: Math.min(jobConcurrency, batchSize) }, () => workLane());
  try {
    await Promise.all(lanes);
  } catch (error) {
    // A failed claim must not let the outer Worker close the shared native
    // session and pool while sibling attempts still own those resources.
    cleanupAbort.abort(new Error("WORKER_BATCH_FAILED"));
    await Promise.allSettled(lanes);
    throw error;
  }
  cleanupAbort.signal.throwIfAborted();
  return summary;
}
