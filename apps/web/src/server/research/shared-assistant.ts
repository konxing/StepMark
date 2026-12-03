import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  prepareBoundedCandidates,
  type DecisionCandidate,
  type DecisionFeedback,
  type DecisionRequest,
  type DecisionScoreMetrics
} from "../assistant-decision";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { ResearchJobReceipt } from "../model-fit/contracts";
import type { AssistantResearchGrant } from "./research-job-input";
import type { ResearchJobType } from "./research-job-definitions";
import type { AssistantResearchCapability } from "./research-capabilities";

const DAY_MS = 86_400_000;

export type AssistantUnavailableReason = "insufficient_evidence" | "calibration_unavailable";

export type AssistantHandlerContext = Readonly<{
  db: Prisma.TransactionClient;
  capability: AssistantResearchCapability;
  ownerId: string;
  asOfMs: number;
  message: string;
  goalRevisions: DecisionRequest["goalRevisions"];
  habitIds: readonly string[];
  abilityCodes: readonly string[];
  evidenceIds: readonly string[];
}>;

export type AssistantCandidateBatch = Readonly<{
  candidates: readonly DecisionCandidate[];
  unavailableReason: AssistantUnavailableReason;
}>;

export type AssistantFeedbackInput = Readonly<{
  db: Prisma.TransactionClient;
  capability: AssistantResearchCapability;
  ownerId: string;
  targetRef: string;
  asOfMs: number;
  jobId?: string;
}>;

export type AssistantResearchHandler = Readonly<{
  jobType: ResearchJobType;
  prepareCandidate: (
    input: AssistantHandlerContext & { candidateLimit: number }
  ) => Promise<AssistantCandidateBatch>;
  revalidate: (
    input: AssistantHandlerContext & { targetRef: string }
  ) => Promise<DecisionCandidate | null>;
  enqueue: (
    input: AssistantHandlerContext & {
      candidate: DecisionCandidate;
      grant: AssistantResearchGrant;
    }
  ) => Promise<ResearchJobReceipt | null>;
  projectFeedback: (input: AssistantFeedbackInput) => Promise<DecisionFeedback | null>;
}>;

export function decisionCandidate(
  capability: AssistantResearchCapability,
  input: {
    targetRef: string;
    evidenceRevision: string;
    evidenceCount: number;
    feedback: DecisionFeedback | null;
  },
  goalRevisions: DecisionRequest["goalRevisions"]
): DecisionCandidate {
  return {
    capabilityRef: capability.ref,
    targetRef: input.targetRef,
    evidenceRevision: input.evidenceRevision,
    evidenceCount: input.evidenceCount,
    feedback: input.feedback,
    revision: sha256Text(canonicalJsonText({
      capabilityRef: capability.ref,
      modelVersion: capability.modelVersion,
      targetRef: input.targetRef,
      evidenceRevision: input.evidenceRevision,
      goalRevisions,
      feedback: input.feedback
    }))
  };
}

export async function prepareHandlerCandidates(
  capabilities: readonly AssistantResearchCapability[],
  handlers: ReadonlyMap<string, AssistantResearchHandler>,
  context: Omit<AssistantHandlerContext, "capability">
) {
  const reasons = new Map<string, AssistantUnavailableReason>();
  const batches = await prepareBoundedCandidates({
    capabilities,
    asOfMs: context.asOfMs,
    prepare: async (capability, asOfMs, candidateLimit) => {
      const handler = handlers.get(capability.jobType);
      if (!handler || handler.jobType !== capability.jobType) return [];
      const prepared = await handler.prepareCandidate({
        ...context, capability, asOfMs, candidateLimit
      });
      reasons.set(capability.ref, prepared.unavailableReason);
      return prepared.candidates;
    }
  });
  return { batches, reasons };
}

