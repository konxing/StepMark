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
      event: { select: { occurredAt: true } },
      reviewStatus: true
    }
  });
  if (!existing) throw new ApiError(404, "NOT_FOUND");
  return { id, reflectionId, existing, userId: principal.userId };
}

/** Add the user's own rating to a completed action without changing its note or AI annotation. */
export async function POST(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, userId } = await target(request, context);
    const { initiationLevel } = await boundedJson(request, selfRatingSchema, 512);
    const db = getDb();
    const where = {
      id: reflectionId,
      habitId: id,
      habit: { userId, archivedAt: null },
      event: { habitId: id, eligible: true, completed: true }
    };
    const updated = await db.habitReflection.updateMany({
      where: { ...where, initiationLevel: null },
      data: { initiationLevel }
    });
    if (updated.count === 0) {
      const recorded = await db.habitReflection.findFirst({
        where,
        select: { initiationLevel: true }
      });
      if (!recorded) throw new ApiError(409, "SELF_RATING_REQUIRES_COMPLETED_ACTION");
      if (recorded.initiationLevel !== initiationLevel)
        throw new ApiError(409, "SELF_RATING_ALREADY_RECORDED");
    } else {
      await refreshHabitShadowSnapshot({ db, userId, habitId: id });
      await enqueueHabitFitCheck(db, {
        userId,
        habitId: id,
        source: "new_evidence",
        scope: `rating:${reflectionId}`
      });
      await enqueueHabitEvidenceResearch(db, {
        userId,
        habitId: id,
        source: "new_evidence"
      });
    }
    return NextResponse.json({ initiationLevel }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * Revoke consent for future processing and discard derived AI fields.
 * A request that is currently PROCESSING must report 409, not falsely promise
 * cancellation of an upstream request that may already have been sent.
 */
export async function PATCH(request: NextRequest, context: Context) {
  try {
    const { id, reflectionId, existing } = await target(request, context);
    if (existing.aiStatus === "PROCESSING") throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
    const result = await getDb().habitReflection.updateMany({
      where: { id: reflectionId, habitId: id, aiStatus: { not: "PROCESSING" } },
      data: {
        aiConsent: false,
        aiStatus: "DISABLED",
        aiLevel: null,
        aiConfidence: null,
        aiQuote: null,
        aiModelId: null,
        aiPromptVersion: null
      }
    });
    if (!result.count) throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
    return NextResponse.json(
      {
        ok: true,
        mayHaveBeenSentToProvider:
          existing.aiStatus === "COMPLETED" || existing.aiStatus === "FAILED",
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
    const { id, reflectionId, existing, userId } = await target(request, context);
    if (existing.aiStatus === "PROCESSING") throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
    const db = getDb();
    await db.$transaction(async (tx) => {
      const result = await tx.habitReflection.deleteMany({
        where: { id: reflectionId, habitId: id, aiStatus: { not: "PROCESSING" } }
      });
      if (!result.count) throw new ApiError(409, "AI_REQUEST_ALREADY_IN_FLIGHT");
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
    });
    return NextResponse.json(
      {
        ok: true,
        deletedFromStepMark: true,
        mayHaveBeenSentToProvider:
          existing.aiStatus === "COMPLETED" || existing.aiStatus === "FAILED"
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
      const previous = await tx.habitReflection.findFirst({
        where: { id: reflectionId, habitId: id, habit: { userId } },
        select: {
          revision: true,
          note: true,
          initiationLevel: true,
          executionLevel: true,
          timePrecision: true,
          observedAt: true,
          event: { select: { occurredAt: true } },
          reviewStatus: true
        }
      });
      if (!previous) throw new ApiError(404, "NOT_FOUND");
      if (previous.revision !== input.expectedRevision)
        throw new ApiError(409, "STALE_REFLECTION_REVISION");
      const data: Prisma.HabitReflectionUpdateManyMutationInput = {
        revision: { increment: 1 },
        reviewStatus: "user_confirmed"
      };
      if (input.note !== undefined) data.note = input.note;
      if (input.initiationLevel !== undefined) data.initiationLevel = input.initiationLevel;
      if (input.executionLevel !== undefined) data.executionLevel = input.executionLevel;
      if (input.timePrecision !== undefined) data.timePrecision = input.timePrecision;
      if (input.observedAt !== undefined)
        data.observedAt = input.observedAt ? new Date(input.observedAt) : null;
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
          reviewStatus: true,
          revision: true
        }
      });
    });
    return NextResponse.json({ reflection: updated }, { headers: { "Cache-Control": "no-store" } });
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
