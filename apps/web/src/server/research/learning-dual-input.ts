import { z } from "zod";

const DAY_MS = 86_400_000;
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000);
const revision = z.int().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const reference = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9._:-]*$/iu);
const authorization = { schemaVersion: z.literal(1), authorizedAtMs: timestamp };

export const learningSeriesKey = reference;

const target = z.strictObject({
  targetFromMs: timestamp,
  targetThroughMs: timestamp,
  transfer: z.literal(true).optional(),
  taskId: z.uuid().optional(),
  taskVersion: reference.optional()
}).superRefine((value, ctx) => {
  if (value.targetFromMs % DAY_MS !== 0 || value.targetThroughMs !== value.targetFromMs + DAY_MS - 1) {
    ctx.addIssue({ code: "custom", message: "learning target must be one UTC day" });
  }
  if (value.transfer && (!value.taskId || !value.taskVersion)) {
    ctx.addIssue({ code: "custom", message: "transfer target identity is required" });
  }
  if (!value.transfer && (value.taskId !== undefined || value.taskVersion !== undefined)) {
    ctx.addIssue({ code: "custom", message: "trained target uses the study task identity" });
  }
});

const forecast = z.strictObject({
  stage: z.literal("forecast"),
  taskId: z.uuid(),
  taskVersion: reference,
  target
});
const score = z.strictObject({ stage: z.literal("score"), forecastJobId: z.uuid() });

export const learningDualRequest = z.discriminatedUnion("stage", [
  forecast.extend({ consentToResearch: z.literal(true) }),
  score.extend({ consentToResearch: z.literal(true) })
]);

const job = z.discriminatedUnion("stage", [
  forecast.extend({
    ...authorization,
    evidenceDigest: digest
  }),
  score.extend({
    ...authorization,
    forecastRevision: revision,
    forecastResponseHash: digest,
    labelId: z.uuid(),
    labelRevision: revision
  })
]);

export type LearningDualRequest = z.infer<typeof learningDualRequest>;
export type LearningDualJob = z.infer<typeof job>;
export type LearningDualForecastJob = Extract<LearningDualJob, { stage: "forecast" }>;

export function parseLearningDualJob(value: unknown): LearningDualJob {
  const parsed = job.safeParse(value);
  if (!parsed.success) throw new Error("LEARNING_INPUT_INVALID");
  return parsed.data;
}
