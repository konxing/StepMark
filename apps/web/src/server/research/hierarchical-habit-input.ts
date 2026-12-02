import { z } from "zod";

const DAY_MS = 86_400_000;
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000);
const revision = z.int().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const reference = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9._:-]*$/iu);
const dimension = z.enum(["initiation", "execution"]);
const transition = z.enum(["none", "reinforcement", "decline", "recovery"]);
const authorization = { schemaVersion: z.literal(1), authorizedAtMs: timestamp };

const annotation = z.strictObject({
  fromEvidenceId: z.uuid(), fromRevision: revision,
  toEvidenceId: z.uuid(), toRevision: revision,
  transition: transition.exclude(["none"])
});
const topic = z.strictObject({
  habitId: z.uuid(),
  transitions: z.array(annotation).min(1).max(96).refine(
    (rows) => new Set(rows.map(({ fromEvidenceId }) => fromEvidenceId)).size === rows.length
  )
});
const targetWindow = z.strictObject({
  targetFromMs: timestamp,
  targetThroughMs: timestamp,
  plannedTransition: transition
}).refine((target) => target.targetThroughMs >= target.targetFromMs &&
  target.targetThroughMs - target.targetFromMs < DAY_MS);
const forecast = z.strictObject({
  stage: z.literal("forecast"),
  calibrationVersion: reference,
  dimension,
  topics: z.array(topic).min(2).max(4).refine((rows) =>
    new Set(rows.map(({ habitId }) => habitId)).size === rows.length
  ),
  target: targetWindow
});
const score = z.strictObject({ stage: z.literal("score"), forecastJobId: z.uuid() });

export const hierarchicalHabitRequest = z.discriminatedUnion("stage", [
  forecast.extend({ consentToResearch: z.literal(true) }),
  score.extend({ consentToResearch: z.literal(true) })
]);

const job = z.discriminatedUnion("stage", [
  forecast.extend({ ...authorization, calibrationDigest: digest, evidenceDigest: digest }),
  score.extend({
    ...authorization, forecastRevision: revision, forecastResponseHash: digest,
    labelId: z.uuid(), labelRevision: revision
  })
]);

const rate = z.number().min(0.02).max(0.35);
/** Operator-reviewed entry in the ModelVersion config. No public write path. */
export const hierarchicalCalibration = z.strictObject({
  schemaVersion: z.literal(1),
  dataOrigin: z.enum(["authorized_product_sample", "synthetic"]),
  sourceRef: reference,
  constructKey: reference,
  measurementVersion: reference,
  dimension,
  parameters: z.strictObject({
    hMin: z.number().min(0), hMax: z.number().max(4), q: z.number().min(0).max(10),
    discrimination: z.number().positive(), thresholds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    calibrated: z.literal(true)
  }).refine(({ hMin, hMax, thresholds }) =>
    hMin < hMax && thresholds[0] < thresholds[1] && thresholds[1] < thresholds[2] && thresholds[2] < thresholds[3]
  ),
  calibration: z.strictObject({
    scaleVersion: reference, calibrationVersion: reference, effectiveFromMs: timestamp, status: z.literal("active")
  }),
  incumbent: z.strictObject({ alpha: rate, beta: rate, rho: rate })
});

export type HierarchicalHabitRequest = z.infer<typeof hierarchicalHabitRequest>;
export type HierarchicalHabitJob = z.infer<typeof job>;
export type HierarchicalForecastJob = Extract<HierarchicalHabitJob, { stage: "forecast" }>;
export type HierarchicalCalibration = z.infer<typeof hierarchicalCalibration>;

export function parseHierarchicalHabitJob(value: unknown): HierarchicalHabitJob {
  const parsed = job.safeParse(value);
  if (!parsed.success) throw new Error("HIERARCHICAL_INPUT_INVALID");
  return parsed.data;
}
