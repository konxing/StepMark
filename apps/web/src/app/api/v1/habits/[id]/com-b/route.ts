import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { comBHypothesesSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { readComBHypotheses, writeComBHypotheses } from "@/server/habit-com-b";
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
const input = z.object({ hypotheses: comBHypothesesSchema }).strict();
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("habit-com-b-read", principal.userId, 120, 60 * 60 * 1000);
    const report = await readComBHypotheses(getDb(), {
      userId: principal.userId,
      habitId: id
    });
    if (!report) throw new ApiError(404, "NOT_FOUND");
    return NextResponse.json(report, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await enforceRateLimit("habit-com-b-write", principal.userId, 30, 60 * 60 * 1000);
    const body = await boundedJson(request, input, 4096);
    const result = await writeComBHypotheses(getDb(), {
      userId: principal.userId,
      habitId: id,
      hypotheses: body.hypotheses
    });
    if (!result) throw new ApiError(404, "NOT_FOUND");
    return NextResponse.json(result, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
