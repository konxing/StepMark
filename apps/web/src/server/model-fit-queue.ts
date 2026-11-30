import { randomUUID } from "node:crypto";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { type HabitStateObservation, type HabitStateParameters } from "@stepmark/core";
import {
  runHabitModelFit,
  type FitJobFence,
  type HabitModelFitResult
} from "./habit-model-fit-service";
import { proposeHabitModelAdaptation } from "./habit-model-fit-ai";
import { readPersonalModelAiConsent, resolveExecutionAiAllowed } from "./personal-model-ai-consent";
import { executableFitterCodes, HABIT_FITTER_CODE } from "./model-engines";
import { prepareHabitModelFit } from "./habit-fit-engine";
import { QUANT_MODELS } from "./quant-models";
import { loadHabitStateObservations } from "./quant-snapshots";

export const HABIT_MODEL_CODE = HABIT_FITTER_CODE;
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const DAILY_FIT_LIMIT = 2;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const HABIT_MODEL_CODES = executableFitterCodes("habit");
const MIN_DRIFT_DAYS = 8;
/** Predeclared margin (nats) by which the incumbent must trail the naive baseline. */
const DRIFT_LOG_LOSS_MARGIN = 0.05;

export type FitRequestSource = "new_evidence" | "correction" | "ai_request" | "error_drift";
export type FitRunner = (
  db: PrismaClient,
  input: { userId: string; habitId: string },
  fence?: FitJobFence
) => Promise<HabitModelFitResult>;
export type ResearchRunner = (
  db: PrismaClient,
  input: { userId: string; abilityCode: string }
) => Promise<{ usable: boolean } & Record<string, unknown>>;

function utcDayKey(at: Date) {
  return at.toISOString().slice(0, 10);
}

/**
 * One pending slot per habit, model family and UTC day. Every trigger source for
 * the same day merges into that job instead of queueing a duplicate per requestId.
 */
export function habitFitDedupeKey(input: { habitId: string; dayKey: string }) {
  return `habit:${input.habitId}:${HABIT_MODEL_CODE}:${input.dayKey}`.slice(0, 200);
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
    dayKey?: string;
    priority?: number;
    consentScope?: "persistent" | "one_shot" | null;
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
      jobType: "habit_fit",
      consentScope: input.consentScope ?? null,
      dedupeKey: habitFitDedupeKey({
        habitId: input.habitId,
        dayKey: input.dayKey ?? utcDayKey(new Date())
      }),
      priority: input.priority ?? 0
    }
  });
  return created.count > 0;
}

export type DriftEvaluation = {
  drifted: boolean;
  scoredDays: number;
  incumbentLoss: number | null;
  naiveLoss: number | null;
};
type DriftEvaluator = (input: { userId: string; habitId: string }) => Promise<DriftEvaluation>;

/**
 * Prediction-error drift: the running parameters must trail the naive "last
 * value" baseline by a predeclared margin on at least eight recent holdout days.
 * New evidence alone is not drift.
 */
async function evaluateHabitPredictionDrift(
  db: PrismaClient,
  input: { userId: string; habitId: string }
): Promise<DriftEvaluation> {
  const definition = QUANT_MODELS.find((model) => model.code === HABIT_MODEL_CODE);
  if (!definition) return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const incumbent = definition.config as unknown as HabitStateParameters;
  const observations: HabitStateObservation[] = await loadHabitStateObservations(
    db,
    input.userId,
    input.habitId,
    500
  );
  const prepared = prepareHabitModelFit(observations, incumbent, {
    incumbent,
    testedThrough: null
  });
  if (!prepared.canPropose)
    return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const result = prepared.evaluate();
  const incumbentLoss = result.baselines.incumbent?.ordinalLogLoss ?? null;
  const naiveLoss = result.baselines.last?.ordinalLogLoss ?? null;
  const scoredDays = new Set(result.predictions.map((row) => Math.floor(row.atMs / 86_400_000)))
    .size;
  const drifted =
    scoredDays >= MIN_DRIFT_DAYS &&
    incumbentLoss !== null &&
    naiveLoss !== null &&
    incumbentLoss - naiveLoss >= DRIFT_LOG_LOSS_MARGIN;
  return { drifted, scoredDays, incumbentLoss, naiveLoss };
}

/**
 * Enqueue habits whose ACTIVE parameters lag newer evidence AND whose incumbent
 * predictions have drifted from a naive baseline. One job per habit per UTC day;
 * the fit itself re-checks sufficiency.
 */
