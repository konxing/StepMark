import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { enqueueHabitFitCheck } from "@/server/model-fit-queue";
import { readPersonalModelAiConsent } from "@/server/personal-model-ai-consent";
import { readHabitPredictionDiagnostics } from "@/server/habit-prediction-diagnostics";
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
    const queued = await enqueueHabitFitCheck(db, {
      userId: principal.userId,
      habitId: id,
      source: "ai_request",
      scope: consentScope ?? "none",
      consentScope
    });
    const existing = queued
      ? null
      : await db.modelFitJob.findFirst({
          where: {
            userId: principal.userId,
            subjectType: "habit",
            subjectId: id,
            status: { in: ["PENDING", "CLAIMED"] }
          },
          orderBy: { createdAt: "desc" },
          select: { id: true, status: true }
        });
    // Fitting is deferred to the bounded worker; this request never calls the AI
    // or runs the grid/bootstrap computation.
    return NextResponse.json(
      {
        accepted: true,
        queued,
        jobId: existing?.id ?? null,
        status: existing?.status ?? (queued ? "PENDING" : "DEDUPLICATED"),
        consentScope
      },
      { status: 202, headers }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("habit-model-fit-status", principal.userId, 120, 60 * 60 * 1000);
    // Status reads are owner-scoped and never trigger a fit or an AI call.
    const db = getDb();
    const [job, prediction, diagnostics] = await Promise.all([
      db.modelFitJob.findFirst({
        where: { userId: principal.userId, subjectType: "habit", subjectId: id },
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          status: true,
          attempts: true,
          notBefore: true,
          lastError: true,
          result: true,
          createdAt: true,
          updatedAt: true
        }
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
      readHabitPredictionDiagnostics(db, { userId: principal.userId, habitId: id })
    ]);
    return NextResponse.json({ job, prediction, diagnostics }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
