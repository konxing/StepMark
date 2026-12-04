import { z } from "zod";
import type { AiCompletionDiagnostics } from "./ai-completion-contract";
import type { AssistantResearchCapability } from "./research/research-capabilities";

export const DECISION_SCHEMA_VERSION = 1;
export const DECISION_PROMPT_VERSION = "assistant-decision-v1";
export const DECISION_MAX_ACTIONS = 3;
export const DECISION_MAX_CANDIDATES = 8;
export const DECISION_CANDIDATE_CONCURRENCY = 2;
export const DECISION_VALID_MS = 60_000;

const ref = z.string().min(1).max(100).regex(/^[a-z0-9][a-z0-9._-]*$/u);
const revision = z.string().regex(/^[0-9a-f]{64}$/u);
const researchAction = z.strictObject({
  kind: z.literal("request_research"),
  capabilityRef: ref,
  targetRef: ref,
  revision,
  stage: z.enum(["select", "decide"]),
  reason: z.enum(["relevant_evidence", "goal_alignment", "closed_feedback"])
});
const decisionActionsSchema = z.array(z.discriminatedUnion("kind", [
  researchAction,
  z.strictObject({ kind: z.literal("ask_clarification") }),
  z.strictObject({
    kind: z.literal("no_action"),
    reason: z.enum(["no_relevant_work", "insufficient_evidence", "user_declined"])
  })
])).max(DECISION_MAX_ACTIONS + 1).superRefine((items, ctx) => {
  const requests = items.filter((item) => item.kind === "request_research");
  const questions = items.filter((item) => item.kind === "ask_clarification");
  if (requests.length > DECISION_MAX_ACTIONS || questions.length > 1 ||
      (items.length > 1 && items.some((item) => item.kind === "no_action"))) {
    ctx.addIssue({ code: "custom", message: "Invalid decision action count" });
  }
});

export type ResearchDecisionAction = z.infer<typeof researchAction>;
export type DecisionAction = z.infer<typeof decisionActionsSchema>[number];
export type ProposedDecision = Readonly<{
  status: "valid" | "legacy" | "invalid";
  actions: readonly DecisionAction[];
}>;

export type DecisionScoreMetrics = Readonly<{
  scale: "ordinal_0_4" | "binary";
  targetsScored: number;
  meanLogLoss: number | null;
  meanBrier: number | null;
  meanRps: number | null;
  coverage: number | null;
}>;

export type DecisionFeedback = Readonly<{
  /** Legacy dual-habit fields remain stable for old clients. */
  scoredDays: number;
  meanLogLoss: number | null;
  lastScoredThrough: string | null;
  status: string;
  modelVersion: string | null;
  reasonCodes: readonly string[];
  forecastAvailable: boolean;
  score: DecisionScoreMetrics | null;
  closed: boolean;
  uncertainty: "available" | "unavailable" | "unknown";
  transfer: "unknown" | "trained_task_only" | "not_applicable" | "not_supported";
  causalClaim: false;
  decision?: Readonly<{
    decision: "recommend" | "no_action";
    selectedCandidateId: string | null;
    available: boolean;
  }> | null;
  outcomeScore?: Readonly<{
    feedbackCount: number;
    refusals: number;
    meanProgress: number | null;
    meanBurden: number | null;
  }> | null;
}>;

export type DecisionResultSummary = Readonly<{
  jobStatus: string;
  modelCode: string;
  modelVersion: string;
  status: string;
  reasonCodes: readonly string[];
  forecastAvailable: boolean;
  scoreAvailable: boolean;
  score: DecisionScoreMetrics | null;
  uncertainty: DecisionFeedback["uncertainty"];
  transfer: DecisionFeedback["transfer"];
  causalClaim: false;
  decision?: DecisionFeedback["decision"];
  outcomeScore?: DecisionFeedback["outcomeScore"];
}>;

export type DecisionCandidate = Readonly<{
  capabilityRef: string;
  targetRef: string;
  evidenceRevision: string;
  revision: string;
  evidenceCount: number;
  feedback: DecisionFeedback | null;
}>;

