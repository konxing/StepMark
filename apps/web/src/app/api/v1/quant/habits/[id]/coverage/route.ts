import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { readHabitEvidenceCoverage } from "@/server/habit-evidence-coverage";
import {
  ApiError,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const headers = { "Cache-Control": "private, no-store" };

/** Owner-scoped evidence coverage; never calls the AI or triggers a fit. */
export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("habit-evidence-coverage", principal.userId, 120, 60 * 60 * 1000);
    const coverage = await readHabitEvidenceCoverage(getDb(), {
      userId: principal.userId,
      habitId: id
    });
    if (!coverage) throw new ApiError(404, "NOT_FOUND");
    return NextResponse.json(coverage, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
