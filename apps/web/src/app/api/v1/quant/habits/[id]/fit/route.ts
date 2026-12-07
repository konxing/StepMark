import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { enqueueHabitFitCheck, ModelFitQueueFullError } from "@/server/model-fit/enqueue";
import { readWorkerConfig } from "@/server/model-fit-worker-config";
import { readPersonalModelAiConsent } from "@/server/personal-model-ai-consent";
import { readHabitPredictionDiagnostics } from "@/server/habit-prediction-diagnostics";
import { readHierarchicalHabitProjection } from "@/server/research/hierarchical-habit-result";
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
const input = z.object({ consentToAI: z.boolean().optional() }).strict();
const headers = { "Cache-Control": "private, no-store" };

export async function POST(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    const body = await boundedJson(request, input, 512);
    await enforceRateLimit("habit-model-fit", principal.userId, 6, 60 * 60 * 1000);
    const db = getDb();
    const consent = await readPersonalModelAiConsent(db, principal.userId);
    const consentScope = consent.granted ? "persistent" : body.consentToAI ? "one_shot" : null;
    const receipt = await db.$transaction((tx) => enqueueHabitFitCheck(tx, {
      userId: principal.userId,
      habitId: id,
      source: "ai_request",
      scope: consentScope ?? "none",
      consentScope,
      maxQueueDepth: readWorkerConfig().maxQueueDepth
    }));
    if (!receipt) throw new ApiError(404, "NOT_FOUND");
    // Fitting is deferred to the bounded worker; this request never calls the AI
    // or runs the grid/bootstrap computation.
    return NextResponse.json(
      {
        accepted: true,
        queued: !receipt.merged,
        jobId: receipt.jobId,
        status: receipt.status,
        consentScope: receipt.consentScope,
        merged: receipt.merged
      },
      { status: 202, headers }
    );
  } catch (error) {
    if (error instanceof ModelFitQueueFullError) {
      return errorResponse(new ApiError(429, "MODEL_FIT_QUEUE_FULL", 30));
    }
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    // A same-origin browser GET omits Origin and supplies Fetch Metadata.
    if (principal.kind === "WEB" &&
        (request.headers.has("origin") || request.headers.get("sec-fetch-site") !== "same-origin")) {
      requireSameOrigin(request);
    }
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("habit-model-fit-status", principal.userId, 120, 60 * 60 * 1000);
    // Status reads are owner-scoped and never trigger a fit or an AI call.
    const db = getDb();
    const jobSelection = {
      id: true,
      status: true,
      attempts: true,
      notBefore: true,
      lastError: true,
      result: true,
      createdAt: true,
      updatedAt: true
    } as const;
    const [job, dual, fusion, prediction, diagnostics, hierarchical] = await Promise.all([
      db.modelFitJob.findFirst({
        where: {
          userId: principal.userId,
          subjectType: "habit",
          subjectId: id,
          jobType: { in: ["habit_fit", "fit"] }
        },
        orderBy: { createdAt: "desc" },
        select: jobSelection
      }),
      db.modelFitJob.findFirst({
        where: {
          userId: principal.userId,
          subjectType: "habit",
          subjectId: id,
          modelCode: "habit-dual-v1",
          jobType: "dual_habit_research"
        },
        orderBy: { updatedAt: "desc" },
        select: jobSelection
      }),
      db.modelFitJob.findFirst({
        where: {
          userId: principal.userId,
          subjectType: "habit",
          subjectId: id,
          modelCode: "stacking-time-v1",
          jobType: "prediction_fusion"
        },
        orderBy: { updatedAt: "desc" },
        select: jobSelection
      }),
      db.predictionRecord.findFirst({
        where: { userId: principal.userId, subjectType: "habit", subjectId: id },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          targetDefinition: true,
          modelCode: true,
          parameterVersion: true,
          predictedAt: true,
          targetFrom: true,
          targetThrough: true,
          distribution: true,
          status: true
        }
      }),
      readHabitPredictionDiagnostics(db, { userId: principal.userId, habitId: id }),
      readHierarchicalHabitProjection(db, principal.userId, id)
    ]);
    return NextResponse.json({
      job,
      researchJobs: { dual, fusion, ...(hierarchical ? { hierarchical } : {}) },
      prediction,
      diagnostics
    }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
