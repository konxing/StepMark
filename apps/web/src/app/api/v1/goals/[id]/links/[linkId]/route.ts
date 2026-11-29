import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import {
  ApiError,
  errorResponse,
  principalFromRequest,
  requireSameOrigin,
  enforceRateLimit
} from "@/server/security";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string; linkId: string }> };

export async function DELETE(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id, linkId } = await context.params;
    await enforceRateLimit("goal-link-delete", principal.userId, 30, 60 * 60 * 1000);
    const db = getDb();
    const link = await db.goalLink.findFirst({
      where: { id: linkId, goal: { userId: principal.userId } }
    });
    if (!link || link.goalId !== id) throw new ApiError(404, "GOAL_LINK_NOT_FOUND");
    await db.goalLink.delete({ where: { id: linkId } });
    return NextResponse.json({ ok: true }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
