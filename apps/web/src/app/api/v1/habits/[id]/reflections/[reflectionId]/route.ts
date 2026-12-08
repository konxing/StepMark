import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { habitReflectionCorrectionSchema } from "@stepmark/contracts";
import type { Prisma } from "@/generated/prisma/client";
import { getDb } from "@/server/db";
import { refreshHabitShadowSnapshot } from "@/server/quant-snapshots";
import {
  enqueueHabitEvidenceResearch,
  enqueueHabitFitCheck
} from "@/server/model-fit/enqueue";
import { invalidateHabitPredictionEvidence } from "@/server/prediction-record-service";
import { cancelHabitAnnotation, tracksHabitAnnotation } from "@/server/habit-reflection-jobs";
import { lockGrowthEvidenceOwner } from "@/server/work-evidence-store";
import { projectLanguageCodedReflection } from "@/server/chat-automaticity";
import { reflectionObservedLocalDate } from "@/server/habit-reflection-date";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string; reflectionId: string }> };
const selfRatingSchema = z.object({ initiationLevel: z.number().int().min(0).max(4) }).strict();

async function target(request: NextRequest, context: Context) {
  const principal = await principalFromRequest(request);
  if (principal.kind === "WEB") requireSameOrigin(request);
  const { id, reflectionId } = await context.params;
  if (!z.uuid().safeParse(id).success || !z.uuid().safeParse(reflectionId).success)
    throw new ApiError(404, "NOT_FOUND");
  await enforceRateLimit("reflection-control-user", principal.userId, 30, 24 * 60 * 60 * 1000);
  const existing = await getDb().habitReflection.findFirst({
    where: { id: reflectionId, habitId: id, habit: { userId: principal.userId } },
    select: {
      id: true,
      aiStatus: true,
      aiConsent: true,
      revision: true,
      note: true,
      initiationLevel: true,
      executionLevel: true,
      timePrecision: true,
      observedAt: true,
      observedLocalDate: true,
      event: { select: { occurredAt: true } },
      reviewStatus: true,
      aiPromptVersion: true
    }
  });
  if (!existing) throw new ApiError(404, "NOT_FOUND");
  return { id, reflectionId, existing, userId: principal.userId };
}

