import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { AiCapacityError, withAiAdmission } from "./ai-admission";
import { judgeHabitNote, type HabitNoteAnnotation } from "./habit-ai";
import { withModelFitQueueBudget } from "./model-fit-queue-budget";
import type { JobHandler, JobLease, QueueAttempt } from "./model-fit/contracts";
import { finishClaim } from "./model-fit/job-store";
import { refreshHabitShadowSnapshot } from "./quant-snapshots";
import { lockGrowthEvidenceOwner } from "./work-evidence-store";

export const HABIT_NOTE_JOB = "habit_note_ai";
const annotationModel = "habit-note-annotation-v2";
const cancelled = "HABIT_REFLECTION_AUTHORIZATION_CHANGED";
const failed = "HABIT_REFLECTION_AI_FAILED";

const noteJobKey = (id: string, revision: number) => `habit-note:${id}:${revision}`;

export async function tracksHabitAnnotation(tx: Pick<Prisma.TransactionClient, "modelFitJob">,
  userId: string, reflectionId: string, revision: number) {
  return Boolean(await tx.modelFitJob.findFirst({
    where: { userId, subjectId: reflectionId, requestedRevision: revision, jobType: HABIT_NOTE_JOB,
      dedupeKey: noteJobKey(reflectionId, revision) },
    select: { id: true }
  }));
}

export async function enqueuePendingHabitAnnotations(db: PrismaClient, maxDepth: number, signal?: AbortSignal) {
  if (signal?.aborted) return 0;
  return db.$transaction(async (tx) => {
    const older = await tx.habitReflection.findMany({ where: { aiConsent: true, aiStatus: "PROCESSING",
      reviewedAt: { lt: new Date(Date.now() - 20 * 60_000) } },
      orderBy: { reviewedAt: "asc" }, take: 8, select: { id: true, reviewedAt: true } });
    for (const row of older) await tx.habitReflection.updateMany({ where: { id: row.id, aiStatus: "PROCESSING", reviewedAt: row.reviewedAt },
      data: { aiStatus: "FAILED", reviewedAt: new Date() } });
    if (signal?.aborted) return 0;
    // Already represented revisions must not hide newer notes behind the scan cap.
    const rows = await tx.$queryRaw<{ id: string; userId: string; revision: number }[]>`
      SELECT reflection.id, habit."userId", reflection.revision
      FROM "HabitReflection" AS reflection
      JOIN "Habit" AS habit ON habit.id = reflection."habitId" AND habit."archivedAt" IS NULL
      JOIN "User" AS owner ON owner.id = habit."userId" AND owner."deletedAt" IS NULL
      WHERE reflection."aiStatus" = 'PENDING' AND reflection."aiConsent" AND reflection.note IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM "ModelFitJob" WHERE "dedupeKey" =
          'habit-note:' || reflection.id::text || ':' || reflection.revision::text)
      ORDER BY reflection."createdAt", reflection.id LIMIT 8
    `;
    if (!rows.length) return 0;
    return withModelFitQueueBudget(tx, maxDepth, async (_writer, full) => {
      if (full || signal?.aborted) return 0;
      const depth = await tx.modelFitJob.count({ where: { status: { in: ["PENDING", "CLAIMED"] } } });
      const queued = await tx.modelFitJob.createMany({ skipDuplicates: true, data: rows.slice(0, Math.max(0, maxDepth - depth))
        .map(({ id, userId, revision }) => ({ userId, subjectId: id, subjectType: "reflection", jobType: HABIT_NOTE_JOB,
          requestSource: "reflection_consent", modelCode: annotationModel, requestedRevision: revision,
          dedupeKey: noteJobKey(id, revision), priority: 0 })) });
      return queued.count;
    });
  });
}

export async function cancelHabitAnnotation(tx: Pick<Prisma.TransactionClient, "modelFitJob">, userId: string, reflectionId: string) {
  const where = { userId, subjectId: reflectionId, subjectType: "reflection", jobType: HABIT_NOTE_JOB };
  await tx.modelFitJob.updateMany({ where: { ...where, status: "PENDING" }, data: { status: "CANCELLED", notBefore: null } });
  await tx.modelFitJob.updateMany({ where: { ...where, status: "CLAIMED", cancelRequestedAt: null }, data: { cancelRequestedAt: new Date() } });
}

const unavailable = () => new Error(cancelled);

