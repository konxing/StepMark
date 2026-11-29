import { ApiError } from "../security";
import { lockOwnedGoal } from "./shared";
import type { GoalTx } from "./types";

const LINK_TARGET_TYPES = new Set(["habit", "ability", "work_evidence"]);

export async function addGoalLink(
  tx: GoalTx,
  userId: string,
  goalId: string,
  targetType: string,
  targetId: string,
  role: string
) {
  await lockOwnedGoal(tx, userId, goalId);

  if (targetType === "habit") {
    const habit = await tx.habit?.findFirst({ where: { id: targetId, userId } });
    if (!habit) throw new ApiError(404, "GOAL_LINK_TARGET_NOT_FOUND");
  }

  if (targetType === "work_evidence") {
    const work = await tx.workEvidence?.findFirst({ where: { id: targetId, userId } });
    if (!work) throw new ApiError(404, "GOAL_LINK_TARGET_NOT_FOUND");
  }

  if (targetType === "ability") {
    const ability = await tx.abilityEstimate?.findFirst({ where: { id: targetId, userId } });
    if (!ability) throw new ApiError(404, "GOAL_LINK_TARGET_NOT_FOUND");
  }

  if (!LINK_TARGET_TYPES.has(targetType)) {
    throw new ApiError(400, "GOAL_LINK_TARGET_INVALID");
  }

  const link = { goalId, targetType, targetId, role };
  return (await tx.goalLink.findFirst({ where: link })) ?? tx.goalLink.create({ data: link });
}
