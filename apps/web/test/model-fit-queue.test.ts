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
    lastError: null,
    result: null,
    createdAt: new Date(index * 1000),
    updatedAt: new Date(index * 1000),
    ...row
  }));
  const matches = (row: JobRow, where: any = {}) => {
    if (where.id && typeof where.id === "string" && row.id !== where.id) return false;
    if (where.id?.not && row.id === where.id.not) return false;
    if (where.status && row.status !== where.status) return false;
    if (where.userId && row.userId !== where.userId) return false;
    if (where.attempts !== undefined && row.attempts !== where.attempts) return false;
    if (
      where.claimExpiresAt?.lt &&
      !(row.claimExpiresAt && row.claimExpiresAt < where.claimExpiresAt.lt)
    )
      return false;
    if (where.updatedAt?.gte && row.updatedAt < where.updatedAt.gte) return false;
    return true;
  };
  const apply = (row: JobRow, data: any) => {
    if (data.status) row.status = data.status;
    if ("claimExpiresAt" in data) row.claimExpiresAt = data.claimExpiresAt;
    if ("lastError" in data) row.lastError = data.lastError;
    if ("result" in data) row.result = data.result;
    if (data.attempts?.increment) row.attempts += data.attempts.increment;
    if (data.attempts?.decrement) row.attempts -= data.attempts.decrement;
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

test("dedupe keys are stable per habit, source and scope", () => {
  assert.equal(
    habitFitDedupeKey({ habitId, source: "new_evidence", scope: "reflection:1" }),
    `habit:${habitId}:new_evidence:reflection:1`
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
  const input = { userId, habitId, source: "new_evidence" as const, scope: "day:2026-11-29" };
  assert.equal(await enqueueHabitFitCheck(db, input), true);
  assert.equal(await enqueueHabitFitCheck(db, input), false);
  assert.equal(
    await enqueueHabitFitCheck(db, { ...input, userId: otherUserId }),
    false,
    "foreign habit must not enqueue"
  );
});

test("drift checks queue only ACTIVE parameters that lag newer evidence", async () => {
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
  assert.equal(await enqueueHabitDriftChecks(db), 1);
  assert.equal(created[0].requestSource, "error_drift");
});

test("the worker claims, runs and completes a bounded job", async () => {
  const { db, jobs } = jobStore([{ id: "job-a" }]);
  const calls: any[] = [];
  const summary = await processModelFitJobs(db, {
    now,
    limit: 1,
    runFit: async (_db, input) => {
      calls.push(input);
      return { source: "math", decided: true } as any;
    }
  });
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], { userId, habitId });
  assert.equal(jobs[0]!.status, "DONE");
  assert.deepEqual(jobs[0]!.result, { source: "math", decided: true });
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

test("the per-user daily fit cap skips instead of running", async () => {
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
  assert.equal(pending.status, "SKIPPED");
  assert.equal(pending.lastError, "user_daily_limit");
  assert.equal(summary.skipped, 1);
});

test("failures retry up to three attempts and then fail permanently", async () => {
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
