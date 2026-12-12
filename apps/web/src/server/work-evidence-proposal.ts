import { z } from "zod";
import { canGroundWorkEvidence, deniesAiAssistance, groundedWorkEvidence, groundedWorkSource, workDomains, type WorkDomain } from "./work-evidence";
import { contextProposalSchema, retainStatedContextValues, type ContextProposal, type GrowthTiming } from "./work-evidence-context";
import { attachedMaterialKey } from "./work-material";

const domain = z.enum(Object.keys(workDomains) as WorkDomain[]);
const excerpt = z.string().trim().min(2).max(180);
const outcome = excerpt.nullable();
const timing = z.strictObject({
  day: z.iso.date(),
  precision: z.enum(["exact", "day", "period"]),
  quote: z.string().trim().min(1).max(100),
  source: z.enum(["stated", "inferred"])
});
const reference = { evidenceId: z.uuid(), expectedRevision: z.int().min(0) };
const materialQuotes = z.array(excerpt.min(6)).max(3).optional();
const proposal = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("create"), domain, actionQuote: excerpt.min(8), actionStart: z.int().min(0).optional(),
    outcomeQuote: outcome.optional(), timing: timing.optional(), context: contextProposalSchema.optional(), materialQuotes
  }),
  z.strictObject({
    op: z.literal("enrich"), ...reference, anchorQuote: excerpt, outcomeQuote: excerpt.optional(),
    timing: timing.optional(), context: contextProposalSchema.optional(), materialQuotes
  }),
  z.strictObject({
    op: z.literal("correct"), ...reference, anchorQuote: excerpt, actionQuote: excerpt.min(8).optional(),
    outcomeQuote: outcome.optional(), timing: timing.optional(), context: contextProposalSchema.optional(), materialQuotes
  }),
  // A duplicate only acknowledges a grounded reference. Extra provider fields cannot write evidence.
  z.object({ op: z.literal("duplicate"), ...reference, anchorQuote: excerpt }),
  z.strictObject({ op: z.literal("clarify") }),
  z.strictObject({ op: z.literal("no_action") })
]);
const proposals = z.array(proposal).max(2);

export type GrowthCandidate = {
  id: string;
  revision: number;
  domain: string;
  actionQuote: string;
  outcomeRecorded: boolean;
  observedOn: string | null;
  reportDay: string;
  createdAt: string;
  modelId: string;
  source: "user_report";
};
export type GrowthReport = {
  reportDay: string;
  timeZone?: string | undefined;
  timezoneOffsetMinutes?: number | undefined;
};

type ProposedFields = {
  actionQuote?: string;
  outcomeQuote?: string | null;
  timing?: GrowthTiming;
  context?: ContextProposal;
  materialQuotes?: string[];
  materialKey?: string;
  statedAssistance?: { assistance: "ai_assisted"; quote: string };
};
export type GroundedGrowthChange =
  | (ProposedFields & { op: "create"; domain: WorkDomain; actionQuote: string; slot: number })
  | (ProposedFields & { op: "enrich" | "correct"; evidenceId: string; expectedRevision: number });
export type GroundedGrowthPlan = {
  changes: GroundedGrowthChange[];
  needsConfirmation: boolean;
  duplicate: boolean;
  duplicateReferences?: { id: string; revision: number }[];
};

function groundedTiming(
  value: z.infer<typeof timing>, message: string, report: GrowthReport, quoteStart?: number
): GrowthTiming | undefined {
  if (value.day > report.reportDay || !groundedWorkSource(message, value.quote, "reference", quoteStart)) return;
  const [year, month, day] = value.day.split("-").map(Number);
  const relativeDays = new Map([["今天", 0], ["昨天", 1], ["前天", 2], ["today", 0], ["yesterday", 1]]);
  const difference = relativeDays.get(value.quote.toLowerCase());
  const relativeDay = difference === undefined ? null
    : new Date(Date.parse(report.reportDay + "T00:00:00Z") - difference * 86_400_000).toISOString().slice(0, 10);
  if (relativeDay !== null && relativeDay !== value.day) return;
  const absoluteQuote = value.quote === value.day || value.quote === `${year}年${month}月${day}日`;
  const localAnchor = report.timeZone !== undefined || report.timezoneOffsetMinutes !== undefined;
  const grounded = value.source === "stated" && (absoluteQuote || (localAnchor && relativeDay === value.day));
  return {
    day: value.day,
    precision: grounded && value.precision === "exact" ? "day" : value.precision,
    state: grounded ? "grounded" : "inferred",
    quote: value.quote,
    ...(report.timeZone !== undefined ? { timeZone: report.timeZone } : {}),
    ...(report.timezoneOffsetMinutes !== undefined ? { timezoneOffsetMinutes: report.timezoneOffsetMinutes } : {})
  };
}

function statedNarrativeTiming(message: string, report: GrowthReport): GrowthTiming | undefined {
  // A leading stated date scopes a single narrative. A second different date
  // makes that scope ambiguous, so leave event attribution to explicit timing.
  const leading = /^\s*(今天|昨天|前天|\d{4}-\d{2}-\d{2})/u.exec(message);
  if (!leading) return;
  const quote = leading[1]!;
  const dates = new Set([...message.matchAll(/今天|昨天|前天|\d{4}-\d{2}-\d{2}/gu)]
    .filter((match) => groundedWorkSource(message, match[0], "reference", match.index))
    .map((match) => match[0]));
  if (dates.size !== 1 || !dates.has(quote)) return;
  const relativeDays = new Map([["今天", 0], ["昨天", 1], ["前天", 2]]);
  const difference = relativeDays.get(quote);
  const day = difference === undefined ? quote
    : new Date(Date.parse(report.reportDay + "T00:00:00Z") - difference * 86_400_000).toISOString().slice(0, 10);
  if (!z.iso.date().safeParse(day).success) return;
  return groundedTiming({ day, precision: "day", quote, source: "stated" }, message, report,
    leading[0].lastIndexOf(quote));
}

