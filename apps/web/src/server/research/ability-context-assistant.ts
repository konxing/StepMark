import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { requestAbilityContextStudy } from "./ability-context-application";
import { abilityContextCalibration } from "./ability-context-input";
import {
  AbilityContextUnavailable,
  readAbilityContextStudy,
  readAbilityContextTarget
} from "./ability-context-repository";
import { readAbilityContextProjection } from "./ability-context-result";
import { isAbilityCode, type AbilityCode } from "./research-capabilities";
import {
  decisionCandidate,
  domainApplicationClient,
  nativeFeedback,
  nextUtcDayTarget,
  type AssistantFeedbackInput,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./shared-assistant";

async function buildForecast(
  input: AssistantHandlerContext,
  abilityCode: AbilityCode,
  snapshot: { state: unknown }
) {
  const parsed = abilityContextCalibration.safeParse(snapshot.state);
  if (!parsed.success || parsed.data.abilityCode !== abilityCode) return null;
  const identity = {
    ownerId: input.ownerId,
    abilityCode,
    taskId: parsed.data.taskId,
    taskVersion: parsed.data.taskVersion,
    asOfMs: input.asOfMs
  };
  const study = await readAbilityContextStudy(input.db, identity);
  if (study.ratings.length === 0) return null;
  const contextRow = await input.db.workEvidence.findFirst({
    where: {
      userId: input.ownerId,
      abilityCode,
      taskId: identity.taskId,
      rubric: identity.taskVersion,
      behaviorLevel: null,
      createdAt: { lte: new Date(input.asOfMs) },
      reviewStatus: { in: ["system_verified", "user_confirmed"] },
      assistanceLevel: "independent",
      independentContribution: true
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true }
  });
  if (!contextRow) return null;
  const targetContext = await readAbilityContextTarget(input.db, {
    ...identity,
    contextEvidenceId: contextRow.id
  });
  return { identity, study, targetContext };
}

async function readCandidate(input: AssistantHandlerContext & { targetRef: string }) {
  if (!isAbilityCode(input.targetRef) || !input.abilityCodes.includes(input.targetRef)) return null;
  const snapshots = await input.db.quantStateSnapshot.findMany({
    where: {
      userId: input.ownerId,
      subjectType: "ability",
      subjectId: input.targetRef,
      calculatedAt: { lte: new Date(input.asOfMs) },
      OR: [{ staleAt: null }, { staleAt: { gt: new Date(input.asOfMs) } }],
      modelVersion: {
        code: "ability-context-v1",
        version: "0.1.0",
        kind: "ability",
        status: "RESEARCH",
        createdAt: { lte: new Date(input.asOfMs) }
      }
    },
    orderBy: [{ calculatedAt: "desc" }, { id: "desc" }],
    take: 4,
    select: { id: true, state: true }
  });
  for (const snapshot of snapshots) {
    const forecast = await buildForecast(input, input.targetRef, snapshot);
    if (!forecast) continue;
    const target = nextUtcDayTarget(input.asOfMs);
    const evidenceRevision = sha256Text(canonicalJsonText({
      snapshotId: snapshot.id,
      calibrationDigest: forecast.study.calibrationDigest,
      evidenceDigest: forecast.study.evidenceDigest,
      contextEvidenceId: forecast.targetContext.id,
      contextRevision: forecast.targetContext.revision,
      contextDigest: forecast.targetContext.contextDigest,
      target
    }));
    return decisionCandidate(input.capability, {
      targetRef: input.targetRef,
      evidenceRevision,
      evidenceCount: forecast.study.ratings.length,
      feedback: await projectFeedback({ ...input })
    }, input.goalRevisions);
  }
  return null;
}

async function projectFeedback(input: AssistantFeedbackInput) {
  if (!isAbilityCode(input.targetRef)) return null;
  const projection = await readAbilityContextProjection(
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
    scale: "ordinal_0_4",
    transfer: "not_applicable"
  });
}

function unavailable(error: unknown): boolean {
  return error instanceof AbilityContextUnavailable ||
    (error instanceof Error && error.message === "ABILITY_CONTEXT_INPUT_INVALID");
}

export const abilityContextAssistantHandler: AssistantResearchHandler = {
  jobType: "ability_context",
  prepareCandidate: async (input) => {
    const candidates = [];
    let sawCalibration = false;
    for (const targetRef of input.abilityCodes.slice(0, 4)) {
      if (candidates.length >= input.candidateLimit) break;
      try {
        const candidate = await readCandidate({ ...input, targetRef });
        if (candidate) {
          sawCalibration = true;
          candidates.push(candidate);
        }
      } catch (error) {
        if (!unavailable(error)) throw error;
        if (error instanceof AbilityContextUnavailable &&
            ["ABILITY_CONTEXT_CALIBRATION_UNAVAILABLE", "ABILITY_CONTEXT_TASK_VERSION_MISMATCH"].includes(error.code)) {
          continue;
        }
        sawCalibration = true;
      }
    }
    return {
      candidates,
      unavailableReason: sawCalibration ? "insufficient_evidence" : "calibration_unavailable"
    };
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
    const abilityCode = input.candidate.targetRef;
    if (!isAbilityCode(abilityCode) || !input.abilityCodes.includes(abilityCode)) return null;
    try {
      const snapshots = await input.db.quantStateSnapshot.findMany({
        where: {
          userId: input.ownerId,
          subjectType: "ability",
          subjectId: abilityCode,
          calculatedAt: { lte: new Date(input.asOfMs) },
          OR: [{ staleAt: null }, { staleAt: { gt: new Date(input.asOfMs) } }]
        },
        orderBy: [{ calculatedAt: "desc" }, { id: "desc" }],
        take: 4,
        select: { state: true }
      });
      for (const snapshot of snapshots) {
        const forecast = await buildForecast(input, abilityCode, snapshot);
        if (!forecast) continue;
        return await requestAbilityContextStudy(
          domainApplicationClient(input.db),
          input.ownerId,
          abilityCode,
          {
            stage: "forecast",
            consentToResearch: true,
            taskId: forecast.identity.taskId,
            taskVersion: forecast.identity.taskVersion,
            contextEvidenceId: forecast.targetContext.id,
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
