import { NextRequest, NextResponse } from "next/server";
import { goalPatchSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { desktopGoalStatusAllowed } from "@/server/desktop-access";
import { changeGoalStatus, getGoalDetail, lockOwnedGoal } from "@/server/goal-service";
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

export async function GET(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    const { id } = await context.params;
    const detail = await getGoalDetail(getDb(), principal.userId, id);
    return NextResponse.json(detail, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PATCH(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    const input = await boundedJson(request, goalPatchSchema);
    if (principal.kind === "DESKTOP" && !desktopGoalStatusAllowed(input)) {
      throw new ApiError(403, "DESKTOP_SCOPE_DENIED");
    }
    await enforceRateLimit("goal-patch", principal.userId, 30, 60 * 60 * 1000);
    const db = getDb();
    const updated = await db.$transaction(async (tx) => {
      await lockOwnedGoal(tx, principal.userId, id);
      const goal = await tx.goal.findFirst({ where: { id, userId: principal.userId } });
      if (!goal) throw new ApiError(404, "GOAL_NOT_FOUND");
      if (goal.revision !== input.expectedRevision) throw new ApiError(409, "GOAL_STALE");
      if (input.title && input.title !== goal.title) {
        const duplicate = await tx.goal.findFirst({
          where: {
            userId: principal.userId,
            title: input.title,
            status: { notIn: ["CANCELLED", "ARCHIVED"] },
            id: { not: id }
          }
        });
        if (duplicate) throw new ApiError(409, "GOAL_ALREADY_EXISTS");
      }
      const statusChanged = !!input.status && input.status !== goal.status;
      if (statusChanged)
        await changeGoalStatus(tx, principal.userId, id, input.status!, "user", "界面状态操作");
      const fields: Record<string, unknown> = statusChanged ? {} : { revision: { increment: 1 } };
      if (input.title !== undefined) fields.title = input.title;
      if (input.description !== undefined) fields.description = input.description;
      if (input.completionCriterion !== undefined)
        fields.completionCriterion = input.completionCriterion;
      if (input.dueDate !== undefined)
        fields.dueDate = input.dueDate === null ? null : new Date(input.dueDate + "T00:00:00.000Z");
      return tx.goal.update({ where: { id }, data: fields });
    });
    return NextResponse.json({ goal: updated }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}

/** wx.request does not support PATCH; expose the same handler as PUT for the mini-program. */
export { PATCH as PUT };
