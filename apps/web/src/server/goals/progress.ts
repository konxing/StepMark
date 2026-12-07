import { randomUUID } from "node:crypto";
import {
  goalSummary,
  reportedStageRatio,
  stageProgress,
  type GoalEvidenceInput
} from "@stepmark/core";
import { ApiError } from "../security";
import {
  assertProgressPair,
  lockOwnedGoal,
  manualDigest,
  toEvidenceInput,
  toStageInput
} from "./shared";
import type { GoalEvidencePatchRequest, GoalProgressRequest, GoalTx } from "./types";

/**
 * Rebuild the goal's derived snapshot from active evidence and the current
 * plan version. Historical stage rows remain queryable by stable stageKey.
 */
export async function recalculateGoal(tx: GoalTx, goalId: string): Promise<void> {
  const goal = await tx.goal.findFirst({ where: { id: goalId } });
  if (!goal) {
    throw new ApiError(404, "GOAL_NOT_FOUND");
  }

  const allStages = await tx.goalStage.findMany({ where: { goalId } });
  const stages = allStages
    .filter((stage) => stage.planVersion === goal.planVersion)
    .sort((a, b) => a.orderIndex - b.orderIndex);
  const stageKeyById = new Map(allStages.map((stage: any) => [stage.id, stage.stageKey]));
  const ledger = await tx.goalProgressEvidence.findMany({
    where: { goalId },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }]
  });
  // A correction replaces the original observation at its original position.
  // The replacement retains its own creation timestamp for the audit history.
  const originalOrder = new Map<string, number>();
  const observations = ledger
    .map((row, index) => {
      const position = originalOrder.get(row.supersedesId) ?? index;
      originalOrder.set(row.id, position);
      return { row, position };
    })
    .filter(({ row }) => row.reviewStatus === "active")
    .sort((a, b) => a.position - b.position);
  const inputs: GoalEvidenceInput[] = [];
  const byStage = new Map<string, GoalEvidenceInput[]>();

  for (const { row, position } of observations) {
    const observation = toEvidenceInput({ ...row, createdAt: ledger[position]!.createdAt });
    inputs.push(observation);
    if (!row.stageId) continue;
    const stageKey = stageKeyById.get(row.stageId);
    if (!stageKey) continue;
    const list = byStage.get(stageKey) ?? [];
    list.push(observation);
    byStage.set(stageKey, list);
  }

  let activeAssigned = false;
  for (const stage of stages) {
    if (stage.status === "SKIPPED") continue;
    const rows = byStage.get(stage.stageKey) ?? [];
    const completed =
      goal.progressMode === "staged"
        ? reportedStageRatio(rows) >= 1
        : rows.some((row) => row.kind === "stage_complete");
    const status = completed ? "COMPLETED" : activeAssigned ? "PENDING" : "ACTIVE";
    if (status === "ACTIVE") activeAssigned = true;
    if (stage.status !== status) {
      await tx.goalStage.update({
        where: { id: stage.id },
        data: { status, revision: { increment: 1 } }
      });
      stage.status = status;
    }
  }

  const stagedFacts = stageProgress(stages.map(toStageInput), byStage);
  const summary = goalSummary({
    progressMode: goal.progressMode,
    quantityTotal: goal.quantityTotal ?? null,
    stages: stages.map(toStageInput),
    evidence: inputs,
    evidenceByStage: byStage
  });
  const currentStage = summary.currentStageKey
    ? stages.find((item: any) => item.stageKey === summary.currentStageKey)
    : undefined;

  await tx.goal.update({
    where: { id: goalId },
    data: {
      derivedProgress: {
        percent: summary.percent,
        completed: summary.completed,
        currentStageKey: summary.currentStageKey,
        completedStages: stagedFacts.completedStages,
        totalStages: stagedFacts.totalStages,
        openIssues: summary.openIssues,
        latestProgressAtMs: summary.latestProgressAtMs
      },
      currentStageId: currentStage?.id ?? null,
      nextAction: currentStage
        ? currentStage.content?.slice(0, 300) || `继续「${currentStage.title}」`
        : null
    }
  });
}

function assertStageProgressValue(
  progressMode: string,
  stageId: string | null | undefined,
  progressValue: number | null | undefined
) {
  if (progressMode === "staged" && stageId && (progressValue ?? 0) > 1) {
    throw new ApiError(400, "GOAL_STAGE_RATIO_INVALID");
  }
}

