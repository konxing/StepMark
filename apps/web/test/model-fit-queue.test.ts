import test from "node:test";
import assert from "node:assert/strict";
import type { PrismaClient } from "../src/generated/prisma/client";
import {
  enqueueHabitFitCheck,
  enqueueHabitDriftChecks,
  habitFitDedupeKey,
  processModelFitJobs
} from "../src/server/model-fit-queue";

const userId = "00000000-0000-4000-8000-000000000001";
const otherUserId = "00000000-0000-4000-8000-000000000009";
const habitId = "00000000-0000-4000-8000-000000000002";
const DAY = 86_400_000;
const now = new Date(40 * DAY);

type JobRow = {
  id: string;
  userId: string;
  subjectType: string;
  subjectId: string;
  status: string;
  priority: number;
  attempts: number;
  claimExpiresAt: Date | null;
  leaseToken: string | null;
  notBefore: Date | null;
  cancelRequestedAt: Date | null;
  lastError: string | null;
  result: unknown;
  createdAt: Date;
  updatedAt: Date;
};

/** Minimal in-memory ModelFitJob store; no database connection is involved. */
function jobStore(initial: Partial<JobRow>[] = []) {
  const jobs: JobRow[] = initial.map((row, index) => ({
    id: `job-${index + 1}`,
    userId,
    subjectType: "habit",
    subjectId: habitId,
    status: "PENDING",
    priority: 0,
    attempts: 0,
    claimExpiresAt: null,
    leaseToken: null,
    notBefore: null,
    cancelRequestedAt: null,
    lastError: null,
    result: null,
    createdAt: new Date(index * 1000),
    updatedAt: new Date(index * 1000),
    ...row
  }));
  const matches = (row: JobRow, where: any = {}): boolean => {
    if (where.id?.not && row.id === where.id.not) return false;
    for (const [key, value] of Object.entries(where)) {
      if (key === "OR") {
        if (!(value as any[]).some((branch) => matches(row, branch))) return false;
        continue;
      }
      if (value === null) {
        if ((row as any)[key] !== null) return false;
        continue;
      }
      if (value && typeof value === "object") {
        const range = value as any;
        const current = (row as any)[key] as any;
        if (range.lt && !(current && current < range.lt)) return false;
        if (range.gt && !(current && current > range.gt)) return false;
        if (range.lte && !(current && current <= range.lte)) return false;
        continue;
      }
      if ((row as any)[key] !== value) return false;
    }
    return true;
  };
  const apply = (row: JobRow, data: any) => {
    for (const [key, value] of Object.entries(data)) {
      if (key === "attempts" && value && typeof value === "object") {
        if ((value as any).increment) row.attempts += (value as any).increment;
        if ((value as any).decrement) row.attempts -= (value as any).decrement;
        continue;
      }
      (row as any)[key] = value;
    }
    row.updatedAt = now;
  };
  const db: any = {
    modelFitJob: {
      findFirst: async ({ where }: any) => {
        const rows = jobs
          .filter((row) => matches(row, where))
          .sort((a, b) => b.priority - a.priority || a.createdAt.getTime() - b.createdAt.getTime());
        return rows[0] ? { ...rows[0] } : null;
      },
      updateMany: async ({ where, data }: any) => {
        const rows = jobs.filter((row) => matches(row, where));
        rows.forEach((row) => apply(row, data));
        return { count: rows.length };
      },
      count: async ({ where }: any) => jobs.filter((row) => matches(row, where)).length
    }
  };
  return { db: db as PrismaClient, jobs };
}

test("dedupe keys merge trigger sources per habit, model family and UTC day", () => {
  assert.equal(
    habitFitDedupeKey({ habitId, dayKey: "2026-11-29" }),
    `habit:${habitId}:habit-state-space-v1:2026-11-29`
  );
});

test("enqueue only queues owned habits and skips duplicate keys", async () => {
  const created: any[] = [];
  const db: any = {
    habit: {
      findFirst: async ({ where }: any) => (where.userId === userId ? { id: habitId } : null)
    },
    modelFitJob: {
      createMany: async ({ data, skipDuplicates }: any) => {
        assert.equal(skipDuplicates, true);
        if (created.some((row) => row.dedupeKey === data.dedupeKey)) return { count: 0 };
        created.push(data);
        return { count: 1 };
      }
    }
  };
  const input = {
    userId,
    habitId,
    source: "new_evidence" as const,
    scope: "day:2026-11-29",
    dayKey: "2026-11-29"
  };
  assert.equal(await enqueueHabitFitCheck(db, input), true);
  assert.equal(await enqueueHabitFitCheck(db, input), false);
  assert.equal(
    await enqueueHabitFitCheck(db, { ...input, userId: otherUserId }),
    false,
    "foreign habit must not enqueue"
  );
});

