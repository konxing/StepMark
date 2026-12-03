import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { FitRequestSource, JobHandler, PreparedJob, QueueAttempt, ResearchRunner } from "../model-fit/contracts";
import {
  runAbilityVolatilityResearch,
  type AbilityResearchRuntime
} from "../ability-research-service";
import {
  parseEvidenceUtilityInputPayload,
  parseHabitAbilityInputPayload,
  parseVersionedResearchInputPayload
} from "./research-job-input";
import {
  ABILITY_CONTEXT_MODEL,
  LEARNING_DUAL_MODEL,
  HIERARCHICAL_HABIT_MODEL,
  INTERVENTION_RULE_MODEL,
  RESEARCH_JOB_DEFINITIONS,
  researchDefinitionForJob,
  type ResearchJobDefinition,
  type ResearchJobType
} from "./research-job-definitions";
import { runDualHabitResearch } from "./dual-habit-research-service";
import { runPredictionFusionResearch } from "./prediction-fusion-service";
import { runEvidenceUtilityResearch } from "./evidence-utility-service";
import { runHabitAbilityResearch } from "./habit-ability-research-service";
import { parseHierarchicalHabitJob } from "./hierarchical-habit-input";
import { runHierarchicalHabit } from "./hierarchical-habit-service";
import { parseAbilityContextJob } from "./ability-context-input";
import { runAbilityContext } from "./ability-context-service";
import { parseLearningDualJob } from "./learning-dual-input";
import { runLearningDual } from "./learning-dual-service";
import { isAbilityCode } from "./research-capabilities";
import { parseInterventionRuleJob } from "./intervention-rule-input";
import { commitInterventionRuleJob, runInterventionRuleJob } from "./intervention-rule-worker";
import { assistantResearchOwnerWhere, isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { AbilityContextUnavailable } from "./ability-context-repository";
import { HierarchicalHabitUnavailable } from "./hierarchical-habit-repository";
import { InterventionRuleUnavailable } from "./intervention-rule-repository";
import { LearningDualUnavailable } from "./learning-dual-repository";
import type { NativeResearchBatchOutcome } from "./native-research-outcome";
import { prepareResearchJobPersistence } from "./research-job-persistence";

/**
 * One adapter/control pair, shared by registered job/mode routes. This
 * layer constructs typed inputs only; every numerical decision remains in Rust.
 */
export function createResearchRunner(runtime: AbilityResearchRuntime): ResearchRunner {
  return async (db: PrismaClient, input, fence) => {
    const definition = researchDefinitionForJob(input);
    if (!definition) throw new Error("RESEARCH_JOB_MISMATCH");
    const attemptSignal = fence.signal
      ? (runtime.control.signal && runtime.control.signal !== fence.signal
        ? AbortSignal.any([runtime.control.signal, fence.signal])
        : fence.signal)
      : undefined;
    const attemptRuntime: AbilityResearchRuntime = attemptSignal
      ? { ...runtime, control: { ...runtime.control, signal: attemptSignal } }
      : runtime;
    const decision = input.requestSource === "assistant_decision"
      ? parseVersionedResearchInputPayload(input.inputPayload).assistantDecision
      : undefined;
    const guardedEvidence = decision ? { expectedDecisionEvidenceRevision: decision.evidenceRevision } : {};
    switch (definition.jobType) {
      case "ability_research":
      case "ability_measurement":
        return runAbilityVolatilityResearch(db, {
          userId: input.userId,
          abilityCode: input.subjectId,
          jobType: definition.jobType,
          modelCode: definition.jobModelCode,
          jobId: input.jobId,
          asOfMs: input.asOfMs,
          ...guardedEvidence
        }, decision ? { native: attemptRuntime.native, control: attemptRuntime.control } : attemptRuntime, fence);
      case "dual_habit_research":
        parseVersionedResearchInputPayload(input.inputPayload);
        return runDualHabitResearch(db, {
          userId: input.userId,
          habitId: input.subjectId,
          jobId: input.jobId,
          asOfMs: input.asOfMs,
          ...guardedEvidence
        }, attemptRuntime);
      case "prediction_fusion":
        parseVersionedResearchInputPayload(input.inputPayload);
        return runPredictionFusionResearch(db, {
          userId: input.userId,
          habitId: input.subjectId,
          jobId: input.jobId,
          asOfMs: input.asOfMs
        }, attemptRuntime);
      case "evidence_utility": {
        const { schemaVersion: _schemaVersion, ...dto } =
          parseEvidenceUtilityInputPayload(input.inputPayload);
        return runEvidenceUtilityResearch({
          ...dto,
          jobId: input.jobId,
          asOfMs: input.asOfMs
        }, attemptRuntime);
      }
      case "habit_ability_research": {
        const payload = parseHabitAbilityInputPayload(input.inputPayload);
        return runHabitAbilityResearch(db, {
          userId: input.userId,
          habitId: input.subjectId,
          abilityCode: payload.abilityCode,
          habitIndicator: payload.habitIndicator,
          jobId: input.jobId,
          asOfMs: input.asOfMs
        }, attemptRuntime);
      }
      case HIERARCHICAL_HABIT_MODEL.jobType:
        return runHierarchicalHabit(db, {
          ownerId: input.userId, targetId: input.subjectId, jobId: input.jobId, asOfMs: input.asOfMs,
          job: parseHierarchicalHabitJob(input.inputPayload)
        }, attemptRuntime);
      case ABILITY_CONTEXT_MODEL.jobType:
        if (!isAbilityCode(input.subjectId)) throw new Error("RESEARCH_JOB_MISMATCH");
        return runAbilityContext(db, {
          ownerId: input.userId, abilityCode: input.subjectId, jobId: input.jobId, asOfMs: input.asOfMs,
          job: parseAbilityContextJob(input.inputPayload)
        }, attemptRuntime);
      case LEARNING_DUAL_MODEL.jobType:
        return runLearningDual(db, {
          ownerId: input.userId, seriesKey: input.subjectId, jobId: input.jobId, asOfMs: input.asOfMs,
          job: parseLearningDualJob(input.inputPayload)
        }, attemptRuntime);
      case INTERVENTION_RULE_MODEL.jobType:
        return runInterventionRuleJob(db, {
          ownerId: input.userId, habitId: input.subjectId, asOfMs: input.asOfMs,
          fence: { ...fence, requestedRevision: input.requestedRevision }
        }, attemptRuntime);
      default: {
        definition.jobType satisfies never;
        throw new Error("RESEARCH_JOB_MISMATCH");
      }
    }
  };
}

type AuthorizedStudy = {
  authorizedAtMs: number;
  commit?: (result: unknown) => Promise<{ count: number }>;
};
type StudyPolicy = {
  source: FitRequestSource;
  invalidInputCode: string;
  prepare: (attempt: QueueAttempt) => AuthorizedStudy;
  unavailable: (error: unknown) => boolean;
};

const studyPolicies: Partial<Record<ResearchJobType, StudyPolicy>> = {
  [HIERARCHICAL_HABIT_MODEL.jobType]: {
    source: "hierarchical_request",
    invalidInputCode: "HIERARCHICAL_INPUT_INVALID",
    prepare: ({ job }) => parseHierarchicalHabitJob(job.inputPayload),
    unavailable: (error) => error instanceof HierarchicalHabitUnavailable
  },
  [ABILITY_CONTEXT_MODEL.jobType]: {
    source: "ability_context_request",
    invalidInputCode: "ABILITY_CONTEXT_INPUT_INVALID",
    prepare: ({ job }) => parseAbilityContextJob(job.inputPayload),
    unavailable: (error) => error instanceof AbilityContextUnavailable
  },
  [LEARNING_DUAL_MODEL.jobType]: {
    source: "learning_dual_request",
    invalidInputCode: "LEARNING_INPUT_INVALID",
    prepare: ({ job }) => parseLearningDualJob(job.inputPayload),
    unavailable: (error) => error instanceof LearningDualUnavailable
  },
  [INTERVENTION_RULE_MODEL.jobType]: {
    source: "intervention_request",
    invalidInputCode: "INTERVENTION_INPUT_INVALID",
    prepare: ({ db, job, fence }) => {
      const input = parseInterventionRuleJob(job.inputPayload);
      return {
        authorizedAtMs: input.authorizedAtMs,
        commit: (result) => commitInterventionRuleJob(db, {
          ownerId: job.userId, habitId: job.subjectId, job: input, signal: fence.signal, fence
        }, result as NativeResearchBatchOutcome)
      };
    },
    unavailable: (error) => error instanceof InterventionRuleUnavailable
  }
};

function researchJobHandler(definition: ResearchJobDefinition, runResearch: ResearchRunner | undefined): JobHandler {
  const policy = studyPolicies[definition.jobType];
  return {
    matches: (job) => researchDefinitionForJob(job) === definition,
    available: runResearch !== undefined,
    async prepare(attempt): Promise<PreparedJob> {
      if (!runResearch) throw new Error("RESEARCH_JOB_MISMATCH");
      const { db, job, fence } = attempt;
      const decision = job.requestSource === "assistant_decision"
        ? parseVersionedResearchInputPayload(job.inputPayload).assistantDecision
        : undefined;
      if (job.requestSource === "assistant_decision" && (!definition.assistant || !decision)) {
        throw new Error("RESEARCH_INPUT_INVALID");
      }
      const study = policy?.prepare(attempt);
      if (policy && job.requestSource !== policy.source) throw new Error(policy.invalidInputCode);
      const authorization = decision ?? (study ? { authorizedAtMs: study.authorizedAtMs, goalRevisions: [] } : undefined);
      const verifyAuthorization = authorization ? async () => {
        if (!await isAssistantResearchAuthorized(db, job.userId, authorization)) {
          throw new Error("ASSISTANT_RESEARCH_REVOKED");
        }
      } : undefined;
      await verifyAuthorization?.();
      const commit = study?.commit;
      return {
        run: (asOf) => runResearch(db, {
          userId: job.userId,
          subjectType: job.subjectType,
          subjectId: job.subjectId,
          abilityCode: job.subjectId,
          jobType: job.jobType,
          modelCode: job.modelCode,
          jobId: job.id,
          asOfMs: asOf.getTime(),
          requestedRevision: job.requestedRevision,
          inputPayload: job.inputPayload,
          requestSource: job.requestSource
        }, fence),
        completion: (result, now) => commit
          ? { data: { result: result as Prisma.InputJsonValue }, commit: () => commit(result) }
          : {
              data: prepareResearchJobPersistence(result, job, definition, fence, now),
              requireJobIdentity: true,
              ...(authorization ? { authorizedOwner: assistantResearchOwnerWhere(authorization) } : {})
            },
        ...(verifyAuthorization ? { verifyAfterConflict: verifyAuthorization } : {})
      };
    },
    terminalStatus: (error) => {
      const code = error instanceof Error ? error.message : undefined;
      if (code === "ASSISTANT_RESEARCH_REVOKED") return "CANCELLED";
      if (code === "ASSISTANT_RESEARCH_STALE" || policy?.unavailable(error)) return "SKIPPED";
      return undefined;
    }
  };
}

export function registerResearchJobHandlers(runResearch: ResearchRunner | undefined) {
  return RESEARCH_JOB_DEFINITIONS.map((definition) =>
    [definition.jobType, researchJobHandler(definition, runResearch)] as const
  );
}
