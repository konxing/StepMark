import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { requestHierarchicalHabitStudy } from "./hierarchical-habit-application";
import { parseHierarchicalHabitJob, type HierarchicalForecastJob } from "./hierarchical-habit-input";
import {
  HierarchicalHabitUnavailable,
  readHierarchicalStudy
} from "./hierarchical-habit-repository";
import { readHierarchicalHabitProjection } from "./hierarchical-habit-result";
import {
  decisionCandidate,
  domainApplicationClient,
  nativeFeedback,
  nextUtcDayTarget,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

type PlannedTransition = HierarchicalForecastJob["target"]["plannedTransition"];

function explicitPlannedTransition(message: string): PlannedTransition | null {
  if (!/(?:计划|打算|准备|下一步|接下来)/u.test(message)) return null;
  if (/(?:不(?:要|必|再)?|别|避免|停止)(?:继续)?(?:强化|加强|恢复|重新开始|下降|降低|减少|保持|维持)/u.test(message)) {
    return null;
  }
  const matches: PlannedTransition[] = [];
  if (/(?:强化|加强)/u.test(message)) matches.push("reinforcement");
  if (/(?:恢复|重新开始)/u.test(message)) matches.push("recovery");
  if (/(?:下降|降低|减少)/u.test(message)) matches.push("decline");
  if (/(?:保持|维持)(?:现状|不变)/u.test(message)) matches.push("none");
  return matches.length === 1 ? matches[0]! : null;
}

async function readApprovedSource(input: AssistantHandlerContext & { targetRef: string }) {
  if (!input.habitIds.includes(input.targetRef)) return null;
  const plannedTransition = explicitPlannedTransition(input.message);
  if (!plannedTransition) return null;
  const row = await input.db.modelFitJob.findFirst({
    where: {
      userId: input.ownerId,
      subjectType: "habit",
      subjectId: input.targetRef,
      jobType: "hierarchical_habit",
      modelCode: "habit-hier-map-v1",
      requestSource: "hierarchical_request",
      status: "DONE",
      inputPayload: { path: ["stage"], equals: "forecast" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, requestedRevision: true, inputPayload: true }
  });
  if (!row) return null;
  const payload = parseHierarchicalHabitJob(row.inputPayload);
  if (payload.stage !== "forecast") return null;
  const study = await readHierarchicalStudy(input.db, {
    ...payload,
    ownerId: input.ownerId,
    targetId: input.targetRef,
    asOfMs: input.asOfMs
  });
  return { row, payload, study, plannedTransition };
}

async function readCandidate(input: AssistantHandlerContext & { targetRef: string }) {
  const source = await readApprovedSource(input);
  if (!source) return null;
  const target = { ...nextUtcDayTarget(input.asOfMs), plannedTransition: source.plannedTransition };
  const evidenceRevision = sha256Text(canonicalJsonText({
    sourceJobId: source.row.id,
    sourceRevision: source.row.requestedRevision,
    calibrationDigest: source.study.calibrationDigest,
    evidenceDigest: source.study.evidenceDigest,
    target
  }));
  return decisionCandidate(input.capability, {
    targetRef: input.targetRef,
    evidenceRevision,
    evidenceCount: source.study.topics.reduce((total, topic) => total + topic.ratings.length, 0),
    feedback: await projectFeedback({
      ...input,
      targetRef: input.targetRef
    })
  }, input.goalRevisions);
}

async function projectFeedback(input: AssistantFeedbackInput) {
  const projection = await readHierarchicalHabitProjection(
    input.db,
    input.ownerId,
    input.targetRef,
    input.jobId
  );
  if (!projection || (input.jobId && projection.jobId !== input.jobId)) return null;
  const metrics = projection.score?.metrics as Record<string, unknown> | null | undefined;
  return nativeFeedback({
    status: projection.status,
    modelVersion: input.capability.modelVersion,
    reasonCodes: projection.reasonCodes,
    forecastAvailable: projection.forecast !== null,
    scoreStatus: projection.score?.status,
    metrics,
    scale: "ordinal_0_4",
    uncertainty: Array.isArray(metrics?.improvementInterval95) ? "available" : "unknown",
    transfer: projection.reasonCodes.includes("HIERARCHICAL_TRANSFER_NOT_SUPPORTED") ? "not_supported" : "unknown"
  });
}

function unavailable(error: unknown): boolean {
  return error instanceof HierarchicalHabitUnavailable ||
    (error instanceof Error && ["RESEARCH_HABIT_NOT_FOUND", "HIERARCHICAL_INPUT_INVALID"].includes(error.message));
}

export const hierarchicalHabitAssistantHandler: AssistantResearchHandler = {
  jobType: "hierarchical_habit",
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
    const source = await readApprovedSource({ ...input, targetRef: input.candidate.targetRef });
    if (!source) return null;
    try {
      return await requestHierarchicalHabitStudy(
        domainApplicationClient(input.db),
        input.ownerId,
        input.candidate.targetRef,
        {
          stage: "forecast",
          consentToResearch: true,
          calibrationVersion: source.payload.calibrationVersion,
          dimension: source.payload.dimension,
          topics: source.payload.topics,
          target: {
            ...nextUtcDayTarget(input.asOfMs),
            plannedTransition: source.plannedTransition
          }
        }
      );
    } catch (error) {
      if (unavailable(error)) return null;
      throw error;
    }
  },
  projectFeedback
};