test("different request sources on the same UTC day merge into one pending job", async () => {
  const created: any[] = [];
  const db: any = {
    habit: { findFirst: async () => ({ id: habitId }) },
    modelFitJob: {
      createMany: async ({ data }: any) => {
        if (created.some((row) => row.dedupeKey === data.dedupeKey)) return { count: 0 };
        created.push(data);
        return { count: 1 };
      }
    }
  };
  const base = { userId, habitId, dayKey: "2026-11-29" };
  assert.equal(
    await enqueueHabitFitCheck(db, { ...base, source: "new_evidence", scope: "a" }),
    true
  );
  assert.equal(
    await enqueueHabitFitCheck(db, { ...base, source: "ai_request", scope: "b" }),
    false
  );
  assert.equal(created.length, 1);
});

test("drift checks queue only ACTIVE parameters that lag newer evidence and drifted", async () => {
  const created: any[] = [];
  const db: any = {
    personalModelParameter: {
      findMany: async () => [
        { id: "p1", userId, scopeId: habitId, fittedThrough: new Date(10 * DAY) },
        { id: "p2", userId, scopeId: "00000000-0000-4000-8000-000000000003", fittedThrough: null }
      ]
    },
    habitReflection: {
      findFirst: async ({ where }: any) => (where.habitId === habitId ? { id: "r1" } : null)
    },
    habit: { findFirst: async () => ({ id: habitId }) },
    modelFitJob: {
      createMany: async ({ data }: any) => {
        created.push(data);
        return { count: 1 };
      }
    }
  };
  const seen: string[] = [];
  const queued = await enqueueHabitDriftChecks(db, {
    evaluateDrift: async ({ habitId: id }) => {
      seen.push(id);
      return { drifted: id === habitId, scoredDays: 9, incumbentLoss: 1.2, naiveLoss: 1.1 };
    }
  });
  assert.equal(queued, 1);
  assert.deepEqual(seen, [habitId], "only habits with newer evidence are evaluated");
  assert.equal(created[0].requestSource, "error_drift");
});

test("new evidence without prediction drift does not enqueue a drift job", async () => {
  const db: any = {
    personalModelParameter: {
      findMany: async () => [
        { id: "p1", userId, scopeId: habitId, fittedThrough: new Date(10 * DAY) }
      ]
    },
    habitReflection: { findFirst: async () => ({ id: "r1" }) },
    habit: { findFirst: async () => ({ id: habitId }) },
    modelFitJob: { createMany: async () => ({ count: 1 }) }
  };
  const queued = await enqueueHabitDriftChecks(db, {
    evaluateDrift: async () => ({
      drifted: false,
      scoredDays: 9,
      incumbentLoss: 1.0,
      naiveLoss: 1.01
    })
  });
  assert.equal(queued, 0);
});

test("the worker claims with an attempt-scoped lease token and completes a bounded job", async () => {
  const { db, jobs } = jobStore([{ id: "job-a" }]);
  const calls: any[] = [];
  const fences: any[] = [];
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async (_db, input, fence) => {
      calls.push(input);
      fences.push(fence);
      return { source: "math", decided: true } as any;
    }
  });
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { userId, habitId });
  assert.equal(fences[0].jobId, "job-a");
  assert.equal(fences[0].attempt, 1);
  assert.equal(typeof fences[0].leaseToken, "string");
  assert.ok(fences[0].leaseToken.length > 0);
  assert.equal(jobs[0]!.status, "DONE");
  assert.equal(jobs[0]!.leaseToken, null);
  assert.deepEqual(jobs[0]!.result, { source: "math", decided: true });
});

test("claimed jobs carry their consent scope to the runner", async () => {
  const { db } = jobStore([{ id: "job-consent", consentScope: "persistent" } as Partial<JobRow>]);
  let scope: unknown;
  await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async (_db, _input, fence) => {
      scope = fence?.consentScope;
      return { source: "math" } as any;
    }
  });
  assert.equal(scope, "persistent");
});

test("stale claims are recovered before processing", async () => {
  const stale = new Date(now.getTime() - 60 * 60 * 1000);
  const { db, jobs } = jobStore([{ id: "job-a", status: "CLAIMED", claimExpiresAt: stale }]);
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async () => ({ source: "math" }) as any
  });
  assert.equal(summary.recovered, 1);
  assert.equal(summary.completed, 1);
  assert.equal(jobs[0]!.status, "DONE");
});

test("an expired worker cannot complete a job reclaimed by another worker", async () => {
  const { db, jobs } = jobStore([{ id: "job-a" }]);
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async () => {
      const renewed = await processModelFitJobs(db, {
        now: new Date(now.getTime() + DAY),
        limit: 1,
        runFit: async () => ({ source: "renewed" }) as any
      });
      assert.equal(renewed.completed, 1);
      return { source: "expired" } as any;
    }
  });
  assert.equal(summary.completed, 0);
  assert.deepEqual(jobs[0]!.result, { source: "renewed" });
});

