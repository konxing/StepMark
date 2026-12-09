import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { observationCorrectionSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { refreshHabitShadowSnapshot } from "@/server/quant-snapshots";
import { invalidateHabitPredictionEvidence } from "@/server/prediction-record-service";
import { enqueueHabitEvidenceResearch } from "@/server/model-fit/enqueue";
import { readHabitPracticeContext, refreshHabitAbilityPractice } from "@/server/habit-training-evidence";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
function outcomeFromBooleans(eligible: boolean, completed: boolean): "DONE" | "MISSED" | "NO_CUE" {
  return eligible ? (completed ? "DONE" : "MISSED") : "NO_CUE";
}
function outcomeFromInput(
  value: "done" | "missed" | "no_cue" | "unknown" | undefined,
  eligible: boolean,
  completed: boolean
): "DONE" | "MISSED" | "NO_CUE" | "UNKNOWN" {
  if (value)
    return ({ done: "DONE", missed: "MISSED", no_cue: "NO_CUE", unknown: "UNKNOWN" } as const)[
      value
    ];
  return outcomeFromBooleans(eligible, completed);
}

/** Read an owned event and an intentionally bounded page of its audit trail.
 * Archived habits remain available for data subject access. Pagination is
 * ordered newest first; the full trail is also available via account export.
 */
export async function GET(request: NextRequest, ctx: Context) {
  try {
    const principal = await principalFromRequest(request);
    const { id } = await ctx.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    const rawOffset = new URL(request.url).searchParams.get("offset") ?? "0";
    if (!/^(0|[1-9][0-9]{0,5})$/.test(rawOffset) || Number(rawOffset) > 100000)
      throw new ApiError(400, "INVALID_OFFSET");
    const offset = Number(rawOffset);
    const db = getDb();
    const event = await db.habitEvent.findFirst({
      where: { id, habit: { userId: principal.userId } },
      select: {
        id: true,
        habitId: true,
        opportunityKey: true,
        eligible: true,
        completed: true,
        outcomeState: true,
        contextTag: true,
        occurredAt: true,
        createdAt: true,
        revision: true
      }
    });
    if (!event) throw new ApiError(404, "NOT_FOUND");
    const rows = await db.habitEventCorrection.findMany({
      where: { eventId: event.id },
      orderBy: [{ revision: "desc" }, { id: "asc" }],
      skip: offset,
      take: 21,
      select: {
        id: true,
        revision: true,
        previousEligible: true,
        previousCompleted: true,
        updatedEligible: true,
        updatedCompleted: true,
        previousOutcomeState: true,
        updatedOutcomeState: true,
        contextTag: true,
        source: true,
        correctedAt: true
      }
    });
    return NextResponse.json(
      { event, corrections: rows.slice(0, 20), nextOffset: rows.length > 20 ? offset + 20 : null },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

/**
 * Correct a previously recorded opportunity without destroying its history.
 * A single revision is a compare-and-swap transaction, so concurrent clients
 * cannot silently overwrite one another's updates.
 */
export async function PUT(request: NextRequest, ctx: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await ctx.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    const input = await boundedJson(request, observationCorrectionSchema);
    await enforceRateLimit("opportunity-correction", principal.userId, 30, 60 * 60 * 1000);
    const db = getDb();
    const previous = await db.habitEvent.findFirst({
      where: { id, habit: { userId: principal.userId, archivedAt: null } },
      select: {
        id: true,
        habitId: true,
        opportunityKey: true,
        eligible: true,
        completed: true,
        outcomeState: true,
        contextTag: true,
        occurredAt: true,
        createdAt: true,
        revision: true,
        context: true,
        reflection: { select: { id: true } }
      }
    });
    if (!previous) throw new ApiError(404, "NOT_FOUND");
    if (previous.revision !== input.expectedRevision)
      throw new ApiError(409, "STALE_OPPORTUNITY_REVISION");
    const previousState =
      previous.outcomeState ?? outcomeFromBooleans(previous.eligible, previous.completed);
    const updatedState = outcomeFromInput(input.outcomeState, input.eligible, input.completed);
    const updatedContext = input.contextTag ?? previous.contextTag;
    if (
      previous.eligible === input.eligible &&
      previous.completed === input.completed &&
      previousState === updatedState &&
      previous.contextTag === updatedContext
    ) {
      const { context: _context, ...event } = previous;
      return NextResponse.json(
        { event, unchanged: true },
        { headers: { "Cache-Control": "no-store" } }
      );
    }
    // Do not invalidate a diary or in-flight vendor consent without explicit user action.
    if (previous.reflection && updatedState !== "DONE")
      throw new ApiError(409, "DELETE_LINKED_REFLECTION_FIRST");
    const event = await db.$transaction(async (tx) => {
      const updated = await tx.habitEvent.updateMany({
        where: {
          id,
          revision: input.expectedRevision,
          habit: { userId: principal.userId, archivedAt: null },
          ...(updatedState === "DONE" ? {} : { reflection: { is: null } })
        },
        data: {
          eligible: input.eligible,
          completed: input.completed,
          outcomeState: updatedState,
          contextTag: updatedContext,
          revision: { increment: 1 }
        }
      });
      if (updated.count !== 1) throw new ApiError(409, "STALE_OPPORTUNITY_REVISION");
      await tx.habitEventCorrection.create({
        data: {
          eventId: id,
          revision: input.expectedRevision + 1,
          previousEligible: previous.eligible,
          previousCompleted: previous.completed,
          updatedEligible: input.eligible,
          updatedCompleted: input.completed,
          previousOutcomeState: previousState,
          updatedOutcomeState: updatedState,
          contextTag: updatedContext,
          source: principal.kind === "WEB" ? "web" : "wechat"
        }
      });
      await invalidateHabitPredictionEvidence(tx, {
        userId: principal.userId,
        habitId: previous.habitId,
        evidenceId: previous.reflection?.id ?? id,
        previousAtMs: previous.occurredAt.getTime(),
        reason: "evidence_corrected"
      });
      await refreshHabitShadowSnapshot({
        db: tx,
        userId: principal.userId,
        habitId: previous.habitId,
        invalidateParameters: true
      });
      await enqueueHabitEvidenceResearch(tx, {
        userId: principal.userId,
        habitId: previous.habitId,
        source: "correction"
      });
      if (readHabitPracticeContext(previous.context)) {
        await refreshHabitAbilityPractice(tx, principal.userId, previous.habitId);
      }
      return tx.habitEvent.findUniqueOrThrow({
        where: { id },
        select: {
          id: true,
          habitId: true,
          opportunityKey: true,
          eligible: true,
          completed: true,
          outcomeState: true,
          contextTag: true,
          occurredAt: true,
          createdAt: true,
          revision: true
        }
      });
    });
    return NextResponse.json(
      { event, unchanged: false },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
