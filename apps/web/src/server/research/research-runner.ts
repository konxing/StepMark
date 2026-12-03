import type { PrismaClient } from "@/generated/prisma/client";
import type { ResearchRunner } from "../model-fit-queue";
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
  researchDefinitionForJob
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
import { runInterventionRuleJob } from "./intervention-rule-worker";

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
