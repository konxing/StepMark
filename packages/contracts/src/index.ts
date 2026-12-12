import { z } from "zod";
export type { AbilityCode, AbilityScoreSummary, ForecastCheck } from "./ability-growth";
export { default as aiProviderCatalog } from "./ai-provider-catalog.json" with { type: "json" };

export const apiVersion = "v1" as const;
export const evidenceKindSchema = z.enum(["objective", "rubric", "self_report", "ai_assisted"]);
export const timePrecisionSchema = z.enum(["exact", "day", "period", "unknown"]);
export const assistanceLevelSchema = z.enum([
  "independent",
  "ai_assisted",
  "tool_assisted",
  "delegated",
  "unknown"
]);
export const evidenceReviewStatusSchema = z.enum([
  "provisional",
  "user_confirmed",
  "system_verified",
  "rejected"
]);
export const opportunityStateSchema = z.enum(["done", "missed", "no_cue", "unknown"]);
export const comBDimensionSchema = z.enum([
  "capability",
  "opportunity",
  "motivation",
  "automaticity",
  "context"
]);
export const comBHypothesisStateSchema = z.enum(["supports", "hinders", "unknown"]);
export const comBHypothesisSourceSchema = z.enum(["self_report", "chat_coded", "objective"]);
export const comBHypothesisSchema = z
  .object({
    dimension: comBDimensionSchema,
    state: comBHypothesisStateSchema,
    source: comBHypothesisSourceSchema,
    /** Source record this hypothesis was grounded in, when one exists. */
    evidenceRef: z.uuid().optional()
  })
  .strict();
/** Hypotheses may coexist per dimension and may be explicitly unknown. */
export const comBHypothesesSchema = z.array(comBHypothesisSchema).min(1).max(10);
export type ComBHypothesis = z.infer<typeof comBHypothesisSchema>;
export const assistantHistorySchema = z
  .array(
    z
      .object({
        role: z.enum(["user", "assistant"]),
        text: z.string().trim().min(1).max(16000)
      })
      .strict()
  )
  .max(128)
  .superRefine((messages, ctx) => {
    if (messages.reduce((total, message) => total + message.text.length, 0) > 96000) {
      ctx.addIssue({ code: "custom", message: "assistant history is too long" });
    }
  });
export type AssistantHistory = z.infer<typeof assistantHistorySchema>;
export const observationSchema = z
  .object({
    habitId: z.uuid(),
    opportunityKey: z.string().min(1).max(100),
    eligible: z.boolean(),
    completed: z.boolean(),
    outcomeState: opportunityStateSchema.optional(),
    occurredAt: z.iso.datetime({ offset: true }),
    /** Never accept personal location by default. */
    contextTag: z.string().trim().min(1).max(80).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.eligible && value.completed) {
      ctx.addIssue({ code: "custom", message: "completed requires an eligible opportunity" });
    }
    if (value.outcomeState === "done" && (!value.eligible || !value.completed)) {
      ctx.addIssue({ code: "custom", message: "done requires eligible and completed" });
    }
    if (value.outcomeState === "missed" && (!value.eligible || value.completed)) {
      ctx.addIssue({ code: "custom", message: "missed requires eligible and not completed" });
    }
    if (value.outcomeState === "no_cue" && (value.eligible || value.completed)) {
      ctx.addIssue({ code: "custom", message: "no_cue requires not eligible and not completed" });
    }
    if (value.outcomeState === "unknown" && (!value.eligible || value.completed)) {
      ctx.addIssue({ code: "custom", message: "unknown requires eligible and not completed" });
    }
  });
/** Optimistic version check: prevent stale clients from overwriting a correction. */
export const observationCorrectionSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    eligible: z.boolean(),
    completed: z.boolean(),
    outcomeState: opportunityStateSchema.optional(),
    contextTag: z.string().trim().min(1).max(80).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.eligible && value.completed)
      ctx.addIssue({ code: "custom", message: "completed requires an eligible opportunity" });
    if (value.outcomeState === "done" && (!value.eligible || !value.completed))
      ctx.addIssue({ code: "custom", message: "done requires eligible and completed" });
    if (value.outcomeState === "missed" && (!value.eligible || value.completed))
      ctx.addIssue({ code: "custom", message: "missed requires eligible and not completed" });
    if (value.outcomeState === "no_cue" && (value.eligible || value.completed))
      ctx.addIssue({ code: "custom", message: "no_cue requires not eligible and not completed" });
    if (value.outcomeState === "unknown" && (!value.eligible || value.completed))
      ctx.addIssue({ code: "custom", message: "unknown requires eligible and not completed" });
  });
export type ObservationCorrectionInput = z.infer<typeof observationCorrectionSchema>;

export const automaticityCheckSchema = z
  .object({
    habitId: z.uuid(),
    /** Four 1-7 responses; validated local-language instrument TBD. */
    answers: z.tuple([
      z.int().min(1).max(7),
      z.int().min(1).max(7),
      z.int().min(1).max(7),
      z.int().min(1).max(7)
    ]),
    instrumentVersion: z.string().min(1).max(40)
  })
  .strict();
