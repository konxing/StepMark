import { NextRequest, NextResponse } from "next/server";
import { goalPlanPutSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { updateGoalPlan } from "@/server/goal-service";
import {
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

export async function PUT(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    const input = await boundedJson(request, goalPlanPutSchema);
    await enforceRateLimit("goal-plan", principal.userId, 20, 60 * 60 * 1000);
    const goal = await getDb().$transaction((tx) =>
      updateGoalPlan(
        tx,
        principal.userId,
        id,
        input.stages,
        input.reason,
        "USER",
        input.expectedRevision
      )
    );
    return NextResponse.json({ goal }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