export function hasClosedDecisionFeedback(feedback: DecisionCandidate["feedback"]): boolean {
  if (!feedback) return false;
  const legacy = feedback as Partial<DecisionFeedback>;
  // Old persisted candidates have no explicit closed flag; their scoredDays
  // came only from settled, independent PredictionRecord outcomes.
  return legacy.closed === true || (legacy.closed === undefined && legacy.scoredDays! > 0);
}

/** Owner and request authority are kept on the server. Only the prompt view leaves it. */
export type DecisionRequest = Readonly<{
  decisionId: string;
  ownerId: string;
  startedAtMs: number;
  persistentGrantAtMs?: number;
  goalRevisions: readonly { id: string; revision: number }[];
  capabilities: readonly AssistantResearchCapability[];
  candidates: readonly DecisionCandidate[];
  unavailable: readonly {
    capabilityRef: string;
    reason: "native_unavailable" | "insufficient_evidence" | "calibration_unavailable";
  }[];
  budget: Readonly<{ maxResearchActions: number; maxQuestions: 1 }>;
}>;

type ResearchRejection =
  | "owner_mismatch" | "expired" | "authorization_revoked" | "capability_unavailable"
  | "target_unavailable" | "stale_revision" | "duplicate" | "budget_exceeded";

export type DecisionOutcome =
  | { kind: "request_research"; status: "queued"; capabilityRef: string; targetRef: string;
      jobId: string; jobRevision: number; reason: ResearchDecisionAction["reason"];
      jobStatus?: string; errorCode?: string; resultSummary?: DecisionResultSummary }
  | { kind: "request_research"; status: "rejected"; capabilityRef: string; targetRef: string; reason: ResearchRejection }
  | { kind: "ask_clarification"; status: "executed" | "rejected"; reason: "follow_up_gate" }
  | { kind: "no_action"; status: "no_action"; reason: string };

export type DecisionReceipt = Readonly<{
  decisionId: string;
  source: "api_llm" | "deterministic";
  model: string | null;
  schemaVersion: typeof DECISION_SCHEMA_VERSION;
  promptVersion: typeof DECISION_PROMPT_VERSION;
  providerCall?: AiCompletionDiagnostics;
  errorCode?: string;
  outcomes: DecisionOutcome[];
}>;

export function parseProposedDecision(value: unknown): ProposedDecision {
  if (value === undefined) return { status: "legacy", actions: [] };
  const parsed = decisionActionsSchema.safeParse(value);
  return parsed.success ? { status: "valid", actions: parsed.data } : { status: "invalid", actions: [] };
}

export const decisionInstructions = `
For an opted-in structuredDecision, add an "actions" array to the same JSON response.
Choose only relevant candidates. Copy their capabilityRef, targetRef and revision exactly.
A background action has keys {"kind":"request_research","capabilityRef","targetRef","revision","stage":"select|decide","reason":"relevant_evidence|goal_alignment|closed_feedback"}. Copy stage from the selected capability.
Use the bounded model feedback summary to inform the decision. closed_feedback is valid only when feedback.closed is true and feedback.score.targetsScored is positive. Unknown or INSUFFICIENT labels are not improvements. Feedback is not a training label or formal score.
At most structuredDecision.budget.maxResearchActions distinct background actions are allowed.
If an optional clarification is necessary use {"kind":"ask_clarification"} and the existing "followUp" field.
If no action is supported use [{"kind":"no_action","reason":"no_relevant_work|insufficient_evidence|user_declined"}].
Keep ordinary evidence, goals, refit requests and advice in their existing fields.
Never claim a job was queued or completed. Do not produce commands, URLs, paths, permissions, scoring or model parameters.
`;

export function decisionPromptView(request: DecisionRequest) {
  return {
    schemaVersion: DECISION_SCHEMA_VERSION,
    goalRevisions: request.goalRevisions,
    capabilities: request.capabilities.map(({ jobType: _jobType, ...description }) => description),
    candidates: request.candidates.map(({ evidenceRevision: _evidenceRevision, ...candidate }) => candidate),
    unavailable: request.unavailable,
    budget: request.budget
  };
}

export function rejectResearchAction(action: ResearchDecisionAction, reason: ResearchRejection): DecisionOutcome {
  return { kind: action.kind, status: "rejected", capabilityRef: action.capabilityRef, targetRef: action.targetRef, reason };
}

