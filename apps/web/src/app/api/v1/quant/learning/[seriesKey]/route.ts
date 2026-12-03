import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import { ModelFitQueueFullError } from "@/server/model-fit-queue-budget";
import { requestLearningDualStudy } from "@/server/research/learning-dual-application";
import { learningDualRequest, learningSeriesKey } from "@/server/research/learning-dual-input";
import { LearningDualUnavailable } from "@/server/research/learning-dual-repository";
import { readLearningDualProjection } from "@/server/research/learning-dual-result";
import { LEARNING_DUAL_MODEL as MODEL } from "@/server/research/research-job-definitions";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ seriesKey: string }> };
const headers = { "Cache-Control": "private, no-store" };

async function learningScope(request: NextRequest, context: Context) {
  const principal = await principalFromRequest(request);
  if (principal.kind === "WEB") requireSameOrigin(request);
  const parsed = learningSeriesKey.safeParse((await context.params).seriesKey);
  if (!parsed.success) throw new ApiError(404, "NOT_FOUND");
  return { principal, seriesKey: parsed.data };
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const { principal, seriesKey } = await learningScope(request, context);
    await enforceRateLimit("learning-dual-research", principal.userId, 6, 60 * 60 * 1000);
    const input = await boundedJson(request, learningDualRequest, 16 * 1024);
    const receipt = await requestLearningDualStudy(getDb(), principal.userId, seriesKey, input);
    return NextResponse.json({
      accepted: true,
      queued: !receipt.deduplicated,
      jobId: receipt.jobId,
      status: receipt.status,
      jobRevision: receipt.jobRevision,
      jobType: MODEL.jobType,
      subjectType: "learning",
      subjectId: seriesKey,
      ...(input.stage === "forecast" ? {
        targetRef: input.target.transfer
          ? `${input.target.taskId}@${input.target.taskVersion}`
          : `${input.taskId}@${input.taskVersion}`
      } : {}),
      adoptionAllowed: false
    }, { status: 202, headers });
  } catch (error) {
    if (error instanceof ModelFitQueueFullError) {
      return errorResponse(new ApiError(429, "MODEL_FIT_QUEUE_FULL", 30));
    }
    if (error instanceof LearningDualUnavailable) {
      const hidden = error.code === "LEARNING_FORECAST_NOT_FOUND" ||
        error.code === "LEARNING_TASK_VERSION_MISMATCH";
      return errorResponse(new ApiError(hidden ? 404 : 409, hidden ? "NOT_FOUND" : error.code));
    }
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const { principal, seriesKey } = await learningScope(request, context);
    await enforceRateLimit("learning-dual-research-status", principal.userId, 120, 60 * 60 * 1000);
    const research = await readLearningDualProjection(getDb(), principal.userId, seriesKey);
    return NextResponse.json({ research }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
