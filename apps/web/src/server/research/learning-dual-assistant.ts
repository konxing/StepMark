import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { requestLearningDualStudy } from "./learning-dual-application";
import {
  LearningDualUnavailable,
  readLearningDualStudy
} from "./learning-dual-repository";
import { readLearningDualProjection } from "./learning-dual-result";
import {
  decisionCandidate,
  domainApplicationClient,
  nativeFeedback,
  nextUtcDayTarget,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

type LearningIdentity = {
  seriesKey: string;
  taskId: string;
  taskVersion: string;
};

function eventIdentity(value: unknown): LearningIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  if (event.format !== "learning-dual-event-v1" || event.consent !== true ||
      typeof event.seriesKey !== "string" || !/^[a-z0-9][a-z0-9._:-]*$/iu.test(event.seriesKey) ||
      event.seriesKey.length > 80 || typeof event.taskId !== "string" ||
      !/^[0-9a-f-]{36}$/iu.test(event.taskId) || typeof event.taskVersion !== "string" ||
      event.taskVersion.length === 0 || event.taskVersion.length > 80) return null;
  return { seriesKey: event.seriesKey, taskId: event.taskId, taskVersion: event.taskVersion };
}

async function linkedIdentities(input: AssistantHandlerContext): Promise<LearningIdentity[]> {
  if (input.evidenceIds.length === 0) return [];
  const rows = await input.db.workEvidence.findMany({
    where: {
      id: { in: input.evidenceIds.slice(0, 8) },
      userId: input.ownerId,
      domain: "learning",
      reviewStatus: { in: ["system_verified", "user_confirmed"] },
      createdAt: { lte: new Date(input.asOfMs) }
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    take: 8,
    select: { taskId: true, rubric: true, context: true }
  });
  const identities = new Map<string, LearningIdentity>();
  for (const row of rows) {
    const identity = eventIdentity(row.context);
    if (!identity || row.taskId !== identity.taskId || row.rubric !== identity.taskVersion) continue;
    identities.set(JSON.stringify(identity), identity);
  }
  return [...identities.values()].slice(0, 8);
}

async function readStudy(input: AssistantHandlerContext, identity: LearningIdentity) {
  const study = await readLearningDualStudy(input.db, {
    ownerId: input.ownerId,
    ...identity,
    asOfMs: input.asOfMs
  });
  const practices = study.events.filter((event) =>
    event.kind === "practice" && "dose" in event && typeof event.dose === "number"
  );
  const tests = study.events.filter((event) =>
    event.kind === "test" && "result" in event && !event.transfer && (event.result === 0 || event.result === 1)
  );
  if (practices.length === 0 || tests.length === 0) return null;
  return study;
}

async function readCandidate(input: AssistantHandlerContext & { targetRef: string }) {
  for (const identity of await linkedIdentities(input)) {
    if (identity.seriesKey !== input.targetRef) continue;
    const study = await readStudy(input, identity);
    if (!study) return null;
    const target = nextUtcDayTarget(input.asOfMs);
    return decisionCandidate(input.capability, {
      targetRef: identity.seriesKey,
      evidenceRevision: sha256Text(canonicalJsonText({
        identity,
        evidenceDigest: study.evidenceDigest,
        target
      })),
      evidenceCount: study.events.length,
      feedback: await projectFeedback({ ...input, targetRef: identity.seriesKey })
    }, input.goalRevisions);
  }
  return null;
}

async function projectFeedback(input: AssistantFeedbackInput) {
  const projection = await readLearningDualProjection(
    input.db,
    input.ownerId,
    input.targetRef,
    input.jobId
  );
  if (!projection || (input.jobId && projection.jobId !== input.jobId)) return null;
  return nativeFeedback({
    status: projection.status,
    modelVersion: projection.modelVersion,
    reasonCodes: [
      ...projection.reasonCodes,
      ...(projection.score?.reasonCodes ?? [])
    ],
    forecastAvailable: projection.forecast !== null,
    scoreStatus: projection.score?.status,
    metrics: projection.score?.metrics,
    scale: "binary",
    uncertainty: projection.selection
      ? projection.selection.uncertaintyAvailable ? "available" : "unavailable"
      : "unknown",
    transfer: projection.forecast?.details.transfer ?? projection.transfer
  });
}

function unavailable(error: unknown): boolean {
  return error instanceof LearningDualUnavailable ||
    (error instanceof Error && error.message === "LEARNING_INPUT_INVALID");
}

export const learningDualAssistantHandler: AssistantResearchHandler = {
  jobType: "learning_dual",
  prepareCandidate: async (input) => {
    const candidates = [];
    for (const identity of await linkedIdentities(input)) {
      if (candidates.length >= input.candidateLimit) break;
      try {
        const study = await readStudy(input, identity);
        if (!study) continue;
        const target = nextUtcDayTarget(input.asOfMs);
        candidates.push(decisionCandidate(input.capability, {
          targetRef: identity.seriesKey,
          evidenceRevision: sha256Text(canonicalJsonText({
            identity,
            evidenceDigest: study.evidenceDigest,
            target
          })),
          evidenceCount: study.events.length,
          feedback: await projectFeedback({ ...input, targetRef: identity.seriesKey })
        }, input.goalRevisions));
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
      for (const identity of await linkedIdentities(input)) {
        if (identity.seriesKey !== input.candidate.targetRef || !await readStudy(input, identity)) continue;
        return await requestLearningDualStudy(
          domainApplicationClient(input.db),
          input.ownerId,
          identity.seriesKey,
          {
            stage: "forecast",
            consentToResearch: true,
            taskId: identity.taskId,
            taskVersion: identity.taskVersion,
            target: nextUtcDayTarget(input.asOfMs)
          }
        );
      }
      return null;
    } catch (error) {
      if (unavailable(error)) return null;
      throw error;
    }
  },
  projectFeedback
};
