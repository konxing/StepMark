import { z } from "zod";
import { timePrecisionSchema } from "@stepmark/contracts";
import { abilityContextVariables, hasAbilityContextObservation } from "./research/ability-context-input";

const contextValues = abilityContextVariables.refine(hasAbilityContextObservation);

export const contextProposalSchema = z.strictObject({
  quote: z.string().trim().min(2).max(180),
  values: contextValues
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
  context: savedContext.optional()
});

export type GrowthTiming = z.infer<typeof savedTiming>;
export type ContextProposal = z.infer<typeof contextProposalSchema>;
export type GrowthMetadata = z.infer<typeof metadataSchema>;

export function retainStatedContextValues(candidate: ContextProposal): ContextProposal | null {
  const numbers = new Set([...candidate.quote.normalize("NFKC").matchAll(/-?\d+(?:\.\d+)?/gu)]
    .map(([value]) => Number(value)));
  const chineseDigits = "零一二三四五六七八九十";
  for (const [index, digit] of [...chineseDigits].entries()) {
    if (candidate.quote.includes(digit)) numbers.add(index);
  }
  if (candidate.quote.includes("两")) numbers.add(2);
  if (candidate.quote.includes("〇")) numbers.add(0);
  const values = Object.fromEntries(Object.entries(candidate.values).filter(([, value]) =>
    typeof value === "number" && numbers.has(value)));
  return Object.keys(values).length ? { ...candidate, values } : null;
}

export function readGrowthMetadata(value: unknown): GrowthMetadata | null {
  return metadataSchema.safeParse(value).data ?? null;
}

export function projectGrowthMetadata(value: unknown, contextGrantAt?: number) {
  const meta = readGrowthMetadata(value);
  if (!meta) return {};
  const context = meta.context?.grantAtMs === contextGrantAt ? meta.context : undefined;
  return {
    ...(meta.timing ? {
      proposedTiming: { day: meta.timing.day, precision: meta.timing.precision, state: meta.timing.state }
    } : {}),
    ...(context ? {
      contextCandidate: { status: context.status, values: context.values, researchEligible: false as const }
    } : {})
  };
}

export function confirmGrowthContext(value: unknown, grantAtMs: number, nowMs: number): GrowthMetadata | null {
  const metadata = readGrowthMetadata(value);
  if (!metadata?.context || metadata.context.grantAtMs !== grantAtMs) return null;
  if (metadata.context.status === "confirmed") return metadata;
  return {
    ...metadata,
    context: { ...metadata.context, status: "confirmed", confirmedAtMs: nowMs }
  };
}
