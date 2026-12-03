import { z } from "zod";

const timestamp = z.int().nonnegative().max(8_640_000_000_000_000);
const revision = z.int().min(0);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const goalStatus = z.enum(["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "CANCELLED", "ARCHIVED"]);
const candidate = z.enum([
  "task_decomposition",
  "difficulty_adjustment",
  "cue",
  "feedback",
  "rest",
  "replanning",
  "no_action"
]);
const actionableCandidate = z.enum([
  "task_decomposition",
  "difficulty_adjustment",
  "cue",
  "feedback",
  "rest",
  "replanning"
]);
const dataOrigin = z.enum(["authorized_product_sample", "synthetic"]);
const goalIdentity = {
  goalId: z.uuid().nullable(),
  expectedGoalRevision: revision.nullable()
};

function matchingGoalIdentity<
  T extends { goalId: string | null; expectedGoalRevision: number | null }
>(value: T, ctx: z.RefinementCtx) {
  if ((value.goalId === null) !== (value.expectedGoalRevision === null)) {
    ctx.addIssue({
      code: "custom",
      message: "goal identity and revision must be present together"
    });
  }
}

const decideRequestBase = z.strictObject({
  stage: z.literal("decide"),
  consentToResearch: z.literal(true),
  requestId: z.uuid(),
  ...goalIdentity,
  controlEvidenceId: z.uuid(),
  decisionWindowDays: z.int().min(1).max(30)
});
const decideRequest = decideRequestBase.superRefine(matchingGoalIdentity);
const scoreRequestBase = z.strictObject({
  stage: z.literal("score"),
  consentToResearch: z.literal(true),
  requestId: z.uuid(),
  decisionJobId: z.uuid(),
  expectedDecisionRevision: z.int().min(1),
  feedback: z
    .array(
      z.strictObject({
        evidenceId: z.uuid(),
        expectedRevision: revision
      })
    )
    .min(1)
    .max(32)
});
const scoreRequest = scoreRequestBase.superRefine((value, ctx) => {
  if (new Set(value.feedback.map((row) => row.evidenceId)).size !== value.feedback.length) {
    ctx.addIssue({ code: "custom", message: "feedback evidence must be unique" });
  }
});

export const interventionRuleRequest = z.discriminatedUnion("stage", [decideRequest, scoreRequest]);

const control = z
  .strictObject({
    phase: z.enum(["active", "refused", "cooldown"]),
    strategyWhitelist: z.array(actionableCandidate).max(6),
    burdenPreference: z.enum(["low", "medium", "high"]),
    maxBurden: z.number().min(0).max(100),
    sensitiveConsent: z.boolean(),
    refusedCandidateIds: z.array(actionableCandidate).max(6),
    cooldownUntilMs: timestamp.optional()
  })
  .superRefine((value, ctx) => {
    if (
      new Set(value.strategyWhitelist).size !== value.strategyWhitelist.length ||
      new Set(value.refusedCandidateIds).size !== value.refusedCandidateIds.length
    ) {
      ctx.addIssue({ code: "custom", message: "strategy lists must be unique" });
    }
  });
const controlOperation = z
  .strictObject({
    operation: z.literal("control"),
    consentToResearch: z.literal(true),
    requestId: z.uuid(),
    ...goalIdentity,
    control
  })
  .superRefine(matchingGoalIdentity);
const feedbackOperation = z.discriminatedUnion("kind", [
  z.strictObject({
    operation: z.literal("feedback"),
    consentToResearch: z.literal(true),
    requestId: z.uuid(),
    decisionJobId: z.uuid(),
    expectedDecisionRevision: z.int().min(1),
    kind: z.literal("progress"),
    value: z.number().min(-1).max(1),
    quote: z.string().trim().min(1).max(180)
  }),
  z.strictObject({
    operation: z.literal("feedback"),
    consentToResearch: z.literal(true),
    requestId: z.uuid(),
    decisionJobId: z.uuid(),
    expectedDecisionRevision: z.int().min(1),
    kind: z.literal("burden"),
    burden: z.number().min(0).max(100),
    quote: z.string().trim().min(1).max(180)
  }),
  z.strictObject({
    operation: z.literal("feedback"),
    consentToResearch: z.literal(true),
    requestId: z.uuid(),
    decisionJobId: z.uuid(),
    expectedDecisionRevision: z.int().min(1),
    kind: z.literal("refusal"),
    quote: z.string().trim().min(1).max(180)
  })
]);
export const interventionRuleWrite = z.discriminatedUnion("operation", [
  controlOperation,
  feedbackOperation
]);

const authorization = {
  schemaVersion: z.literal(1),
  authorizedAtMs: timestamp,
  requestId: z.uuid()
};
const decideJob = decideRequestBase.omit({ consentToResearch: true }).extend({
  ...authorization,
  workflowId: z.uuid(),
  workflowRevision: z.int().min(1),
  goalRevision: revision.nullable(),
  goalStatus: goalStatus.nullable(),
  goalVersion: z.string().min(1).max(80),
  controlRevision: revision,
  evidenceDigest: digest,
  historyDigest: digest
});
const scoreJob = scoreRequestBase.omit({ consentToResearch: true }).extend({
  ...authorization,
  workflowId: z.uuid(),
  workflowRevision: z.int().min(1),
  decisionRevision: z.int().min(1),
  decisionResponseHash: digest,
  decisionEngineSha256: digest,
  decisionEngineVersion: z.string().min(1).max(80),
  feedback: z
    .array(z.strictObject({ evidenceId: z.uuid(), revision: z.int().min(1) }))
    .min(1)
    .max(32),
  feedbackDigest: digest
});
const job = z.discriminatedUnion("stage", [decideJob, scoreJob]);

export const interventionControlContext = z.strictObject({
  format: z.literal("intervention-rule-control-v1"),
  requestId: z.uuid(),
  habitId: z.uuid(),
  goalId: z.uuid().nullable(),
  phase: z.enum(["active", "refused", "cooldown"]),
  strategyWhitelist: z.array(actionableCandidate).max(6),
  burdenPreference: z.enum(["low", "medium", "high"]),
  maxBurden: z.number().min(0).max(100),
  sensitiveConsent: z.boolean(),
  refusedCandidateIds: z.array(actionableCandidate).max(6),
  cooldownUntilMs: timestamp.optional(),
  dataOrigin
});
export const interventionObstacleContext = z.strictObject({
  format: z.literal("intervention-rule-obstacle-v1"),
  habitId: z.uuid(),
  goalId: z.uuid().nullable(),
  kind: z.enum([
    "time",
    "energy",
    "cue",
    "task_size",
    "difficulty",
    "feedback",
    "schedule",
    "sensitive"
  ]),
  severity: z.number().min(0).max(1),
  dataOrigin
});
export const interventionFeedbackContext = z
  .strictObject({
    format: z.literal("intervention-rule-feedback-v1"),
    requestId: z.uuid(),
    habitId: z.uuid(),
    workflowId: z.uuid(),
    workflowRevision: z.int().min(1),
    decisionJobId: z.uuid(),
    decisionRevision: z.int().min(1),
    decisionId: digest,
    goalId: z.uuid().nullable(),
    goalVersion: z.string().min(1).max(80),
    candidateId: actionableCandidate,
    kind: z.enum(["progress", "burden", "refusal"]),
    value: z.number().min(-1).max(1).optional(),
    burden: z.number().min(0).max(100).optional(),
    availableAtMs: timestamp,
    closed: z.boolean(),
    independent: z.literal(true),
    source: z.enum(["self_report", "objective_task"]),
    refusal: z.literal(true).optional(),
    dataOrigin
  })
  .superRefine((value, ctx) => {
    if (value.kind === "progress" && value.value === undefined) {
      ctx.addIssue({ code: "custom", message: "progress value is required" });
    }
    if (value.kind === "burden" && value.burden === undefined) {
      ctx.addIssue({ code: "custom", message: "burden value is required" });
    }
    if (value.kind === "refusal" && value.refusal !== true) {
      ctx.addIssue({ code: "custom", message: "refusal must be explicit" });
    }
  });

export type InterventionRuleRequest = z.infer<typeof interventionRuleRequest>;
export type InterventionRuleWrite = z.infer<typeof interventionRuleWrite>;
export type InterventionRuleJob = z.infer<typeof job>;
export type InterventionRuleDecideJob = Extract<InterventionRuleJob, { stage: "decide" }>;
export type InterventionRuleScoreJob = Extract<InterventionRuleJob, { stage: "score" }>;
export type InterventionControlContext = z.infer<typeof interventionControlContext>;
export type InterventionFeedbackContext = z.infer<typeof interventionFeedbackContext>;
export type InterventionCandidate = z.infer<typeof candidate>;
export type InterventionActionableCandidate = z.infer<typeof actionableCandidate>;

export const INTERVENTION_RULE_MODEL = {
  jobType: "intervention_rule",
  code: "intervention-rule-v1",
  version: "0.1.0",
  mode: "intervention",
  stages: ["decide", "score"],
  subjectType: "habit",
  requestSource: "intervention_request",
  policyVersion: "intervention-policy-2026-12"
} as const;

export function parseInterventionRuleJob(value: unknown): InterventionRuleJob {
  const parsed = job.safeParse(value);
  if (!parsed.success) throw new Error("INTERVENTION_INPUT_INVALID");
  return parsed.data;
}
