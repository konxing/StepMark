import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { ModelFitQueueFullError } from "@/server/model-fit-queue-budget";
import { requestHierarchicalHabitStudy } from "@/server/research/hierarchical-habit-application";
import { hierarchicalHabitRequest } from "@/server/research/hierarchical-habit-input";
import { HierarchicalHabitUnavailable } from "@/server/research/hierarchical-habit-repository";
import {
  ApiError, boundedJson, enforceRateLimit, errorResponse, principalFromRequest, requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, context: Context) {
  try {
    const { userId, kind } = await principalFromRequest(request);
    if (kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("hierarchical-habit-research", userId, 6, 60 * 60 * 1000);
    const input = await boundedJson(request, hierarchicalHabitRequest, 64 * 1024);
    const receipt = await requestHierarchicalHabitStudy(getDb(), userId, id.toLowerCase(), input);
    if (!receipt) throw new ApiError(404, "NOT_FOUND");
    return NextResponse.json({
      accepted: true, queued: !receipt.deduplicated, jobId: receipt.jobId, status: receipt.status,
      jobRevision: receipt.jobRevision, adoptionAllowed: false
    }, { status: 202, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    if (error instanceof ModelFitQueueFullError) {
      return errorResponse(new ApiError(429, "MODEL_FIT_QUEUE_FULL", 30));
    }
    if (error instanceof HierarchicalHabitUnavailable) {
      const hidden = error.code.endsWith("_NOT_FOUND") || error.code === "HIERARCHICAL_TOPIC_UNAVAILABLE";
      return errorResponse(new ApiError(hidden ? 404 : 409, hidden ? "NOT_FOUND" : error.code));
    }
    return errorResponse(error);
  }
}
