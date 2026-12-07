import type { Prisma } from "@/generated/prisma/client";

export type GoalTx = Pick<Prisma.TransactionClient,
  "$queryRaw" | "goal" | "goalStage" | "goalProgressEvidence" | "goalPlanRevision" |
  "goalLink" | "auditLog" | "habit" | "workEvidence" | "abilityEstimate"
>;

export type GoalStageDraft = {
  stageKey: string;
  title: string;
  objective?: string | undefined;
  content?: string | undefined;
  completionCriterion: string;
  dependsOn?: string[] | undefined;
  estimatedMinutes?: number | undefined;
  weight?: number | undefined;
};

export type GoalCreateRequest = {
  title: string;
  description?: string | null;
  goalType: string;
  progressMode: string;
  status?: "PENDING" | "ACTIVE";
  completionCriterion?: string | null;
  quantityTotal?: number | null;
  quantityUnit?: string | null;
  dueDate?: string | null;
  stages?: GoalStageDraft[] | null;
};

export type GoalProgressRequest = {
  goalId: string;
  stageId?: string | null;
  requestId: string;
  messageDigest: string;
  kind: string;
  quote: string;
  content?: string | null;
  progressValue?: number | null;
  progressKind?: "absolute" | "delta" | null;
  understandingLevel?: number | null;
  issueText?: string | null;
  occurredAt?: Date | null;
  timePrecision?: string | null;
  aiSummary?: string | null;
  modelId?: string | null;
  source: string;
};

export type GoalEvidencePatchRequest = {
  expectedRevision: number;
  progressValue?: number | null | undefined;
  progressKind?: "absolute" | "delta" | null | undefined;
  understandingLevel?: number | null | undefined;
  issueText?: string | null | undefined;
  content?: string | null | undefined;
  withdraw?: boolean | undefined;
};
