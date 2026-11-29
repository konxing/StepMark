import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { runHabitModelFit, type HabitModelFitResult } from "./habit-model-fit-service";

export const HABIT_MODEL_CODE = "habit-state-space-v1";
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const DAILY_FIT_LIMIT = 2;

export type FitRequestSource = "new_evidence" | "correction" | "ai_request" | "error_drift";
export type FitRunner = (
  db: PrismaClient,
  input: { userId: string; habitId: string }
) => Promise<HabitModelFitResult>;
export type ResearchRunner = (
  db: PrismaClient,
  input: { userId: string; abilityCode: string }
) => Promise<{ usable: boolean } & Record<string, unknown>>;

export function habitFitDedupeKey(input: {
  habitId: string;
  source: FitRequestSource;
  scope: string;
}) {
  return `habit:${input.habitId}:${input.source}:${input.scope}`.slice(0, 200);
}

type EnqueueDb = Pick<Prisma.TransactionClient, "habit" | "modelFitJob">;

/**
 * Cheap write-path check: only verify ownership and enqueue a de-duplicated job.
 * The expensive fit runs later in the bounded scheduled worker.
 */
export async function enqueueHabitFitCheck(
  db: EnqueueDb,
  input: {
    userId: string;
    habitId: string;
    source: FitRequestSource;
    scope: string;
    priority?: number;
  }
) {
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) return false;
  const created = await db.modelFitJob.createMany({
    skipDuplicates: true,
    data: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      modelCode: HABIT_MODEL_CODE,
      requestSource: input.source,
      dedupeKey: habitFitDedupeKey(input),
      priority: input.priority ?? 0
    }
  });
  return created.count > 0;
}

/**
 * Enqueue habits whose ACTIVE parameters lag newer evidence. This is the autonomy
 * fallback when the user never opens the manual fit panel. One job per parameter
 * version per fittedThrough date. The fit itself re-checks sufficiency.
 */
export async function enqueueHabitDriftChecks(
  db: Pick<PrismaClient, "personalModelParameter" | "habitReflection" | "habit" | "modelFitJob">,
  options: { limit?: number } = {}
) {
  const parameters = await db.personalModelParameter.findMany({
    where: {
      status: "ACTIVE",
      scopeType: "habit",
      modelVersion: { code: HABIT_MODEL_CODE }
    },
    orderBy: { fittedThrough: "asc" },
    take: options.limit ?? 50,
    select: { id: true, userId: true, scopeId: true, fittedThrough: true }
  });
  let queued = 0;
  for (const parameter of parameters) {
    const since = parameter.fittedThrough ?? new Date(0);
    const newer = await db.habitReflection.findFirst({
      where: { habitId: parameter.scopeId, createdAt: { gt: since } },
      select: { id: true }
    });
    if (!newer) continue;
    const enqueued = await enqueueHabitFitCheck(db, {
      userId: parameter.userId,
      habitId: parameter.scopeId,
      source: "error_drift",
      scope: `${parameter.id}:${since.toISOString().slice(0, 10)}`
    });
    if (enqueued) queued++;
  }
  return queued;
}

export type ProcessJobsSummary = {
  recovered: number;
  claimed: number;
  completed: number;
  failed: number;
  skipped: number;
};

/**
 * Enqueue one ability research job (research output only, never ACTIVE parameters).
 * Ownership is enforced by the worker's reselection of evidence for this user.
 */
export async function enqueueAbilityResearchCheck(
  db: Pick<PrismaClient, "modelFitJob">,
  input: { userId: string; abilityCode: string; scope?: string }
) {
  const created = await db.modelFitJob.createMany({
    skipDuplicates: true,
    data: {
      userId: input.userId,
      subjectType: "ability",
      subjectId: input.abilityCode.slice(0, 80),
      modelCode: "ability-dynamic-irt-v1",
      requestSource: "ai_request",
      dedupeKey:
        `ability:${input.userId}:${input.abilityCode}:${input.scope ?? new Date().toISOString().slice(0, 10)}`.slice(
          0,
          200
        )
    }
  });
  return created.count > 0;
}

/**
 * Bounded worker body. Claims at most `limit` pending jobs per invocation, keeps
 * one in-flight job per user, and enforces a per-user daily fit cap. Re-reads and
 * validation still happen inside runHabitModelFit.
 */
export async function processModelFitJobs(
  db: PrismaClient,
  options: {
    now?: Date;
    limit?: number;
    runFit?: FitRunner;
    runResearch?: ResearchRunner;
  } = {}
): Promise<ProcessJobsSummary> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(5, options.limit ?? 3));
  const runFit = options.runFit ?? runHabitModelFit;
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const summary: ProcessJobsSummary = {
    recovered: 0,
    claimed: 0,
    completed: 0,
    failed: 0,
    skipped: 0
  };
  const recovered = await db.modelFitJob.updateMany({
    where: { status: "CLAIMED", claimExpiresAt: { lt: now } },
    data: { status: "PENDING", claimExpiresAt: null }
  });
  summary.recovered = recovered.count;

  for (let index = 0; index < limit; index++) {
    const candidate = await db.modelFitJob.findFirst({
      where: { status: "PENDING" },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        userId: true,
        subjectType: true,
        subjectId: true,
        attempts: true
      }
    });
    if (!candidate) break;
    const attempts = candidate.attempts + 1;
    const claimed = await db.modelFitJob.updateMany({
      where: { id: candidate.id, status: "PENDING", attempts: candidate.attempts },
      data: {
        status: "CLAIMED",
        claimExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
        attempts: { increment: 1 }
      }
    });
    if (claimed.count !== 1) continue;
    summary.claimed++;
    const lease = { id: candidate.id, status: "CLAIMED" as const, attempts };

    const otherClaims = await db.modelFitJob.count({
      where: { userId: candidate.userId, status: "CLAIMED", id: { not: candidate.id } }
    });
    if (otherClaims > 0) {
      await db.modelFitJob.updateMany({
        where: lease,
        data: { status: "PENDING", claimExpiresAt: null, attempts: { decrement: 1 } }
      });
      continue;
    }
    const completedToday = await db.modelFitJob.count({
      where: { userId: candidate.userId, status: "DONE", updatedAt: { gte: dayStart } }
    });
    if (completedToday >= DAILY_FIT_LIMIT) {
      const skipped = await db.modelFitJob.updateMany({
        where: lease,
        data: { status: "SKIPPED", claimExpiresAt: null, lastError: "user_daily_limit" }
      });
      summary.skipped += skipped.count;
      continue;
    }
    if (
      candidate.subjectType !== "habit" &&
      (candidate.subjectType !== "ability" || !options.runResearch)
    ) {
      const skipped = await db.modelFitJob.updateMany({
        where: lease,
        data: { status: "SKIPPED", claimExpiresAt: null, lastError: "unsupported_subject" }
      });
      summary.skipped += skipped.count;
      continue;
    }

    try {
      const result =
        candidate.subjectType === "habit"
          ? await runFit(db, { userId: candidate.userId, habitId: candidate.subjectId })
          : await options.runResearch!(db, {
              userId: candidate.userId,
              abilityCode: candidate.subjectId
            });
      const completed = await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: "DONE",
          claimExpiresAt: null,
          lastError: null,
          result: result as unknown as Prisma.InputJsonValue
        }
      });
      summary.completed += completed.count;
    } catch (error) {
      const failed = await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: attempts >= 3 ? "FAILED" : "PENDING",
          claimExpiresAt: null,
          lastError: (error instanceof Error ? error.message : "FIT_FAILED").slice(0, 200)
        }
      });
      summary.failed += failed.count;
    }
  }
  return summary;
}