/** A domain application owns DTO construction; its transaction callback joins the assistant transaction. */
export function domainApplicationClient(tx: Prisma.TransactionClient): PrismaClient {
  return new Proxy(tx, {
    get(target, property) {
      if (property === "$transaction") {
        return (callback: unknown) => {
          if (typeof callback !== "function") throw new Error("ASSISTANT_DOMAIN_TRANSACTION_INVALID");
          return (callback as (client: Prisma.TransactionClient) => unknown)(tx);
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    }
  }) as PrismaClient;
}

export function nextUtcDayTarget(asOfMs: number) {
  const targetFromMs = (Math.floor(asOfMs / DAY_MS) + 1) * DAY_MS;
  return { targetFromMs, targetThroughMs: targetFromMs + DAY_MS - 1 };
}

function finite(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function boundedReasonCodes(value: unknown): string[] {
  return Array.isArray(value)
    ? [...new Set(value.filter((code): code is string =>
      typeof code === "string" && /^(?:[A-Z][A-Z0-9_]{0,79}|cancelled_by_owner)$/u.test(code)
    ))].slice(0, 8)
    : [];
}

export function nativeScoreMetrics(
  value: unknown,
  scale: DecisionScoreMetrics["scale"]
): DecisionScoreMetrics | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metrics = value as Record<string, unknown>;
  const targetsScored = finite(metrics.targetsScored);
  if (targetsScored === null || !Number.isInteger(targetsScored) || targetsScored <= 0) return null;
  return {
    scale,
    targetsScored,
    meanLogLoss: finite(metrics.meanOrdinalLogLoss) ?? finite(metrics.meanLogLoss),
    meanBrier: finite(metrics.meanBrier),
    meanRps: finite(metrics.meanRps),
    coverage: finite(metrics.coverage)
  };
}

export function nativeFeedback(input: {
  status: unknown;
  modelVersion: string;
  reasonCodes?: unknown;
  forecastAvailable: boolean;
  scoreStatus?: unknown;
  metrics?: unknown;
  scale: DecisionScoreMetrics["scale"];
  uncertainty?: DecisionFeedback["uncertainty"];
  transfer?: DecisionFeedback["transfer"];
}): DecisionFeedback {
  const score = input.scoreStatus === "OK" ? nativeScoreMetrics(input.metrics, input.scale) : null;
  const rawStatus = typeof input.status === "string" ? input.status.slice(0, 40) : "unknown";
  return {
    scoredDays: 0,
    meanLogLoss: score?.meanLogLoss ?? null,
    lastScoredThrough: null,
    status: score ? "OK" : input.scoreStatus === "INSUFFICIENT" || rawStatus === "INSUFFICIENT"
      ? "INSUFFICIENT"
      : input.forecastAvailable ? "unknown" : rawStatus,
    modelVersion: input.modelVersion,
    reasonCodes: boundedReasonCodes(input.reasonCodes),
    forecastAvailable: input.forecastAvailable,
    score,
    closed: score !== null,
    uncertainty: input.uncertainty ?? "unknown",
    transfer: input.transfer ?? "unknown",
    causalClaim: false
  };
}

export function feedbackResultSummary(input: {
  jobStatus: string;
  modelCode: string;
  modelVersion: string;
  feedback: DecisionFeedback | null;
  errorCode?: string | undefined;
  available?: boolean;
}) {
  const available = input.available !== false;
  const reasons = boundedReasonCodes([
    ...(input.feedback?.reasonCodes ?? []),
    ...(input.errorCode ? [input.errorCode] : [])
  ]);
  return {
    jobStatus: input.jobStatus,
    modelCode: input.modelCode,
    modelVersion: input.feedback?.modelVersion ?? input.modelVersion,
    status: input.jobStatus === "CANCELLED" ? "CANCELLED"
      : !available ? "UNAVAILABLE"
      : input.feedback?.status ?? (input.jobStatus === "DONE" ? "unknown" : input.jobStatus),
    reasonCodes: reasons,
    forecastAvailable: available && input.jobStatus === "DONE" ? input.feedback?.forecastAvailable ?? false : false,
    scoreAvailable: available && input.jobStatus === "DONE"
      ? input.feedback !== null && (input.feedback.score !== null || (input.feedback.outcomeScore ?? null) !== null)
      : false,
    score: available && input.jobStatus === "DONE" ? input.feedback?.score ?? null : null,
    uncertainty: available ? input.feedback?.uncertainty ?? "unknown" : "unknown",
    transfer: available ? input.feedback?.transfer ?? "unknown" : "unknown",
    causalClaim: false as const,
    ...(available && input.jobStatus === "DONE" && input.feedback?.decision !== undefined
      ? { decision: input.feedback.decision }
      : {}),
    ...(available && input.jobStatus === "DONE" && input.feedback?.outcomeScore !== undefined
      ? { outcomeScore: input.feedback.outcomeScore }
      : {})
  };
}
