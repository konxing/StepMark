import { z } from "zod";
import { RESEARCH_ABILITY_CODES } from "./research-job-definitions";
import type { EvidenceUtilityResearchInput } from "./evidence-utility-service";

const VERSION = 1;
const DISTRIBUTION_TOLERANCE = 1e-6;
const key = z.string().trim().min(1).max(80);
const finite = z.number().refine(Number.isFinite);
const nonNegative = finite.min(0).max(1_000_000);

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const assistantResearchGrantSchema = z.strictObject({
  decisionId: z.uuid(),
  authorizedAtMs: z.int().nonnegative().max(8_640_000_000_000_000),
  triggerRevision: digest,
  evidenceRevision: digest,
  goalRevisions: z.array(z.strictObject({ id: z.uuid(), revision: z.int().nonnegative() })).max(3)
});
const versionedSchema = z.object({
  schemaVersion: z.literal(VERSION),
  assistantDecision: assistantResearchGrantSchema.optional()
}).strict();
const habitAbilitySchema = z.object({
  schemaVersion: z.literal(VERSION),
  abilityCode: z.enum(RESEARCH_ABILITY_CODES),
  habitIndicator: z.enum(["initiation", "execution", "practice_volume"])
}).strict();

const stateSchema = z.object({
  stateKey: key,
  posterior: finite.min(0).max(1)
}).strict();
const answerProbabilitySchema = z.object({
  stateKey: key,
  probabilities: z.array(finite.min(0).max(1)).min(2).max(16)
}).strict();
const questionSchema = z.object({
  questionKey: key,
  answerKeys: z.array(key).min(2).max(16),
  answerProbabilities: z.array(answerProbabilitySchema).max(64),
  burden: nonNegative.optional(),
  privacyCost: nonNegative.optional(),
  consent: z.boolean().optional(),
  cooldownActive: z.boolean().optional()
}).strict();
const utilitySchema = z.object({
  informationWeight: nonNegative.optional(),
  burdenWeight: nonNegative.optional(),
  privacyWeight: nonNegative.optional()
}).strict();
const extractionSchema = z.object({
  extractions: z.array(z.object({
    itemKey: key,
    predicted: z.enum(["present", "absent", "abstain"])
  }).strict()).max(1000),
  labels: z.array(z.object({
    itemKey: key,
    truth: z.enum(["present", "absent"]),
    source: z.literal("independent_human")
  }).strict()).max(1000)
}).strict();

const evidenceUtilitySchema = z.object({
  schemaVersion: z.literal(VERSION),
  states: z.array(stateSchema).max(64),
  questions: z.array(questionSchema).max(32),
  utility: utilitySchema.optional(),
  // Queue inputs must make this decision explicitly; the service's direct-test
  // default must never turn an uncalibrated product input into a posterior.
  posteriorSupported: z.boolean(),
  minimumNetUtility: finite.min(-1_000_000).max(1_000_000).optional(),
  probabilityTolerance: finite.gt(0).max(1).optional(),
  extraction: extractionSchema.optional(),
  questionTextByKey: z.record(key, z.string().trim().min(1).max(300)),
  dataOrigin: z.enum(["synthetic", "public_research", "authorized_product_sample"]).optional()
}).strict().superRefine((value, ctx) => {
  const stateKeys = new Set<string>();
  let posteriorTotal = 0;
  for (const state of value.states) {
    if (stateKeys.has(state.stateKey)) {
      ctx.addIssue({ code: "custom", message: "duplicate stateKey" });
    }
    stateKeys.add(state.stateKey);
    posteriorTotal += state.posterior;
  }
  if (value.states.length > 0 && Math.abs(posteriorTotal - 1) > DISTRIBUTION_TOLERANCE) {
    ctx.addIssue({ code: "custom", message: "posterior must sum to one" });
  }
  if (value.posteriorSupported && value.states.length === 0) {
    ctx.addIssue({ code: "custom", message: "supported posterior requires states" });
  }
  if (value.questions.length > 0 && value.states.length === 0) {
    ctx.addIssue({ code: "custom", message: "questions require states" });
  }
  const questionKeys = new Set<string>();
  for (const question of value.questions) {
    if (questionKeys.has(question.questionKey)) {
      ctx.addIssue({ code: "custom", message: "duplicate questionKey" });
    }
    questionKeys.add(question.questionKey);
    if (new Set(question.answerKeys).size !== question.answerKeys.length) {
      ctx.addIssue({ code: "custom", message: "duplicate answerKey" });
    }
    if (question.answerProbabilities.length !== value.states.length) {
      ctx.addIssue({ code: "custom", message: "every question must cover every state" });
      continue;
    }
    const covered = new Set<string>();
    for (const answer of question.answerProbabilities) {
      if (!stateKeys.has(answer.stateKey) || covered.has(answer.stateKey)) {
        ctx.addIssue({ code: "custom", message: "answer state coverage mismatch" });
      }
      covered.add(answer.stateKey);
      if (answer.probabilities.length !== question.answerKeys.length) {
        ctx.addIssue({ code: "custom", message: "answer probability length mismatch" });
      }
      const total = answer.probabilities.reduce((sum, probability) => sum + probability, 0);
      if (Math.abs(total - 1) > DISTRIBUTION_TOLERANCE) {
        ctx.addIssue({ code: "custom", message: "answer probabilities must sum to one" });
      }
    }
  }
  const textKeys = Object.keys(value.questionTextByKey);
  if (textKeys.length !== questionKeys.size || textKeys.some((textKey) => !questionKeys.has(textKey))) {
    ctx.addIssue({ code: "custom", message: "questionTextByKey must exactly cover questions" });
  }
  if (value.extraction) {
    const predicted = new Set(value.extraction.extractions.map((row) => row.itemKey));
    const labelled = new Set(value.extraction.labels.map((row) => row.itemKey));
    if (predicted.size !== value.extraction.extractions.length ||
        labelled.size !== value.extraction.labels.length) {
      ctx.addIssue({ code: "custom", message: "duplicate extraction itemKey" });
    }
  }
});

export type VersionedResearchInputPayload = z.infer<typeof versionedSchema>;
export type AssistantResearchGrant = z.infer<typeof assistantResearchGrantSchema>;
export type HabitAbilityInputPayload = z.infer<typeof habitAbilitySchema>;
export type EvidenceUtilityInputPayload = Readonly<
  Omit<EvidenceUtilityResearchInput, "jobId" | "asOfMs"> & {
    schemaVersion: 1;
    posteriorSupported: boolean;
  }
>;

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error("RESEARCH_INPUT_INVALID");
  return parsed.data;
}

export function parseVersionedResearchInputPayload(value: unknown): VersionedResearchInputPayload {
  return parse(versionedSchema, value);
}

export function parseHabitAbilityInputPayload(value: unknown): HabitAbilityInputPayload {
  return parse(habitAbilitySchema, value);
}

export function parseEvidenceUtilityInputPayload(value: unknown): EvidenceUtilityInputPayload {
  return parse(evidenceUtilitySchema, value) as EvidenceUtilityInputPayload;
}
