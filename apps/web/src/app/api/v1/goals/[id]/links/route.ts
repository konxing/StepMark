import { NextRequest, NextResponse } from "next/server";
import { goalLinkCreateSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { addGoalLink } from "@/server/goal-service";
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

export async function POST(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    const input = await boundedJson(request, goalLinkCreateSchema);
    await enforceRateLimit("goal-link", principal.userId, 30, 60 * 60 * 1000);
    const link = await getDb().$transaction((tx) =>
      addGoalLink(
        tx,
        principal.userId,
        id,
        input.targetType,
        input.targetId,
        input.role ?? "supports"
      )
    );
    return NextResponse.json({ link }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    const { id } = await context.params;
    const goal = await getDb().goal.findFirst({ where: { id, userId: principal.userId } });
    if (!goal) throw new ApiError(404, "GOAL_NOT_FOUND");
    const links = await getDb().goalLink.findMany({
      where: { goalId: id },
      orderBy: { createdAt: "desc" },
      take: 100
    });
    return NextResponse.json({ links }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