export async function recordGoalProgress(tx: GoalTx, userId: string, input: GoalProgressRequest) {
  const goal = await lockOwnedGoal(tx, userId, input.goalId);
  assertProgressPair(input.progressValue, input.progressKind);

  const existing = await tx.goalProgressEvidence.findFirst({
    where: {
      goalId: input.goalId,
      requestId: input.requestId
    }
  });
  if (existing) {
    if (existing.messageDigest !== input.messageDigest)
      throw new ApiError(409, "GOAL_REQUEST_ID_REUSED");
    return { ...existing, replayed: true, evidenceId: existing.id };
  }
  // Two chat turns can repeat the same dated feedback with different request IDs.
  if (input.source === "assistant" && input.occurredAt && input.timePrecision === "day") {
    const duplicate = await tx.goalProgressEvidence.findFirst({
      where: {
        goalId: input.goalId,
        userId,
        stageId: input.stageId ?? null,
        messageDigest: input.messageDigest,
        occurredAt: input.occurredAt,
        source: "assistant",
        kind: input.kind
      }
    });
    if (duplicate) return { ...duplicate, replayed: true, evidenceId: duplicate.id };
  }

  if (input.stageId) {
    const stages = await tx.goalStage.findMany({ where: { goalId: input.goalId } });
    if (
      !stages.some(
        (stage: any) => stage.id === input.stageId && stage.planVersion === goal.planVersion
      )
    ) {
      throw new ApiError(400, "GOAL_STAGE_MISMATCH");
    }
  }

  if (input.kind === "stage_complete" && !input.stageId)
    throw new ApiError(400, "GOAL_STAGE_REQUIRED");
  assertStageProgressValue(goal.progressMode, input.stageId, input.progressValue);

  const row = await tx.goalProgressEvidence.create({
    data: {
      goalId: input.goalId,
      stageId: input.stageId ?? null,
      userId,
      requestId: input.requestId,
      messageDigest: input.messageDigest,
      kind: input.kind,
      quote: input.quote,
      content: input.content ?? null,
      progressValue: input.progressValue ?? null,
      progressKind: input.progressKind ?? null,
      understandingLevel: input.understandingLevel ?? null,
      issueText: input.issueText ?? null,
      occurredAt: input.occurredAt ?? null,
      timePrecision: input.timePrecision ?? "unknown",
      aiSummary: input.aiSummary ?? null,
      modelId: input.modelId ?? null,
      source: input.source
    }
  });

  await recalculateGoal(tx, input.goalId);
  return { ...row, replayed: false, evidenceId: row.id };
}

export async function correctGoalEvidence(
  tx: GoalTx,
  userId: string,
  goalId: string,
  evidenceId: string,
  patch: GoalEvidencePatchRequest,
  assistant?: { requestId: string; messageDigest: string; quote: string; modelId: string }
) {
  const goal = await lockOwnedGoal(tx, userId, goalId);
  const row = await tx.goalProgressEvidence.findFirst({
    where: { id: evidenceId, userId, goalId }
  });
  if (!row) {
    throw new ApiError(404, "GOAL_EVIDENCE_NOT_FOUND");
  }
  if (row.reviewStatus !== "active" || row.revision !== patch.expectedRevision) {
    throw new ApiError(409, "GOAL_EVIDENCE_STALE");
  }

  const progressValue = patch.progressValue !== undefined ? patch.progressValue : row.progressValue;
  const progressKind = patch.progressKind !== undefined ? patch.progressKind : row.progressKind;
  assertProgressPair(progressValue, progressKind);

  if (patch.withdraw) {
    await tx.goalProgressEvidence.update({
      where: { id: evidenceId },
      data: { reviewStatus: "withdrawn", revision: { increment: 1 } }
    });
    await recalculateGoal(tx, row.goalId);
    return tx.goalProgressEvidence.findFirst({ where: { id: evidenceId } });
  }

  assertStageProgressValue(goal.progressMode, row.stageId, progressValue);
  await tx.goalProgressEvidence.update({
    where: { id: evidenceId },
    data: { reviewStatus: "corrected", revision: { increment: 1 } }
  });

  const replacement = await tx.goalProgressEvidence.create({
    data: {
      goalId: row.goalId,
      stageId: row.stageId,
      userId,
      requestId: assistant?.requestId ?? randomUUID(),
      messageDigest:
        assistant?.messageDigest ?? manualDigest(`goal-correction:${evidenceId}:${Date.now()}`),
      kind: row.kind,
      quote: assistant?.quote ?? row.quote,
      content: patch.content !== undefined ? patch.content : row.content,
      progressValue,
      progressKind,
      understandingLevel:
        patch.understandingLevel !== undefined ? patch.understandingLevel : row.understandingLevel,
      issueText: patch.issueText !== undefined ? patch.issueText : row.issueText,
      occurredAt: row.occurredAt,
      timePrecision: row.timePrecision,
      source: assistant ? "assistant" : "user",
      modelId: assistant?.modelId ?? null,
      supersedesId: row.id
    }
  });

  await recalculateGoal(tx, row.goalId);
  return { ...replacement, evidenceId: replacement.id };
}
