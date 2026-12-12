import { randomUUID } from "node:crypto";
import { goalStatusSchema } from "@stepmark/contracts";
import { ApiError } from "../security";
import { recalculateGoal } from "./progress";
import { lockOwnedGoal, manualDigest, requireOwnedGoal } from "./shared";
import type { GoalTx } from "./types";

export async function changeGoalStatus(
  tx: GoalTx,
  userId: string,
  goalId: string,
  requestedStatus: string,
  source: string,
  quote = "状态变更"
) {
  const parsedStatus = goalStatusSchema.safeParse(requestedStatus);
  if (!parsedStatus.success) {
    throw new ApiError(400, "GOAL_INVALID_STATUS");
  }
  const status = parsedStatus.data;

  await lockOwnedGoal(tx, userId, goalId);
  const goal = await requireOwnedGoal(tx, userId, goalId);
  if (goal.status === status) return { ...goal, replayed: true };

  await tx.goal.update({
    where: { id: goalId },
    data: {
      status,
      archivedAt: status === "ARCHIVED" ? new Date() : null,
      revision: { increment: 1 }
    }
  });

  await tx.auditLog.create({
    data: {
      userId,
      action: "goal.status",
      subject: goalId,
      details: { from: goal.status, to: status, source }
    }
  });

  await tx.goalProgressEvidence.create({
    data: {
      goalId,
      userId,
      requestId: randomUUID(),
      messageDigest: manualDigest(`goal-status:${goalId}:${status}:${Date.now()}`),
      kind: "status_change",
      quote: quote.slice(0, 600),
      content: `${goal.status} -> ${status}`,
      source
    }
  });

  await recalculateGoal(tx, goalId);
  return { ...await requireOwnedGoal(tx, userId, goalId), replayed: false };
}
