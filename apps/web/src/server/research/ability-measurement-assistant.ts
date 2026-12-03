import { enqueueAbilityResearchJob } from "../model-fit/enqueue";
import {
  MEASUREMENT_MIN_INDEPENDENT_TASKS,
  readAbilityEvidenceSnapshot
} from "./ability-research-repository";
import { readMeasurementResearchProjection } from "./ability-research-projection";
import {
  decisionCandidate,
  nativeFeedback,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

async function projectFeedback(input: AssistantFeedbackInput) {
  const projection = await readMeasurementResearchProjection(input.db, {
    userId: input.ownerId,
    asOfMs: input.asOfMs
  });
  return nativeFeedback({
    status: projection.resultStatus ?? projection.status,
    modelVersion: projection.modelVersion,
    reasonCodes: projection.reasonCodes ?? [],
    forecastAvailable: false,
    scale: "ordinal_0_4",
    transfer: "not_applicable"
  });
}

async function readCandidate(input: AssistantHandlerContext) {
  const snapshot = await readAbilityEvidenceSnapshot(input.db, {
    userId: input.ownerId,
    asOfMs: input.asOfMs
  });
  const groups = new Map<string, Set<string>>();
  for (const { abilityCode, evidence } of snapshot.abilities) {
    for (const row of evidence) {
      if (!row.taskId || row.value === null || !row.independentContribution ||
          !row.subdimension || row.subdimension === "unclassified" ||
          !row.difficulty || row.difficulty === "unknown" ||
          (row.assistance !== "independent" && row.assistance !== "tool_assisted") ||
          (row.reviewStatus !== "system_verified" && row.reviewStatus !== "user_confirmed")) continue;
      const key = JSON.stringify([abilityCode, row.rubricVersion, row.subdimension, row.difficulty, row.assistance]);
      const tasks = groups.get(key) ?? new Set<string>();
      tasks.add(row.taskId);
      groups.set(key, tasks);
    }
  }
  const evidenceCount = Math.max(0, ...Array.from(groups.values(), (tasks) => tasks.size));
  if (evidenceCount < MEASUREMENT_MIN_INDEPENDENT_TASKS) return null;
  return decisionCandidate(input.capability, {
    targetRef: "all",
    evidenceRevision: snapshot.evidenceRevisionHash,
    evidenceCount,
    feedback: await projectFeedback({ ...input, targetRef: "all" })
  }, input.goalRevisions);
}

export const abilityMeasurementAssistantHandler: AssistantResearchHandler = {
  jobType: "ability_measurement",
  prepareCandidate: async (input) => {
    const candidate = input.candidateLimit > 0 ? await readCandidate(input) : null;
    return { candidates: candidate ? [candidate] : [], unavailableReason: "insufficient_evidence" };
  },
  revalidate: (input) => input.targetRef === "all" ? readCandidate(input) : Promise.resolve(null),
  enqueue: (input) => enqueueAbilityResearchJob(input.db, {
    userId: input.ownerId,
    abilityCode: "all",
    mode: "measurement",
    assistantDecision: input.grant
  }),
  projectFeedback
};
