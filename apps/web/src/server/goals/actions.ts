import type { SafeGoalAction } from "../assistant-goal-command";
import { ApiError } from "../security";
import { addGoalLink } from "./links";
import { createGoal } from "./plan";
import { reportedGoalUnit } from "./grounding";
import { correctGoalEvidence, recordGoalProgress } from "./progress";
import { requireOwnedGoal } from "./shared";
import { changeGoalStatus } from "./status";
import type { GoalProgressRequest, GoalTx } from "./types";

export function goalActionToProgressRequest(
  action: SafeGoalAction,
  requestId: string,
  messageDigest: string,
  modelId: string
): GoalProgressRequest | null {
  if (action.op !== "record_progress" || !action.goalId || !action.kind || !action.quote) {
    return null;
  }

  return {
    goalId: action.goalId,
    requestId,
    messageDigest,
    kind: action.kind,
    quote: action.quote,
    content: action.content,
    progressValue: action.progressValue,
    progressKind: action.progressKind,
    understandingLevel: action.understandingLevel,
    issueText: action.issueText,
    occurredAt: action.occurredAt ? new Date(action.occurredAt) : null,
    timePrecision: action.timePrecision ?? "unknown",
    modelId,
    source: "assistant"
  };
}

async function resolveStageId(
  tx: GoalTx,
  userId: string,
  goalId: string,
  stageKey: string
): Promise<string> {
  const goal = await requireOwnedGoal(tx, userId, goalId);
  const stages = await tx.goalStage.findMany({
    where: { goalId: goal.id, planVersion: goal.planVersion }
  });
  const stage = stages.find((item) => item.stageKey === stageKey);
  if (!stage) {
    throw new ApiError(400, "GOAL_STAGE_MISMATCH");
  }
  return stage.id;
}

/** Execute an authorized goal action inside an existing transaction. */
export async function executeGoalAction(
  tx: GoalTx,
  args: {
    userId: string;
    requestId: string;
    messageDigest: string;
    action: SafeGoalAction;
    model: string;
  }
) {
  const { userId, requestId, messageDigest, action, model } = args;

  switch (action.op) {
    case "create_goal": {
      const goal = await createGoal(
        tx,
        userId,
        {
          title: action.title!,
          description: action.description,
          goalType: action.goalType ?? "open",
          progressMode: action.progressMode ?? "open",
          status: action.status === "ACTIVE" ? "ACTIVE" : "PENDING",
          completionCriterion: action.completionCriterion,
          quantityTotal: action.quantityTotal,
          quantityUnit: action.quantityUnit,
          dueDate: action.dueDate,
          stages: action.stages
        },
        "assistant"
      );
      return { op: action.op, goalId: goal.id, title: goal.title, status: goal.status };
    }

    case "record_progress": {
      const request = goalActionToProgressRequest(action, requestId, messageDigest, model);
      if (!request) throw new ApiError(400, "GOAL_PROGRESS_INVALID");

      if (!request.stageId && action.stageKey) {
        request.stageId = await resolveStageId(tx, userId, action.goalId!, action.stageKey);
      }

      // Return only the committed value and the current owned title. A model
      // can supply neither the display label nor the outcome of the write.
      const receipt = async (row: { id: string; quote: string; progressKind: string | null; progressValue: number | null },
        replayed: boolean) => {
        const goal = await requireOwnedGoal(tx, userId, request.goalId);
        const unit = row.progressValue === null ? null : goal.quantityUnit ?? reportedGoalUnit(row.quote, row.progressValue);
        return { op: "record_progress" as const, goalId: goal.id, title: goal.title, evidenceId: row.id, replayed,
          ...(unit && row.progressValue !== null && (row.progressKind === "absolute" || row.progressKind === "delta")
            ? { amount: { value: row.progressValue, kind: row.progressKind, unit } } : {}) };
      };
      if (action.kind === "correction") {
        if (
          !action.evidenceId ||
          !action.quote ||
          action.progressValue === null ||
          !action.progressKind
        )
          throw new ApiError(400, "GOAL_EVIDENCE_NOT_FOUND");
        const row = await correctGoalEvidence(
          tx,
          userId,
          request.goalId,
          action.evidenceId,
          {
            expectedRevision: 0,
            progressValue: action.progressValue,
            progressKind: action.progressKind
          },
          { requestId, messageDigest, quote: action.quote, modelId: model }
        );
        return receipt(row, false);
      }
      const row = await recordGoalProgress(tx, userId, request);
      return receipt(row, row.replayed);
    }

    case "change_status": {
      const goal = await changeGoalStatus(
        tx,
        userId,
        action.goalId!,
        action.status!,
        "assistant",
        action.quote ?? "状态变更"
      );
      return { op: action.op, goalId: goal.id, status: goal.status, replayed: goal.replayed };
    }

    case "link": {
      const link = await addGoalLink(
        tx,
        userId,
        action.goalId!,
        action.linkTargetType!,
        action.linkTargetId!,
        "supports"
      );
      return { op: action.op, goalId: action.goalId, linkId: link.id };
    }

    default:
      throw new ApiError(400, "GOAL_ACTION_INVALID");
  }
}
