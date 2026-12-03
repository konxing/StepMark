import { readHabitPredictionDiagnostics } from "../habit-prediction-diagnostics";
import { enqueueDualHabitResearch } from "../model-fit-queue";
import {
  dualHabitEvidenceRevision,
  readDualHabitEvidenceSnapshot
} from "./dual-habit-research-repository";
import {
  decisionCandidate,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

const MIN_DUAL_SELF_REPORT_DAYS = 16;

async function projectFeedback(input: AssistantFeedbackInput) {
  const closed = await readHabitPredictionDiagnostics(input.db, {
    userId: input.ownerId,
    habitId: input.targetRef,
    limit: 20,
    closedAsOf: new Date(input.asOfMs)
  });
  if (closed.scoredCount === 0) return null;
  const model = closed.models.find((row) => row.modelCode === input.capability.modelCode) ?? closed.models[0];
  return {
    scoredDays: closed.scoredCount,
    meanLogLoss: closed.meanLogLoss,
    lastScoredThrough: closed.lastScoredThrough,
    status: "OK",
    modelVersion: model?.parameterVersion ?? null,
    reasonCodes: [],
    forecastAvailable: true,
    score: {
      scale: "ordinal_0_4" as const,
      targetsScored: closed.scoredCount,
      meanLogLoss: closed.meanLogLoss,
      meanBrier: null,
      meanRps: null,
      coverage: null
    },
    closed: true,
    uncertainty: "unknown" as const,
    transfer: "not_applicable" as const,
    causalClaim: false as const
  };
}

async function readTarget(
  input: AssistantHandlerContext,
  targetRef: string
) {
  const snapshot = await readDualHabitEvidenceSnapshot(input.db, {
    userId: input.ownerId,
    habitId: targetRef,
    asOfMs: input.asOfMs
  }).catch((error: unknown) => {
    if (error instanceof Error && error.message === "RESEARCH_HABIT_NOT_FOUND") return null;
    throw error;
  });
  if (!snapshot) return null;
  const days = ["initiation", "execution"].map((dimension) => new Set(snapshot.ratings
    .filter((row) => row.target === dimension && row.source === "self_report" && row.value !== null)
    .map((row) => row.localDate)).size);
  const evidenceCount = Math.max(...days);
  if (evidenceCount < MIN_DUAL_SELF_REPORT_DAYS) return null;
  const feedback = await projectFeedback({ ...input, targetRef });
  return decisionCandidate(input.capability, {
    targetRef,
    evidenceRevision: dualHabitEvidenceRevision(snapshot),
    evidenceCount,
    feedback
  }, input.goalRevisions);
}

export const dualHabitAssistantHandler: AssistantResearchHandler = {
  jobType: "dual_habit_research",
  prepareCandidate: async (input) => {
    const candidates = [];
    for (const targetRef of input.habitIds.slice(0, 3)) {
      if (candidates.length >= input.candidateLimit) break;
      const candidate = await readTarget(input, targetRef);
      if (candidate) candidates.push(candidate);
    }
    return { candidates, unavailableReason: "insufficient_evidence" };
  },
  revalidate: (input) => readTarget(input, input.targetRef),
  enqueue: (input) => enqueueDualHabitResearch(input.db, {
    userId: input.ownerId,
    habitId: input.candidate.targetRef,
    assistantDecision: input.grant
  }),
  projectFeedback
};