/** Run domain candidate loaders with one snapshot time and global work bounds. */
export async function prepareBoundedCandidates(input: {
  capabilities: readonly AssistantResearchCapability[];
  asOfMs: number;
  prepare: (
    capability: AssistantResearchCapability,
    asOfMs: number,
    limit: number
  ) => Promise<readonly DecisionCandidate[]>;
}) {
  const batches: { capabilityRef: string; candidates: readonly DecisionCandidate[] }[] = [];
  let produced = 0;
  for (let offset = 0; offset < input.capabilities.length && produced < DECISION_MAX_CANDIDATES;
       offset += DECISION_CANDIDATE_CONCURRENCY) {
    const remaining = DECISION_MAX_CANDIDATES - produced;
    const pair = input.capabilities.slice(offset, offset + DECISION_CANDIDATE_CONCURRENCY);
    // Split the remaining read budget before starting either promise. Unused
    // slots are reconsidered only after both bounded loaders have finished.
    const limits = pair.map((_, index) => Math.floor(remaining / pair.length) +
      (index < remaining % pair.length ? 1 : 0));
    const loaded = await Promise.all(pair.map((capability, index) => {
      const limit = limits[index]!;
      if (limit === 0) return Promise.resolve([]);
      return input.prepare(capability, input.asOfMs, limit);
    }));
    for (const [index, candidates] of loaded.entries()) {
      const accepted = candidates.slice(0, limits[index]);
      batches.push({ capabilityRef: pair[index]!.ref, candidates: accepted });
      produced += accepted.length;
    }
  }
  return batches;
}

type Assessment =
  | { action: ResearchDecisionAction; rejection: ResearchRejection }
  | { action: ResearchDecisionAction; rejection: null; candidate: DecisionCandidate; capability: AssistantResearchCapability };

/** Evaluate one proposal against an independently refreshed owner context. */
export function assessResearchActions(
  request: DecisionRequest,
  proposal: ProposedDecision,
  current: {
    ownerId: string;
    nowMs: number;
    authorized: boolean;
    candidates: readonly DecisionCandidate[];
    capabilities: readonly AssistantResearchCapability[];
    budget: number;
  }
): Assessment[] {
  const seen = new Set<string>();
  let remaining = Math.min(request.budget.maxResearchActions, current.budget, DECISION_MAX_ACTIONS);
  return proposal.actions.flatMap<Assessment>((action) => {
    if (action.kind !== "request_research") return [];
    const key = `${action.capabilityRef}:${action.targetRef}`;
    const proposed = request.candidates.find((item) =>
      item.capabilityRef === action.capabilityRef && item.targetRef === action.targetRef
    );
    const capability = current.capabilities.find((item) =>
      item.ref === action.capabilityRef && item.stage === action.stage &&
      request.capabilities.some((prior) => prior.ref === item.ref && prior.modelVersion === item.modelVersion)
    );
    const refreshed = current.candidates.find((item) =>
      item.capabilityRef === action.capabilityRef && item.targetRef === action.targetRef
    );
    let reason: ResearchRejection | null = null;
    if (request.ownerId !== current.ownerId) reason = "owner_mismatch";
    else if (!current.authorized) reason = "authorization_revoked";
    else if (current.nowMs < request.startedAtMs || current.nowMs - request.startedAtMs > DECISION_VALID_MS) reason = "expired";
    else if (!capability) reason = "capability_unavailable";
    else if (!proposed || !refreshed) reason = "target_unavailable";
    else if (proposed.revision !== action.revision || refreshed.revision !== action.revision) reason = "stale_revision";
    else if (seen.has(key)) reason = "duplicate";
    else if (remaining <= 0) reason = "budget_exceeded";
    else if (action.reason === "closed_feedback" && !hasClosedDecisionFeedback(refreshed.feedback)) reason = "target_unavailable";
    else if (action.reason === "goal_alignment" && !request.goalRevisions.length) reason = "target_unavailable";
    if (reason || !capability || !refreshed) return [{ action, rejection: reason ?? "target_unavailable" }];
    seen.add(key);
    remaining--;
    return [{ action, rejection: null, candidate: refreshed, capability }];
  });
}