export function statedAiAssistance(message: string): ProposedFields["statedAssistance"] {
  const statements = message.match(/[^。！？!?\r\n]+/gu) ?? [];
  const quote = statements.find((statement) => statement.length <= 180 && /我|本人/u.test(statement) &&
    !deniesAiAssistance(statement) &&
    /(?:AI|大模型|智能助手|人工智能).{0,12}(?:协作|协助|辅助|帮助)|(?:借助|使用|用).{0,8}(?:AI|大模型).{0,8}(?:协作|协助|辅助)/iu.test(statement) &&
    canGroundWorkEvidence(statement) && groundedWorkSource(message, statement, "reference"));
  return quote ? { assistance: "ai_assisted", quote } : undefined;
}

export function groundGrowthPlan(
  value: unknown, message: string, report: GrowthReport,
  candidates: readonly GrowthCandidate[], contextAllowed: boolean
): GroundedGrowthPlan {
  const result: GroundedGrowthPlan = { changes: [], needsConfirmation: false, duplicate: false };
  if (!canGroundWorkEvidence(message) || value === undefined) return result;
  const narrativeTiming = statedNarrativeTiming(message, report);
  const statedAssistance = statedAiAssistance(message);
  const parsed = proposals.safeParse(value);
  if (!parsed.success) {
    if (Array.isArray(value) && value.some((item) => item && typeof item === "object" && Object.hasOwn(item, "op"))) {
      result.needsConfirmation = true;
      return result;
    }
    // Older provider payloads carry quotes without an event relationship. They
    // can record an initial event only when there is no ambiguous history.
    const legacy = groundedWorkEvidence(value, message, "legacy-proposal");
    if (legacy.length && candidates.length) result.needsConfirmation = true;
    else result.changes = legacy.map(({ domain, actionQuote, outcomeQuote }, slot) =>
      ({ op: "create", domain, actionQuote, outcomeQuote, slot,
        ...(narrativeTiming?.state === "grounded" ? { timing: narrativeTiming } : {}),
        ...(statedAssistance ? { statedAssistance } : {}) }));
    return result;
  }
  const usedActions = new Set<number>();
  const usedRows = new Set<string>();
  for (const [slot, item] of parsed.data.entries()) {
    if (item.op === "no_action") continue;
    if (item.op === "clarify") {
      result.needsConfirmation = true;
      continue;
    }
    if (item.op !== "create") {
      const target = candidates.find((row) => row.id === item.evidenceId && row.revision === item.expectedRevision);
      if (!target || usedRows.has(target.id) || !groundedWorkSource(message, item.anchorQuote, "reference")) {
        result.needsConfirmation = true;
        continue;
      }
      usedRows.add(target.id);
      if (item.op === "duplicate") {
        result.duplicate = true;
        (result.duplicateReferences ??= []).push({ id: target.id, revision: target.revision });
        if (statedAssistance) result.changes.push({ op: "enrich", evidenceId: target.id,
          expectedRevision: target.revision, statedAssistance });
        continue;
      }
    }
    const actionQuote = item.op === "enrich" ? undefined : item.actionQuote;
    const action = actionQuote
      ? groundedWorkSource(message, actionQuote, "action", item.op === "create" ? item.actionStart : undefined)
      : null;
    if (actionQuote && (!action || usedActions.has(action.start))) {
      result.needsConfirmation = true;
      continue;
    }
    if (action) usedActions.add(action.start);
    const fields: ProposedFields = {};
    if (statedAssistance) fields.statedAssistance = statedAssistance;
    if (actionQuote) fields.actionQuote = actionQuote;
    // A question mark cannot belong to a grounded action. Keep an explicitly
    // attached prompt separate from the user's work submitted for grading.
    if (action && parsed.data.length === 1) {
      const key = attachedMaterialKey(message.slice(action.end));
      if (key) fields.materialKey = key;
    }
    if (item.materialQuotes) {
      const material = [...new Set(item.materialQuotes)].filter((quote) =>
        quote !== actionQuote && quote !== item.outcomeQuote && message.includes(quote) && canGroundWorkEvidence(quote));
      if (material.length) fields.materialQuotes = material;
    }
    if (item.outcomeQuote === null && item.op === "correct") fields.outcomeQuote = null;
    if (item.outcomeQuote) {
      const supported = groundedWorkSource(message, item.outcomeQuote, "result");
      if (!supported || (action && supported.start < action.end)) {
        result.needsConfirmation = true;
        if (item.op !== "create") continue;
      } else fields.outcomeQuote = item.outcomeQuote;
    }
    if (item.timing) {
      const resolved = groundedTiming(item.timing, message, report);
      if (resolved) fields.timing = resolved;
    }
    if (item.op === "create" && narrativeTiming?.state === "grounded" &&
        (!fields.timing || (fields.timing.state === "inferred" && fields.timing.day === narrativeTiming.day))) {
      fields.timing = narrativeTiming;
    }
    if (contextAllowed && item.context && groundedWorkSource(message, item.context.quote, "reference")) {
      const stated = retainStatedContextValues(item.context, message);
      if (stated) fields.context = stated;
    }
    if (item.op === "create") {
      result.changes.push({ ...fields, op: "create", domain: item.domain, actionQuote: item.actionQuote, slot });
    } else if (Object.keys(fields).length) {
      result.changes.push({ ...fields, op: item.op, evidenceId: item.evidenceId, expectedRevision: item.expectedRevision });
    }
  }
  return result;
}