export async function enqueueHabitDriftChecks(
  db: Pick<PrismaClient, "personalModelParameter" | "habitReflection" | "habit" | "modelFitJob">,
  options: { limit?: number; evaluateDrift?: DriftEvaluator } = {}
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
  const evaluate =
    options.evaluateDrift ??
    ((input) => evaluateHabitPredictionDrift(db as unknown as PrismaClient, input));
  let queued = 0;
  for (const parameter of parameters) {
    const since = parameter.fittedThrough ?? new Date(0);
    const newer = await db.habitReflection.findFirst({
      where: { habitId: parameter.scopeId, createdAt: { gt: since } },
      select: { id: true }
    });
    if (!newer) continue;
    const drift = await evaluate({ userId: parameter.userId, habitId: parameter.scopeId });
    if (!drift.drifted) continue;
    const enqueued = await enqueueHabitFitCheck(db, {
      userId: parameter.userId,
      habitId: parameter.scopeId,
      source: "error_drift",
      scope: since.toISOString().slice(0, 10)
    });
    if (enqueued) queued++;
  }
  return queued;
}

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
      jobType: "ability_research",
      dedupeKey:
        `ability:${input.userId}:${input.abilityCode}:${input.scope ?? utcDayKey(new Date())}`.slice(
          0,
          200
        )
    }
  });
  return created.count > 0;
}

/** Marks pending work for an owner as cancelled; a running job re-checks on commit. */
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

export type ProcessJobsSummary = {
  recovered: number;
  claimed: number;
  completed: number;
  failed: number;
  skipped: number;
};

function retryDelayMs(attempt: number) {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * Bounds how long the worker awaits one job. In-process numerics cannot be
 * force-killed; a timed-out result is discarded and the attempt retried, while
 * CPU isolation stays with the planned native/worker-thread engine.
 */
function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("FIT_TIMEOUT")), timeoutMs);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * Bounded worker body. Claims at most `limit` due jobs per invocation with an
 * attempt-scoped lease token, keeps one in-flight job per user, defers over-quota
 * jobs to the next UTC day and backs off failures. Fit commits re-verify the lease
 * inside the parameter transaction, so an expired attempt can never write.
 */