/** Add the user's own rating to a completed action without changing its note or AI annotation. */
export async function POST(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, existing, userId } = await target(request, context);
    const { initiationLevel } = await boundedJson(request, selfRatingSchema, 512);
    const db = getDb();
    const where = {
      id: reflectionId,
      habitId: id,
      habit: { userId, archivedAt: null },
      event: { habitId: id, eligible: true, completed: true }
    };
    const updated = await db.$transaction(async tx => {
      await lockGrowthEvidenceOwner(tx, userId);
      const legacy = existing.aiPromptVersion === "literal-self-report-v1";
      const data = { initiationLevel, aiPromptVersion: "owner-rating-v1", reviewStatus: "user_confirmed",
        ...(legacy ? { revision: { increment: 1 } } : {}) };
      const changed = await tx.habitReflection.updateMany({
        where: { ...where, revision: existing.revision,
          ...(legacy ? { aiPromptVersion: "literal-self-report-v1" } : { initiationLevel: null }) }, data
      });
      if (changed.count && legacy) {
        await tx.auditLog.create({ data: { userId, action: "habit_reflection.correct", subject: reflectionId,
          details: { previous: { initiationLevel:existing.initiationLevel,aiPromptVersion:existing.aiPromptVersion }, next:data,
            revision:existing.revision+1 } } });
        await invalidateHabitPredictionEvidence(tx, { userId, habitId:id, evidenceId:reflectionId,
          previousAtMs:(existing.event?.occurredAt ?? existing.observedAt)?.getTime() ?? null, reason:"evidence_corrected" });
      }
      if (changed.count) {
        await refreshHabitShadowSnapshot({ db: tx, userId, habitId: id, invalidateParameters: legacy });
        await enqueueHabitFitCheck(tx, { userId, habitId: id, source: "new_evidence", scope: `rating:${reflectionId}` });
        await enqueueHabitEvidenceResearch(tx, { userId, habitId: id, source: "new_evidence" });
      }
      return changed;
    });
    if (updated.count === 0) {
      const recorded = await db.habitReflection.findFirst({
        where,
        select: { initiationLevel: true }
      });
      if (!recorded) throw new ApiError(409, "SELF_RATING_REQUIRES_COMPLETED_ACTION");
      if (recorded.initiationLevel !== initiationLevel)
        throw new ApiError(409, "SELF_RATING_ALREADY_RECORDED");
    }
    return NextResponse.json({ initiationLevel }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

const clearedAnnotation = { aiConsent: false, aiStatus: "DISABLED" as const, aiLevel: null, aiConfidence: null,
  aiQuote: null, aiModelId: null, aiPromptVersion: null };

const annotationState = { aiStatus: true, aiConsent: true, reviewedAt: true, revision: true, aiPromptVersion: true } as const;

/** Revoke local processing and discard derived data. An upstream request may already have been sent. */
export async function PATCH(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, userId } = await target(request, context);
    const mayHaveBeenSentToProvider = await getDb().$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, userId);
      const where = { id: reflectionId, habitId: id, habit: { userId } };
      const row = await tx.habitReflection.findFirst({ where, select: annotationState });
      if (!row) throw new ApiError(404, "NOT_FOUND");
      if (row.aiStatus === "PROCESSING" && !await tracksHabitAnnotation(tx, userId, reflectionId, row.revision)) {
        throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
      }
      if (row.aiConsent || row.aiStatus !== "DISABLED") await tx.habitReflection.updateMany({ where,
        data: { ...clearedAnnotation,
          ...(row.aiPromptVersion === "literal-self-report-v1" ? {aiPromptVersion:"literal-self-report-v1"} : {}),
          revision: { increment: 1 } } });
      await cancelHabitAnnotation(tx, userId, reflectionId);
      if (row.aiStatus === "COMPLETED") await refreshHabitShadowSnapshot({ db: tx, userId, habitId: id });
      return row.reviewedAt !== null || ["PROCESSING", "COMPLETED", "FAILED"].includes(row.aiStatus);
    });
    return NextResponse.json(
      {
        ok: true,
        mayHaveBeenSentToProvider,
        message:
          "Consent for further processing revoked. Previously transmitted text cannot be recalled."
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

/** Delete first-party diary and annotation; do not claim third-party erasure. */
export async function DELETE(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, userId } = await target(request, context);
    const db = getDb();
    const mayHaveBeenSentToProvider = await db.$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, userId);
      const where = { id: reflectionId, habitId: id, habit: { userId } };
      const existing = await tx.habitReflection.findFirst({
        where, select: { ...annotationState, observedAt: true, event: { select: { occurredAt: true } } }
      });
      if (!existing) throw new ApiError(404, "NOT_FOUND");
      if (existing.aiStatus === "PROCESSING" && !await tracksHabitAnnotation(tx, userId, reflectionId, existing.revision)) {
        throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
      }
      const result = await tx.habitReflection.deleteMany({
        where
      });
      if (!result.count) throw new ApiError(404, "NOT_FOUND");
      await cancelHabitAnnotation(tx, userId, reflectionId);
      await invalidateHabitPredictionEvidence(tx, {
        userId,
        habitId: id,
        evidenceId: reflectionId,
        previousAtMs: (existing.event?.occurredAt ?? existing.observedAt)?.getTime() ?? null,
        reason: "evidence_deleted"
      });
      await refreshHabitShadowSnapshot({ db: tx, userId, habitId: id, invalidateParameters: true });
      await enqueueHabitFitCheck(tx, {
        userId,
        habitId: id,
        source: "correction",
        scope: `deleted:${reflectionId}`
      });
      await enqueueHabitEvidenceResearch(tx, {
        userId,
        habitId: id,
        source: "correction"
      });
      return existing.reviewedAt !== null || ["PROCESSING", "COMPLETED", "FAILED"].includes(existing.aiStatus);
    });
    return NextResponse.json(
      {
        ok: true,
        deletedFromStepMark: true,
        mayHaveBeenSentToProvider
      },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

async function correctReflection(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, existing, userId } = await target(request, context);
    const input = await boundedJson(request, habitReflectionCorrectionSchema, 4096);
    if (existing.aiStatus === "PROCESSING") throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
    const db = getDb();
    const updated = await db.$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, userId);
      const previous = await tx.habitReflection.findFirst({
        where: { id: reflectionId, habitId: id, habit: { userId } },
        select: {
          revision: true,
          note: true,
          initiationLevel: true,
          executionLevel: true,
          timePrecision: true,
          observedAt: true,
          observedLocalDate: true,
          event: { select: { occurredAt: true } },
          reviewStatus: true,
          aiPromptVersion: true
        }
      });
      if (!previous) throw new ApiError(404, "NOT_FOUND");
      if (previous.revision !== input.expectedRevision)
        throw new ApiError(409, "STALE_REFLECTION_REVISION");
      const data: Prisma.HabitReflectionUpdateManyMutationInput = {
        revision: { increment: 1 },
        reviewStatus: "user_confirmed"
      };
      if (input.note !== undefined) {
        data.note = input.note;
        if (input.note !== previous.note) Object.assign(data, clearedAnnotation);
      }
      if (previous.aiPromptVersion === "literal-self-report-v1" && input.initiationLevel === undefined)
        data.aiPromptVersion = "literal-self-report-v1";
      if (input.initiationLevel !== undefined) {
        data.initiationLevel = input.initiationLevel;
        // This field is an explicit owner-selected number. Mere text/date edits
        // cannot convert legacy automatic language coding into a self-rating.
        data.aiPromptVersion = "owner-rating-v1";
      }
      if (input.executionLevel !== undefined) data.executionLevel = input.executionLevel;
      if (input.timePrecision !== undefined) data.timePrecision = input.timePrecision;
      if (input.observedAt !== undefined)
        data.observedAt = input.observedAt ? new Date(input.observedAt) : null;
      if (input.observedAt !== undefined || input.observedLocalDate !== undefined)
        data.observedLocalDate = reflectionObservedLocalDate(input, previous);
      const result = await tx.habitReflection.updateMany({
        where: {
          id: reflectionId,
          habitId: id,
          habit: { userId },
          revision: input.expectedRevision,
          aiStatus: { not: "PROCESSING" }
        },
        data
      });
      if (result.count !== 1) throw new ApiError(409, "STALE_REFLECTION_REVISION");
      await cancelHabitAnnotation(tx, userId, reflectionId);
      const nextObservedAt = input.observedAt === undefined
        ? previous.observedAt
        : input.observedAt
          ? new Date(input.observedAt)
          : null;
      await invalidateHabitPredictionEvidence(tx, {
        userId,
        habitId: id,
        evidenceId: reflectionId,
        previousAtMs: (previous.event?.occurredAt ?? previous.observedAt)?.getTime() ?? null,
        nextAtMs: (previous.event?.occurredAt ?? nextObservedAt)?.getTime() ?? null,
        reason: "evidence_corrected"
      });
      await tx.auditLog.create({
        data: {
          userId,
          action: "habit_reflection.correct",
          subject: reflectionId,
          details: { previous, next: data, revision: previous.revision + 1 }
        }
      });
      await refreshHabitShadowSnapshot({ db: tx, userId, habitId: id, invalidateParameters: true });
      await enqueueHabitFitCheck(tx, {
        userId,
        habitId: id,
        source: "correction",
        scope: `revision:${reflectionId}:${previous.revision + 1}`
      });
      await enqueueHabitEvidenceResearch(tx, {
        userId,
        habitId: id,
        source: "correction"
      });
      return tx.habitReflection.findUniqueOrThrow({
        where: { id: reflectionId },
        select: {
          id: true,
          note: true,
          initiationLevel: true,
          executionLevel: true,
          timePrecision: true,
          observedAt: true,
          observedLocalDate: true,
          reviewStatus: true,
          aiConsent: true,
          aiPromptVersion: true,
          revision: true
        }
      });
    });
    return NextResponse.json({ reflection: projectLanguageCodedReflection(updated) }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

/** WeChat uses PUT for both legacy consent revocation and versioned correction. */
export async function PUT(request: NextRequest, context: Context) {
  const probe = await request
    .clone()
    .json()
    .catch(() => null);
  if (probe && typeof probe === "object" && !Array.isArray(probe) && "expectedRevision" in probe) {
    return correctReflection(request, context);
  }
  return PATCH(request, context);
}
