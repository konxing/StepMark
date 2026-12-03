import { randomUUID } from "node:crypto";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { requestInterventionRuleStudy } from "./intervention-rule-application";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  interventionControlContext
} from "./intervention-rule-input";
import { InterventionRuleUnavailable } from "./intervention-rule-repository";
import { readInterventionRuleAiProjection } from "./intervention-rule-result";
import { readInterventionRuleStudy } from "./intervention-rule-service";
import {
  boundedReasonCodes,
  decisionCandidate,
  domainApplicationClient,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

const WINDOW_DAYS = 1;

type CandidateInput = AssistantHandlerContext & { targetRef: string };

async function readSource(input: CandidateInput) {
  if (!input.habitIds.includes(input.targetRef)) return null;
  const goalIds = input.goalRevisions.map(({ id }) => id);
  if (goalIds.length === 0) return null;
  const link = await input.db.goalLink.findFirst({
    where: {
      targetType: "habit",
      targetId: input.targetRef,
      role: "supports",
      goalId: { in: goalIds },
      goal: { userId: input.ownerId, archivedAt: null }
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { goalId: true }
  });
  if (!link) return null;
  const controls = await input.db.workEvidence.findMany({
    where: {
      userId: input.ownerId,
      domain: "habit_intervention",
      modelId: MODEL.code,
      reviewStatus: "user_confirmed",
      createdAt: { lte: new Date(input.asOfMs) },
      context: { path: ["habitId"], equals: input.targetRef }
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 100,
    select: { id: true, context: true }
  });
  const control = controls.flatMap((row) => {
    const parsed = interventionControlContext.safeParse(row.context);
    return parsed.success && parsed.data.goalId === link.goalId ? [{ id: row.id }] : [];
  })[0];
  if (!control) return null;
  const study = await readInterventionRuleStudy(input.db, {
    ownerId: input.ownerId,
    habitId: input.targetRef,
    goalId: link.goalId,
    controlEvidenceId: control.id,
    decisionWindowDays: WINDOW_DAYS,
    asOfMs: input.asOfMs
  });
  const expectedRevision = input.goalRevisions.find(({ id }) => id === link.goalId)?.revision;
  if (study.goal.revision !== expectedRevision) return null;
  return { study, controlEvidenceId: control.id };
}

async function readCandidate(input: CandidateInput) {
  const source = await readSource(input);
  if (!source) return null;
  const { study } = source;
  return decisionCandidate(input.capability, {
    targetRef: input.targetRef,
    evidenceRevision: sha256Text(canonicalJsonText({
      goalId: study.goal.id,
      goalRevision: study.goal.revision,
      controlEvidenceId: source.controlEvidenceId,
      controlRevision: study.control.revision,
      evidenceDigest: study.evidenceDigest,
      historyDigest: study.historyDigest,
      decisionWindowDays: WINDOW_DAYS
    })),
    evidenceCount: study.native.obstacles.length + study.native.history.length,
    feedback: await projectFeedback({ ...input, targetRef: input.targetRef })
  }, input.goalRevisions);
}

async function projectFeedback(input: AssistantFeedbackInput) {
  const projection = await readInterventionRuleAiProjection(
    input.db,
    input.ownerId,
    input.targetRef,
    input.jobId
  );
  if (!projection.jobId || (input.jobId && projection.jobId !== input.jobId)) return null;
  const decision = projection.decision
    ? {
        decision: projection.decision.decision,
        selectedCandidateId: projection.decision.selectedCandidateId,
        available: projection.decision.available
      }
    : null;
  const metrics = projection.score.status === "OK" ? projection.score.metrics : null;
  const outcomeScore = metrics
    ? {
        feedbackCount: metrics.feedbackCount,
        refusals: metrics.refusals,
        meanProgress: metrics.meanProgress,
        meanBurden: metrics.meanBurden
      }
    : null;
  return {
    scoredDays: 0,
    meanLogLoss: null,
    lastScoredThrough: null,
    status: projection.status,
    modelVersion: projection.modelVersion,
    reasonCodes: boundedReasonCodes([
      ...projection.reasonCodes,
      ...projection.score.reasonCodes
    ]),
    forecastAvailable: false,
    score: null,
    closed: outcomeScore !== null,
    uncertainty: "unknown" as const,
    transfer: "not_applicable" as const,
    causalClaim: false as const,
    decision,
    outcomeScore
  };
}

function unavailable(error: unknown): boolean {
  return error instanceof InterventionRuleUnavailable ||
    (error instanceof Error && error.message === "INTERVENTION_INPUT_INVALID");
}

export const interventionRuleAssistantHandler: AssistantResearchHandler = {
  jobType: MODEL.jobType,
  prepareCandidate: async (input) => {
    const candidates = [];
    for (const targetRef of input.habitIds.slice(0, 3)) {
      if (candidates.length >= input.candidateLimit) break;
      try {
        const candidate = await readCandidate({ ...input, targetRef });
        if (candidate) candidates.push(candidate);
      } catch (error) {
        if (!unavailable(error)) throw error;
      }
    }
    return { candidates, unavailableReason: "insufficient_evidence" };
  },
  revalidate: async (input) => {
    try {
      return await readCandidate(input);
    } catch (error) {
      if (unavailable(error)) return null;
      throw error;
    }
  },
  enqueue: async (input) => {
    try {
      const source = await readSource({
        ...input,
        targetRef: input.candidate.targetRef
      });
      if (!source?.study.goal.id) return null;
      return await requestInterventionRuleStudy(
        domainApplicationClient(input.db),
        input.ownerId,
        input.candidate.targetRef,
        {
          stage: "decide",
          consentToResearch: true,
          requestId: randomUUID(),
          goalId: source.study.goal.id,
          expectedGoalRevision: source.study.goal.revision!,
          controlEvidenceId: source.controlEvidenceId,
          decisionWindowDays: WINDOW_DAYS
        },
        input.grant
      );
    } catch (error) {
      if (unavailable(error)) return null;
      throw error;
    }
  },
  projectFeedback
};
