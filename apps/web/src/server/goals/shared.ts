import { createHash } from "node:crypto";
import type { GoalProgressEvidence, GoalStage } from "@/generated/prisma/client";
import type { GoalEvidenceInput, GoalStageInput } from "@stepmark/core";
import { ApiError } from "../security";
import type { GoalStageDraft, GoalTx } from "./types";

export function manualDigest(seed: string): string {
  return createHash("sha256").update(seed, "utf8").digest("hex");
}

export function validateStageDrafts(stages: readonly GoalStageDraft[]): void {
  if (new Set(stages.map((stage) => stage.stageKey)).size !== stages.length) {
    throw new ApiError(400, "GOAL_DUPLICATE_STAGE_KEY");
  }
  if (stages.some((stage) => !stage.completionCriterion?.trim())) {
    throw new ApiError(400, "GOAL_STAGE_CRITERION_REQUIRED");
  }
  const previous = new Set<string>();
  for (const stage of stages) {
    if (stage.dependsOn?.some((key) => !previous.has(key))) {
      throw new ApiError(400, "GOAL_STAGE_PREREQUISITE_ORDER");
    }
    previous.add(stage.stageKey);
  }
}

export function assertProgressPair(
  progressValue: number | null | undefined,
  progressKind: string | null | undefined
): void {
  const hasValue = progressValue !== null && progressValue !== undefined;
  const hasKind = progressKind !== null && progressKind !== undefined;
  if (hasValue !== hasKind) {
    throw new ApiError(400, "GOAL_PROGRESS_KIND_REQUIRED");
  }
}

export function toEvidenceInput(row: Pick<GoalProgressEvidence,
  "kind" | "progressValue" | "progressKind" | "understandingLevel" | "issueText" |
  "reviewStatus" | "occurredAt" | "createdAt"
>): GoalEvidenceInput {
  return {
    kind: row.kind,
    progressValue: row.progressValue,
    progressKind: row.progressKind === "absolute" || row.progressKind === "delta" ? row.progressKind : null,
    understandingLevel: row.understandingLevel,
    issueText: row.issueText,
    reviewStatus: row.reviewStatus === "active" || row.reviewStatus === "corrected" ? row.reviewStatus : "withdrawn",
    createdAtMs: (row.occurredAt ?? row.createdAt).getTime()
  };
}

export function toStageInput(row: Pick<GoalStage, "stageKey" | "status" | "orderIndex"> &
  Partial<Pick<GoalStage, "weight">>): GoalStageInput {
  return {
    stageKey: row.stageKey,
    status: row.status,
    weight: row.weight ?? null,
    orderIndex: row.orderIndex
  };
}

export async function requireOwnedGoal(tx: Pick<GoalTx, "goal">, userId: string, goalId: string) {
  const goal = await tx.goal.findFirst({ where: { id: goalId, userId } });
  if (!goal) {
    throw new ApiError(404, "GOAL_NOT_FOUND");
  }
  return goal;
}

/** Serialize read/recompute/write cycles for the same goal under READ COMMITTED. */
export async function lockOwnedGoal(tx: GoalTx, userId: string, goalId: string) {
  const [goal] = await tx.$queryRaw<{ id: string; progressMode: string; planVersion: number }[]>`
    SELECT "id", "progressMode", "planVersion" FROM "Goal"
    WHERE "id" = ${goalId}::uuid AND "userId" = ${userId}::uuid FOR UPDATE`;
  if (!goal) throw new ApiError(404, "GOAL_NOT_FOUND");
  return goal;
}
