import { ApiError } from "../security";
import { recalculateGoal } from "./progress";
import { lockOwnedGoal, requireOwnedGoal, validateStageDrafts } from "./shared";
import type { GoalCreateRequest, GoalStageDraft, GoalTx } from "./types";

export async function createGoal(
  tx: GoalTx,
  userId: string,
  input: GoalCreateRequest,
  source: string
) {
  const stages = input.stages ?? [];
  validateStageDrafts(stages);

  const duplicate = await tx.goal.findFirst({
    where: { userId, title: input.title, status: { notIn: ["CANCELLED", "ARCHIVED"] } }
  });
  if (duplicate) {
    throw new ApiError(409, "GOAL_ALREADY_EXISTS");
  }

  const goal = await tx.goal.create({
    data: {
      userId,
      title: input.title,
      description: input.description ?? null,
      goalType: input.goalType,
      status: input.status ?? "PENDING",
      completionCriterion: input.completionCriterion ?? null,
      progressMode: input.progressMode,
      quantityTotal: input.quantityTotal ?? null,
      quantityUnit: input.quantityUnit ?? null,
      dueDate: input.dueDate ? new Date(input.dueDate + "T00:00:00.000Z") : null
    }
  });

  for (const [index, stage] of stages.entries()) {
    await tx.goalStage.create({
      data: {
        goalId: goal.id,
        stageKey: stage.stageKey,
        title: stage.title,
        objective: stage.objective ?? null,
        content: stage.content ?? null,
        completionCriterion: stage.completionCriterion,
        dependsOn: stage.dependsOn ?? [],
        estimatedMinutes: stage.estimatedMinutes ?? null,
        weight: stage.weight ?? null,
        orderIndex: index,
        planVersion: 1,
        status: index === 0 ? "ACTIVE" : "PENDING"
      }
    });
  }

  await tx.goalPlanRevision.create({
    data: {
      goalId: goal.id,
      version: 1,
      reason: "初始计划",
      before: { stages: [] },
      after: { stages: stages.map((stage) => ({ ...stage })) },
      changedBy: source === "assistant" ? "AI" : "USER"
    }
  });

  await recalculateGoal(tx, goal.id);
  return tx.goal.findFirst({ where: { id: goal.id } });
}

export async function updateGoalPlan(
  tx: GoalTx,
  userId: string,
  goalId: string,
  stages: GoalStageDraft[],
  reason: string,
  changedBy: "AI" | "USER" | "SYSTEM",
  expectedRevision?: number
) {
  validateStageDrafts(stages);

  await lockOwnedGoal(tx, userId, goalId);
  const goal = await requireOwnedGoal(tx, userId, goalId);
  if (expectedRevision !== undefined && goal.revision !== expectedRevision) {
    throw new ApiError(409, "GOAL_STALE");
  }

  const allStages = await tx.goalStage.findMany({ where: { goalId } });
  const current = allStages.filter((stage: any) => stage.planVersion === goal.planVersion);
  const stageById = new Map(allStages.map((stage: any) => [stage.id, stage]));
  const evidence = await tx.goalProgressEvidence.findMany({
    where: { goalId, reviewStatus: "active" }
  });

  const evidencedKeys = new Set(
    evidence
      .filter((row: any) => row.stageId)
      .map((row: any) => stageById.get(row.stageId)?.stageKey)
      .filter(Boolean)
  );
  const nextKeys = new Set(stages.map((stage) => stage.stageKey));
  for (const key of evidencedKeys) {
    if (!nextKeys.has(key as string)) {
      throw new ApiError(409, "GOAL_PLAN_REMOVES_EVIDENCED_STAGE");
    }
  }

  const nextVersion = goal.planVersion + 1;

  for (const [index, stage] of stages.entries()) {
    await tx.goalStage.create({
      data: {
        goalId,
        stageKey: stage.stageKey,
        title: stage.title,
        objective: stage.objective ?? null,
        content: stage.content ?? null,
        completionCriterion: stage.completionCriterion,
        dependsOn: stage.dependsOn ?? [],
        estimatedMinutes: stage.estimatedMinutes ?? null,
        weight: stage.weight ?? null,
        orderIndex: index,
        planVersion: nextVersion,
        status: "PENDING"
      }
    });
  }

  await tx.goalPlanRevision.create({
    data: {
      goalId,
      version: nextVersion,
      reason,
      before: {
        planVersion: goal.planVersion,
        stages: current.map((stage: any) => ({
          stageKey: stage.stageKey,
          title: stage.title,
          weight: stage.weight,
          status: stage.status
        }))
      },
      after: { planVersion: nextVersion, stages: stages.map((stage) => ({ ...stage })) },
      changedBy
    }
  });

  await tx.goal.update({
    where: { id: goalId },
    data: { planVersion: { increment: 1 }, revision: { increment: 1 } }
  });

  await recalculateGoal(tx, goalId);
  return tx.goal.findFirst({ where: { id: goalId } });
}