function attemptScope({ job, fence }: QueueAttempt) {
  const lease: JobLease = { id: job.id, status: "CLAIMED", attempts: fence.attempt, leaseToken: fence.leaseToken };
  const reflection = { id: job.subjectId, revision: job.requestedRevision, aiConsent: true,
    habit: { userId: job.userId, archivedAt: null, user: { deletedAt: null } } } as const;
  return { lease, reflection };
}

async function annotate(attempt: QueueAttempt, judge: typeof judgeHabitNote) {
  const { db, job, fence } = attempt;
  const { lease, reflection } = attemptScope(attempt);
  const startedAt = new Date();
  const jobFence = () => ({ ...lease, requestedRevision: job.requestedRevision, cancelRequestedAt: null, claimExpiresAt: { gt: new Date() } });
  let prepared: { habitId: string; note: string } | undefined;
  try {
    const result = await withAiAdmission(db, "background", fence.signal, async (admission) => {
      const row = await db.$transaction(async (tx) => {
        await lockGrowthEvidenceOwner(tx, job.userId);
        if (fence.signal.aborted || !await tx.modelFitJob.findFirst({ where: jobFence(), select: { id: true } })) throw unavailable();
        const note = await tx.habitReflection.findFirst({ where: reflection, select: { note: true, habitId: true, aiStatus: true } });
        if (!note?.note) throw unavailable();
        if (note.aiStatus === "PROCESSING") {
          await tx.habitReflection.updateMany({ where: { ...reflection, aiStatus: "PROCESSING" }, data: { aiStatus: "FAILED" } });
          return null;
        }
        if (note.aiStatus !== "PENDING") throw unavailable();
        const changed = await tx.habitReflection.updateMany({ where: { ...reflection, aiStatus: "PENDING" },
          data: { aiStatus: "PROCESSING", reviewedAt: startedAt } });
        if (!changed.count) throw unavailable();
        return { habitId: note.habitId, note: note.note };
      });
      if (!row) throw new Error(failed);
      prepared = row;
      return judge(row.note, { signal: fence.signal, admission, beforeSend: async () => {
        const stillAllowed = await db.habitReflection.findFirst({ where: { ...reflection, aiStatus: "PROCESSING", reviewedAt: startedAt },
          select: { id: true } });
        if (!stillAllowed || !await db.modelFitJob.findFirst({ where: jobFence(), select: { id: true } })) throw unavailable();
      } });
    });
    await db.$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, job.userId);
      if (fence.signal.aborted) throw unavailable();
      const changed = await tx.habitReflection.updateMany({ where: { ...reflection, aiStatus: "PROCESSING", reviewedAt: startedAt },
        data: annotationFields(result, new Date()) });
      if (!changed.count || !prepared) throw unavailable();
      await refreshHabitShadowSnapshot({ db: tx, userId: job.userId, habitId: prepared.habitId });
      const completed = await finishClaim(tx, { job, lease }, { requireJobIdentity: true,
        data: { result: { annotated: true, usable: result.level !== null } } }, new Date());
      if (completed.count !== 1) throw unavailable();
    });
    return { annotated: true, usable: result.level !== null };
  } catch (error) {
    if (prepared) await db.habitReflection.updateMany({ where: { ...reflection, aiStatus: "PROCESSING", reviewedAt: startedAt },
      data: { aiStatus: "FAILED", reviewedAt: new Date() } });
    if (error instanceof AiCapacityError && !prepared) throw error;
    if (error instanceof Error && error.message === cancelled) throw error;
    throw new Error(failed);
  }
}

function annotationFields(result: HabitNoteAnnotation, now: Date) {
  return { aiStatus: "COMPLETED" as const, aiLevel: result.level, aiConfidence: result.confidence,
    aiQuote: result.quote, aiModelId: result.modelId, aiPromptVersion: result.promptVersion, reviewedAt: now };
}

export function createHabitAnnotationHandler(judge = judgeHabitNote): JobHandler {
  return { matches: (job) => job.subjectType === "reflection" && job.modelCode === annotationModel,
    available: true, commitsDuringRun: true,
    terminalStatus: (error) => error instanceof Error && error.message === cancelled ? "CANCELLED" :
      error instanceof Error && error.message === failed ? "SKIPPED" : undefined,
    deferUntil: (error, now) => error instanceof AiCapacityError ? new Date(now.getTime() + error.retryAfter * 1000) : undefined,
    prepare: (attempt) => ({ run: () => annotate(attempt, judge), completion: () => ({ data: {} }) }) };
}
