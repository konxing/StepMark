import { NextRequest, NextResponse } from "next/server";
import { goalCreateSchema, goalStatusSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { createGoal, listGoals } from "@/server/goal-service";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
export const runtime = "nodejs";

const offsetSchema = /^(0|[1-9][0-9]{0,5})$/;

export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const params = new URL(request.url).searchParams;
    const rawStatus = params.get("status");
    const status = rawStatus === null ? undefined : goalStatusSchema.safeParse(rawStatus);
    if (status !== undefined && !status.success) throw new ApiError(400, "GOAL_INVALID_STATUS");
    const rawOffset = params.get("offset") ?? "0";
    if (!offsetSchema.test(rawOffset)) throw new ApiError(400, "INVALID_OFFSET");
    const offset = Number(rawOffset);
    if (offset > 100000) throw new ApiError(400, "OFFSET_TOO_LARGE");
    const { items, nextOffset } = await listGoals(getDb(), principal.userId, {
      status: status?.success ? status.data : undefined,
      offset
    });
    return NextResponse.json(
      { items, nextOffset },
      { headers: { "Cache-Control": "private, no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const input = await boundedJson(request, goalCreateSchema);
    await enforceRateLimit("goal-create", principal.userId, 30, 60 * 60 * 1000);
    const goal = await getDb().$transaction((tx) =>
      createGoal(
        tx,
        principal.userId,
        {
          title: input.title,
          description: input.description ?? null,
          goalType: input.goalType,
          progressMode: input.progressMode,
          status: input.status ?? "PENDING",
          completionCriterion: input.completionCriterion ?? null,
          quantityTotal: input.quantityTotal ?? null,
          quantityUnit: input.quantityUnit ?? null,
          dueDate: input.dueDate ?? null,
          stages: input.stages ?? null
        },
        "user"
      )
    );
    return NextResponse.json({ goal }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