test("a second in-flight job for the same user is deferred, not run", async () => {
  const { db, jobs } = jobStore([
    { id: "job-a", status: "CLAIMED", claimExpiresAt: new Date(now.getTime() + DAY) },
    { id: "job-b" }
  ]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  assert.equal(jobs[1]!.status, "PENDING");
  assert.equal(jobs[1]!.attempts, 0);
  assert.equal(summary.claimed, 1);
});

test("the per-user daily fit cap defers the job instead of dropping it", async () => {
  const { db, jobs } = jobStore([
    { id: "done-1", status: "DONE", updatedAt: new Date(now) },
    { id: "done-2", status: "DONE", updatedAt: new Date(now) },
    { id: "job-c" }
  ]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  const pending = jobs.find((row) => row.id === "job-c")!;
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.lastError, "user_daily_limit");
  assert.equal(pending.attempts, 0, "a quota deferral does not consume an attempt");
  const nextDay = new Date(now);
  nextDay.setUTCHours(24, 0, 0, 0);
  assert.equal(pending.notBefore?.getTime(), nextDay.getTime());
  assert.equal(summary.skipped, 1);
});

test("a cancelled job is not claimed or run", async () => {
  const { db, jobs } = jobStore([{ id: "job-x", cancelRequestedAt: new Date(now) }]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  assert.equal(jobs[0]!.status, "CANCELLED");
  assert.equal(summary.skipped, 1);
});

test("failures retry with a notBefore backoff up to three attempts", async () => {
  const first = jobStore([{ id: "job-d", attempts: 0 }]);
  const firstSummary = await processModelFitJobs(first.db, {
    now,
    limit: 1,
    runFit: async () => {
      throw new Error("AI_TIMEOUT");
    }
  });
  assert.equal(firstSummary.failed, 1);
  assert.equal(first.jobs[0]!.status, "PENDING");
  assert.equal(first.jobs[0]!.lastError, "AI_TIMEOUT");
  assert.ok(first.jobs[0]!.notBefore!.getTime() > now.getTime());
  // The retry is not claimed before its backoff expiry.
  const tooSoon = await processModelFitJobs(first.db, {
    now,
    limit: 1,
    runFit: async () => ({ source: "early" }) as any
  });
  assert.equal(tooSoon.claimed, 0);

  const last = jobStore([{ id: "job-e", attempts: 2 }]);
  await processModelFitJobs(last.db, {
    now,
    limit: 1,
    runFit: async () => {
      throw new Error("AI_TIMEOUT");
    }
  });
  assert.equal(last.jobs[0]!.status, "FAILED");
  assert.equal(last.jobs[0]!.attempts, 3);
});

test("queue backpressure stops claiming when the due backlog is too deep", async () => {
  const { db } = jobStore([{ id: "p1" }, { id: "p2" }]);
  let runs = 0;
  const summary = await processModelFitJobs(db, {
    now,
    limit: 2,
    maxQueueDepth: 2,
    runFit: async () => {
      runs++;
      return { source: "math" } as any;
    }
  });
  assert.equal(runs, 0);
  assert.equal(summary.claimed, 0);
});

test("a stop signal halts claiming before the next job", async () => {
  const { db } = jobStore([{ id: "p1" }, { id: "p2" }]);
  const summary = await processModelFitJobs(db, {
    now,
    limit: 2,
    shouldStop: () => true,
    runFit: async () => ({ source: "math" }) as any
  });
  assert.equal(summary.claimed, 0);
});

test("a fit timeout is recorded as a retryable failure", async () => {
  const { db, jobs } = jobStore([{ id: "slow" }]);
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    fitTimeoutMs: 5,
    runFit: async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { source: "late" } as any;
    }
  });
  assert.equal(summary.failed, 1);
  assert.equal(jobs[0]!.status, "PENDING");
  assert.equal(jobs[0]!.lastError, "FIT_TIMEOUT");
  assert.ok(jobs[0]!.notBefore!.getTime() > now.getTime());
});

test("ability research jobs run through the research runner and persist only a report", async () => {
  const { db, jobs } = jobStore([
    { id: "research-1", subjectType: "ability", subjectId: "thinking" }
  ]);
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runResearch: async (_db, input) => {
      assert.equal(input.abilityCode, "thinking");
      return { usable: false, reason: "insufficient_or_uncalibrated_evidence" };
    }
  });
  assert.equal(summary.completed, 1);
  assert.equal(jobs[0]!.status, "DONE");
  assert.deepEqual(jobs[0]!.result, {
    usable: false,
    reason: "insufficient_or_uncalibrated_evidence"
  });
});

test("ability jobs are skipped when no research runner is configured", async () => {
  const { db, jobs } = jobStore([
    { id: "research-2", subjectType: "ability", subjectId: "thinking" }
  ]);
  const summary = await processModelFitJobs(db, { now, limit: 1 });
  assert.equal(summary.skipped, 1);
  assert.equal(jobs[0]!.lastError, "unsupported_subject");
});