export async function processModelFitJobs(
  db: PrismaClient,
  options: {
    now?: Date;
    limit?: number;
    runFit?: FitRunner;
    runResearch?: ResearchRunner;
    maxQueueDepth?: number;
    fitTimeoutMs?: number;
    shouldStop?: () => boolean;
  } = {}
): Promise<ProcessJobsSummary> {
  const now = options.now ?? new Date();
  const limit = Math.max(1, Math.min(5, options.limit ?? 3));
  const maxQueueDepth = Math.max(1, options.maxQueueDepth ?? 200);
  const fitTimeoutMs = Math.max(1, options.fitTimeoutMs ?? 120_000);
  const shouldStop = options.shouldStop ?? (() => false);
  const runFit: FitRunner =
    options.runFit ??
    (async (db, input, fence) => {
      // AI is used only when this job carries consent and that consent is still
      // active at execution time; otherwise the job degrades to the math fit.
      const scope = fence?.consentScope ?? null;
      const consent =
        scope === "persistent" ? await readPersonalModelAiConsent(db, input.userId) : null;
      const allowed = resolveExecutionAiAllowed(scope, consent);
      return runHabitModelFit(
        db,
        input,
        allowed
          ? {
              adapt: (summary, feedback) =>
                proposeHabitModelAdaptation({
                  summary,
                  availableModels: HABIT_MODEL_CODES,
                  ...(feedback ? { feedback } : {})
                })
            }
          : undefined,
        fence
      );
    });
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const nextDay = new Date(dayStart.getTime() + 86_400_000);
  const summary: ProcessJobsSummary = {
    recovered: 0,
    claimed: 0,
    completed: 0,
    failed: 0,
    skipped: 0
  };
  const recovered = await db.modelFitJob.updateMany({
    where: { status: "CLAIMED", claimExpiresAt: { lt: now } },
    data: { status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: now }
  });
  summary.recovered = recovered.count;

  if (shouldStop()) return summary;
  const dueBacklog = await db.modelFitJob.count({
    where: { status: "PENDING", OR: [{ notBefore: null }, { notBefore: { lte: now } }] }
  });
  if (dueBacklog >= maxQueueDepth) return summary;

  for (let index = 0; index < limit; index++) {
    if (shouldStop()) break;
    const candidate = await db.modelFitJob.findFirst({
      where: {
        status: "PENDING",
        OR: [{ notBefore: null }, { notBefore: { lte: now } }]
      },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      select: {
        id: true,
        userId: true,
        subjectType: true,
        subjectId: true,
        attempts: true,
        cancelRequestedAt: true,
        consentScope: true
      }
    });
    if (!candidate) break;
    if (candidate.cancelRequestedAt) {
      const cancelled = await db.modelFitJob.updateMany({
        where: { id: candidate.id, status: "PENDING" },
        data: { status: "CANCELLED", notBefore: null, lastError: "cancelled_by_owner" }
      });
      summary.skipped += cancelled.count;
      continue;
    }
    const attempts = candidate.attempts + 1;
    const leaseToken = randomUUID();
    const claimed = await db.modelFitJob.updateMany({
      where: { id: candidate.id, status: "PENDING", attempts: candidate.attempts },
      data: {
        status: "CLAIMED",
        claimExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
        leaseToken,
        attempts: { increment: 1 }
      }
    });
    if (claimed.count !== 1) continue;
    summary.claimed++;
    const lease = { id: candidate.id, status: "CLAIMED" as const, attempts, leaseToken };

    const otherClaims = await db.modelFitJob.count({
      where: { userId: candidate.userId, status: "CLAIMED", id: { not: candidate.id } }
    });
    if (otherClaims > 0) {
      await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: "PENDING",
          claimExpiresAt: null,
          leaseToken: null,
          notBefore: now,
          attempts: { decrement: 1 }
        }
      });
      continue;
    }
    const completedToday = await db.modelFitJob.count({
      where: { userId: candidate.userId, status: "DONE", updatedAt: { gte: dayStart } }
    });
    if (completedToday >= DAILY_FIT_LIMIT) {
      const deferred = await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: "PENDING",
          claimExpiresAt: null,
          leaseToken: null,
          notBefore: nextDay,
          attempts: { decrement: 1 },
          lastError: "user_daily_limit"
        }
      });
      summary.skipped += deferred.count;
      continue;
    }
    if (
      candidate.subjectType !== "habit" &&
      (candidate.subjectType !== "ability" || !options.runResearch)
    ) {
      const skipped = await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: "SKIPPED",
          claimExpiresAt: null,
          leaseToken: null,
          lastError: "unsupported_subject"
        }
      });
      summary.skipped += skipped.count;
      continue;
    }

    const fence: FitJobFence = {
      jobId: candidate.id,
      leaseToken,
      attempt: attempts,
      consentScope: (candidate.consentScope as "persistent" | "one_shot" | null) ?? null
    };
    try {
      const work: Promise<unknown> =
        candidate.subjectType === "habit"
          ? runFit(db, { userId: candidate.userId, habitId: candidate.subjectId }, fence)
          : options.runResearch!(db, {
              userId: candidate.userId,
              abilityCode: candidate.subjectId
            });
      const result = await withTimeout(work, fitTimeoutMs);
      const completed = await db.modelFitJob.updateMany({
        where: lease,
        data: {
          status: "DONE",
          claimExpiresAt: null,
          leaseToken: null,
          notBefore: null,
          lastError: null,
          result: result as unknown as Prisma.InputJsonValue
        }
      });
      if (completed.count === 1) summary.completed++;
      else {
        // The fit transaction may have committed DONE together with its parameters.
        // Only count it when the persisted result is this attempt's own outcome.
        const current = await db.modelFitJob.findFirst({
          where: { id: candidate.id },
          select: { status: true, result: true }
        });
        if (current?.status === "DONE" && JSON.stringify(current.result) === JSON.stringify(result))
          summary.completed++;
      }
    } catch (error) {
      const message = (error instanceof Error ? error.message : "FIT_FAILED").slice(0, 200);
      const failed = await db.modelFitJob.updateMany({
        where: lease,
        data:
          attempts >= 3
            ? { status: "FAILED", claimExpiresAt: null, leaseToken: null, lastError: message }
            : {
                status: "PENDING",
                claimExpiresAt: null,
                leaseToken: null,
                notBefore: new Date(now.getTime() + retryDelayMs(attempts)),
                lastError: message
              }
      });
      summary.failed += failed.count;
    }
  }
  return summary;
}
