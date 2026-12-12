import { z } from "zod";
import { timePrecisionSchema } from "@stepmark/contracts";
import { abilityContextVariables, hasAbilityContextObservation } from "./research/ability-context-input";
import { contextFields, supportsContextValue } from "./work-context-grounding";
import { groundedWorkSource } from "./work-evidence";

const contextValues = abilityContextVariables.refine(hasAbilityContextObservation);
const excerpt = z.string().trim().min(2).max(180);

export const contextProposalSchema = z.strictObject({
  quote: excerpt,
  values: contextValues,
  quotes: z.partialRecord(z.enum(contextFields), excerpt).optional()
});
const savedContext = contextProposalSchema.extend({
  status: z.enum(["pending", "confirmed"]),
  grantAtMs: z.int().nonnegative(),
  reportedAtMs: z.int().nonnegative(),
  confirmedAtMs: z.int().nonnegative().optional()
});
const savedTiming = z.strictObject({
  day: z.iso.date(),
  precision: timePrecisionSchema,
  state: z.enum(["grounded", "inferred"]),
  quote: z.string().trim().min(1).max(100),
  timeZone: z.string().max(80).optional(),
  timezoneOffsetMinutes: z.int().min(-840).max(840).optional()
});
const metadataSchema = z.strictObject({
  format: z.literal("assistant-growth-v1"),
  timing: savedTiming.optional(),
  context: savedContext.optional(),
  materials: z.array(excerpt).max(12).optional(),
  materialKey: z.string().length(64).optional(),
  assessmentHabit: z.strictObject({ id: z.uuid(), day: z.iso.date(), opportunityKey: z.string().max(100).optional() }).optional(),
  assessmentClock: z.strictObject({ timeZone: z.string().max(80).optional(),
    timezoneOffsetMinutes: z.int().min(-840).max(840).optional() }).optional(),
  assessmentAttribution: z.strictObject({
    assistance: z.enum(["independent", "tool_assisted", "ai_assisted", "delegated", "unknown"]).optional(),
    contribution: z.boolean().optional()
  }).optional(),
  practice: z.strictObject({ id: z.uuid(), source: z.literal("self_report"),
    assistance: z.enum(["unknown", "independent_claimed", "ai_assisted", "tool_assisted", "delegated"]) }).optional()
});

export type GrowthTiming = z.infer<typeof savedTiming>;
export type ContextProposal = z.infer<typeof contextProposalSchema>;
export type GrowthMetadata = z.infer<typeof metadataSchema>;

export function normalizePracticeAssessmentAssistance(assistance: NonNullable<GrowthMetadata["practice"]>["assistance"] | undefined) {
  if (assistance === "unknown") return undefined;
  return assistance === "independent_claimed" ? "independent" : assistance;
}

export function readGrowthAssessmentAttribution(metadata: GrowthMetadata | null) {
  const attribution = metadata?.assessmentAttribution;
  return {
    // An explicit correction to unknown also supersedes the older practice feedback.
    assistance: attribution?.assistance ?? normalizePracticeAssessmentAssistance(metadata?.practice?.assistance) ?? null,
    contribution: attribution?.contribution ?? null
  };
}

export function retainStatedContextValues(candidate: ContextProposal, message = candidate.quote): ContextProposal | null {
  const values: ContextProposal["values"] = {};
  const quotes: NonNullable<ContextProposal["quotes"]> = {};
  for (const field of contextFields) {
    const value = candidate.values[field];
    const quote = candidate.quotes ? candidate.quotes[field] : candidate.quote;
    if (typeof value !== "number" || !quote || !candidate.quote.includes(quote) || !groundedWorkSource(message, quote, "reference") ||
        !supportsContextValue(field, value, quote, message)) continue;
    values[field] = value;
    quotes[field] = quote;
  }
  return hasAbilityContextObservation(values) ? { quote: candidate.quote, values, quotes } : null;
}

export function readGrowthMetadata(value: unknown): GrowthMetadata | null {
  return metadataSchema.safeParse(value).data ?? null;
}

export function projectGrowthMetadata(value: unknown, contextGrantAt?: number) {
  const meta = readGrowthMetadata(value);
  if (!meta) return {};
  const context = meta.context && meta.context.grantAtMs === contextGrantAt ? meta.context : undefined;
  const grounded = context && retainStatedContextValues(context);
  return {
    ...(meta.timing ? {
      proposedTiming: { day: meta.timing.day, precision: meta.timing.precision, state: meta.timing.state }
    } : {}),
    ...(context && grounded ? {
      contextCandidate: { status: context.status, values: grounded.values, researchEligible: false as const }
    } : {})
  };
}

export function confirmGrowthContext(value: unknown, grantAtMs: number, nowMs: number): GrowthMetadata | null {
  const metadata = readGrowthMetadata(value);
  if (!metadata?.context || metadata.context.grantAtMs !== grantAtMs || !retainStatedContextValues(metadata.context)) return null;
  if (metadata.context.status === "confirmed") return metadata;
  return {
    ...metadata,
    context: { ...metadata.context, status: "confirmed", confirmedAtMs: nowMs }
  };
}
