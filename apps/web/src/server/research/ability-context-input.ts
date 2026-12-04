import { z } from "zod";

const DAY_MS = 86_400_000;
const timestamp = z.int().nonnegative().max(8_640_000_000_000_000);
const revision = z.int().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const reference = z.string().min(1).max(80).regex(/^[a-z0-9][a-z0-9._:-]*$/iu);
const abilityCode = z.enum(["thinking", "expression", "observation", "prediction"]);
const authorization = { schemaVersion: z.literal(1), authorizedAtMs: timestamp };

export const abilityContextVariables = z.strictObject({
  sleepHours: z.number().min(0).max(16).nullish(),
  fatigue: z.number().min(0).max(10).nullish(),
  stress: z.number().min(0).max(10).nullish(),
  energy: z.number().min(0).max(10).nullish(),
  exerciseMinutes: z.number().min(0).max(600).nullish(),
  localTimeMinutes: z.int().min(0).max(1439).nullish(),
  timezoneOffsetMinutes: z.int().min(-840).max(840).nullish()
});

export function hasAbilityContextObservation(values: z.infer<typeof abilityContextVariables>): boolean {
  const { timezoneOffsetMinutes: _offset, ...observations } = values;
  return Object.values(observations).some((value) => typeof value === "number");
}

export const abilityContextRecord = abilityContextVariables.extend({
  source: z.enum(["self_report", "device_authorized"]),
  consent: z.literal(true),
  reportedAtMs: timestamp
}).refine(({ source: _source, reportedAtMs: _reported, consent: _consent, ...values }) => hasAbilityContextObservation(values));

export const abilityContextBaseline = z.strictObject({
  theta: z.number(),
  discrimination: z.number().positive(),
  thresholds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  calibrated: z.literal(true),
  scaleVersion: reference,
  calibrationVersion: reference,
  effectiveFromMs: timestamp,
  status: z.literal("active")
}).refine(({ thresholds }) =>
  thresholds[0] < thresholds[1] && thresholds[1] < thresholds[2] && thresholds[2] < thresholds[3]
);

/** Operator-approved owner calibration stored in a QuantStateSnapshot. */
export const abilityContextCalibration = z.strictObject({
  format: z.literal("ability-context-calibration-v1"),
  dataOrigin: z.enum(["authorized_product_sample", "synthetic"]),
  sourceRef: reference,
  taskId: z.uuid(),
  taskVersion: reference,
  abilityCode,
  approvalStatus: z.literal("approved"),
  baseline: abilityContextBaseline
});

const target = z.strictObject({
  targetFromMs: timestamp,
  targetThroughMs: timestamp
}).refine((value) =>
  value.targetFromMs % DAY_MS === 0 &&
  value.targetThroughMs === value.targetFromMs + DAY_MS - 1
);

const forecast = z.strictObject({
  stage: z.literal("forecast"),
  taskId: z.uuid(),
  taskVersion: reference,
  contextEvidenceId: z.uuid(),
  target
});
const score = z.strictObject({ stage: z.literal("score"), forecastJobId: z.uuid() });

export const abilityContextRequest = z.discriminatedUnion("stage", [
  forecast.extend({ consentToResearch: z.literal(true) }),
  score.extend({ consentToResearch: z.literal(true) })
]);

const job = z.discriminatedUnion("stage", [
  forecast.extend({
    ...authorization,
    calibrationDigest: digest,
    evidenceDigest: digest,
    contextDigest: digest,
    targetContextRevision: revision
  }),
  score.extend({
    ...authorization,
    forecastRevision: revision,
    forecastResponseHash: digest,
    labelId: z.uuid(),
    labelRevision: revision
  })
]);

export type AbilityContextRequest = z.infer<typeof abilityContextRequest>;
export type AbilityContextJob = z.infer<typeof job>;
export type AbilityContextForecastJob = Extract<AbilityContextJob, { stage: "forecast" }>;
export type AbilityContextCalibration = z.infer<typeof abilityContextCalibration>;
export type AbilityContextRecord = z.infer<typeof abilityContextRecord>;

export function parseAbilityContextJob(value: unknown): AbilityContextJob {
  const parsed = job.safeParse(value);
  if (!parsed.success) throw new Error("ABILITY_CONTEXT_INPUT_INVALID");
  return parsed.data;
}