export const assessmentSubmissionSchema = z
  .object({
    constructCode: z.string().regex(/^[a-z][a-z0-9_.-]{2,63}$/),
    taskId: z.uuid(),
    taskVersion: z.string().max(40),
    /** Only transient evidence for now; raw media is not accepted by this contract. */
    responseText: z.string().min(1).max(10000).optional()
  })
  .strict();
export type ObservationInput = z.infer<typeof observationSchema>;
export type AutomaticityCheckInput = z.infer<typeof automaticityCheckSchema>;
export type AssessmentSubmission = z.infer<typeof assessmentSubmissionSchema>;

export const singleChoiceContentSchema = z
  .object({
    kind: z.literal("single_choice_v1"),
    prompt: z.string().min(10).max(2000),
    options: z
      .array(
        z.object({ key: z.string().min(1).max(20), label: z.string().min(1).max(350) }).strict()
      )
      .min(2)
      .max(6),
    correctKey: z.string().min(1).max(20),
    explanation: z.string().min(1).max(1500)
  })
  .strict();
export const choiceSubmissionSchema = z
  .object({
    taskId: z.uuid(),
    selectedKey: z.string().min(1).max(20)
  })
  .strict();

/** Free text is optional; sending it to an AI provider always needs opt-in. */
export const habitReflectionSchema = z
  .object({
    eventId: z.uuid().optional(),
    note: z.string().trim().max(600).optional(),
    initiationLevel: z.number().int().min(0).max(4).optional(),
    executionLevel: z.number().int().min(0).max(4).optional(),
    timePrecision: timePrecisionSchema.optional(),
    observedAt: z.iso.datetime({ offset: true }).optional(),
    observedLocalDate: z.iso.date().optional(),
    aiConsent: z.boolean().default(false)
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.initiationLevel === undefined &&
      value.executionLevel === undefined &&
      !value.note?.length
    )
      context.addIssue({ code: "custom", message: "rating or reflection note required" });
    if (value.aiConsent && !value.note?.length)
      context.addIssue({ code: "custom", message: "AI analysis requires a note" });
    if (
      !value.eventId &&
      (value.timePrecision === "exact" || value.timePrecision === "day") &&
      !value.observedAt
    )
      context.addIssue({ code: "custom", message: "dated reflection requires observedAt" });
    if (value.observedLocalDate !== undefined && (!value.observedAt ||
        (value.timePrecision !== "exact" && value.timePrecision !== "day")))
      context.addIssue({ code: "custom", message: "local reflection date requires a dated occurrence" });
  });
export type HabitReflectionInput = z.infer<typeof habitReflectionSchema>;

export const habitReflectionCorrectionSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    note: z.string().trim().max(600).nullable().optional(),
    initiationLevel: z.number().int().min(0).max(4).nullable().optional(),
    executionLevel: z.number().int().min(0).max(4).nullable().optional(),
    timePrecision: timePrecisionSchema.optional(),
    observedAt: z.iso.datetime({ offset: true }).nullable().optional(),
    observedLocalDate: z.iso.date().nullable().optional()
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.note === undefined &&
      value.initiationLevel === undefined &&
      value.executionLevel === undefined &&
      value.timePrecision === undefined &&
      value.observedAt === undefined && value.observedLocalDate === undefined
    ) {
      context.addIssue({ code: "custom", message: "at least one corrected field is required" });
    }
    if (value.observedLocalDate != null && !value.observedAt)
      context.addIssue({ code: "custom", message: "local reflection date correction requires observedAt" });
  });
export type HabitReflectionCorrectionInput = z.infer<typeof habitReflectionCorrectionSchema>;

/** Practice is a separate evidence channel, never a calibrated assessment. */
export const practiceResponseSchema = z
  .object({
    itemId: z.string().regex(/^practice-(cond|evid|quant)-[0-9]{2}$/),
    selectedKey: z.enum(["A", "B", "C", "D"]),
    /** Optional for older deployed clients: absent = unknown, NOT "unassisted". */
    hintUsed: z.boolean().optional()
  })
  .strict();
export type PracticeResponseInput = z.infer<typeof practiceResponseSchema>;

/** Goal & plan system. AI proposes, the server validates and recalculates. */
export const goalStatusSchema = z.enum([
  "PENDING",
  "ACTIVE",
  "PAUSED",
  "COMPLETED",
  "CANCELLED",
  "ARCHIVED"
]);
export const goalTypeSchema = z.enum(["simple", "learning", "project", "exam", "open"]);
export const goalProgressModeSchema = z.enum(["quantity", "staged", "mastery", "open"]);
export const goalEvidenceKindSchema = z.enum([
  "completed_content",
  "learning_progress",
  "outcome",
  "understanding",
  "open_issue",
  "difficulty",
  "time_change",
  "stage_complete",
  "plan_change",
  "status_change",
  "correction"
]);
export const goalStageInputSchema = z
  .object({
    stageKey: z.string().trim().min(1).max(60),
    title: z.string().trim().min(1).max(180),
    objective: z.string().trim().max(500).optional(),
    content: z.string().trim().max(800).optional(),
    completionCriterion: z.string().trim().min(1).max(500),
    dependsOn: z.array(z.string().trim().min(1).max(60)).max(12).optional(),
    estimatedMinutes: z.number().int().min(1).max(100000).optional(),
    weight: z.number().gt(0).max(1000).optional()
  })
  .strict();
export const goalCreateSchema = z
  .object({
    title: z.string().trim().min(2).max(180),
    description: z.string().trim().max(1000).optional(),
    goalType: goalTypeSchema,
    progressMode: goalProgressModeSchema,
    status: z.enum(["PENDING", "ACTIVE"]).optional(),
    completionCriterion: z.string().trim().max(500).optional(),
    quantityTotal: z.number().gt(0).max(10000000).optional(),
    quantityUnit: z.string().trim().max(40).optional(),
    dueDate: z.iso.date().optional(),
    stages: z.array(goalStageInputSchema).max(12).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.goalType === "simple" && value.stages?.length)
      ctx.addIssue({ code: "custom", message: "simple goals are not force-split into stages" });
    if (
      value.progressMode === "quantity" &&
      (value.quantityTotal === undefined || !value.quantityUnit)
    )
      ctx.addIssue({ code: "custom", message: "quantity mode requires total and unit" });
  });
export type GoalCreateInput = z.infer<typeof goalCreateSchema>;
export const goalPatchSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    title: z.string().trim().min(2).max(180).optional(),
    description: z.string().trim().max(1000).nullable().optional(),
    completionCriterion: z.string().trim().max(500).nullable().optional(),
    dueDate: z.iso.date().nullable().optional(),
    status: goalStatusSchema.optional(),
    cancelConfirmation: z.literal("CANCEL").optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.title === undefined &&
      value.description === undefined &&
      value.completionCriterion === undefined &&
      value.dueDate === undefined &&
      value.status === undefined
    )
      ctx.addIssue({ code: "custom", message: "at least one field is required" });
    if (value.status === "CANCELLED" && value.cancelConfirmation !== "CANCEL")
      ctx.addIssue({ code: "custom", message: "cancel requires explicit confirmation" });
  });
export type GoalPatchInput = z.infer<typeof goalPatchSchema>;
export const goalEvidenceCreateSchema = z
  .object({
    stageId: z.uuid().optional(),
    kind: goalEvidenceKindSchema,
    quote: z.string().trim().min(1).max(600),
    content: z.string().trim().max(800).optional(),
    progressValue: z.number().min(0).max(10000000).optional(),
    progressKind: z.enum(["absolute", "delta"]).optional(),
    understandingLevel: z.number().int().min(0).max(3).optional(),
    issueText: z.string().trim().max(500).optional(),
    occurredAt: z.iso.datetime({ offset: true }).nullable().optional(),
    timePrecision: timePrecisionSchema.optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.progressValue !== undefined && value.progressKind === undefined)
      ctx.addIssue({ code: "custom", message: "progressKind is required with progressValue" });
    if (value.progressKind !== undefined && value.progressValue === undefined)
      ctx.addIssue({ code: "custom", message: "progressValue is required with progressKind" });
    if (value.kind === "understanding" && value.understandingLevel === undefined)
      ctx.addIssue({ code: "custom", message: "understanding evidence requires a level" });
  });
export type GoalEvidenceCreateInput = z.infer<typeof goalEvidenceCreateSchema>;
export const goalEvidencePatchSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    progressValue: z.number().min(0).max(10000000).nullable().optional(),
    progressKind: z.enum(["absolute", "delta"]).nullable().optional(),
    understandingLevel: z.number().int().min(0).max(3).nullable().optional(),
    issueText: z.string().trim().max(500).nullable().optional(),
    content: z.string().trim().max(800).nullable().optional(),
    withdraw: z.boolean().optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      value.progressValue === undefined &&
      value.progressKind === undefined &&
      value.understandingLevel === undefined &&
      value.issueText === undefined &&
      value.content === undefined &&
      value.withdraw === undefined
    )
      ctx.addIssue({ code: "custom", message: "at least one corrected field is required" });
  });
export type GoalEvidencePatchInput = z.infer<typeof goalEvidencePatchSchema>;
export const goalPlanPutSchema = z
  .object({
    expectedRevision: z.number().int().min(0),
    reason: z.string().trim().min(2).max(500),
    stages: z.array(goalStageInputSchema).min(1).max(12)
  })
  .strict();
export type GoalPlanPutInput = z.infer<typeof goalPlanPutSchema>;
export type AssistantGoalPlanProposal = GoalPlanPutInput & { goalId: string; title: string };
export const goalLinkCreateSchema = z
  .object({
    targetType: z.enum(["habit", "ability", "work_evidence"]),
    targetId: z.string().trim().min(1).max(100),
    role: z.enum(["supports", "evidence"]).optional()
  })
  .strict();
export type GoalLinkCreateInput = z.infer<typeof goalLinkCreateSchema>;
