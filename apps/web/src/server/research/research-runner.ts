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
import { HIERARCHICAL_HABIT_MODEL, researchDefinitionForJob } from "./research-job-definitions";
import { runDualHabitResearch } from "./dual-habit-research-service";
import { runPredictionFusionResearch } from "./prediction-fusion-service";
import { runEvidenceUtilityResearch } from "./evidence-utility-service";
import { runHabitAbilityResearch } from "./habit-ability-research-service";
import { parseHierarchicalHabitJob } from "./hierarchical-habit-input";
import { runHierarchicalHabit } from "./hierarchical-habit-service";

/**
 * One adapter/control pair, shared by registered job/mode routes. This
 * layer constructs typed inputs only; every numerical decision remains in Rust.
 */
export function createResearchRunner(runtime: AbilityResearchRuntime): ResearchRunner {
  return async (db: PrismaClient, input, fence) => {
    const definition = researchDefinitionForJob(input);
    if (!definition) throw new Error("RESEARCH_JOB_MISMATCH");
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
        }, decision ? { native: runtime.native, control: runtime.control } : runtime, fence);
      case "dual_habit_research":
        parseVersionedResearchInputPayload(input.inputPayload);
        return runDualHabitResearch(db, {
          userId: input.userId,
          habitId: input.subjectId,
          jobId: input.jobId,
          asOfMs: input.asOfMs,
          ...guardedEvidence
        }, runtime);
      case "prediction_fusion":
        parseVersionedResearchInputPayload(input.inputPayload);
        return runPredictionFusionResearch(db, {
          userId: input.userId,
          habitId: input.subjectId,
          jobId: input.jobId,
          asOfMs: input.asOfMs
        }, runtime);
      case "evidence_utility": {
        const { schemaVersion: _schemaVersion, ...dto } =
          parseEvidenceUtilityInputPayload(input.inputPayload);
        return runEvidenceUtilityResearch({
          ...dto,
          jobId: input.jobId,
          asOfMs: input.asOfMs
        }, runtime);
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
        }, runtime);
      }
      case HIERARCHICAL_HABIT_MODEL.jobType:
        return runHierarchicalHabit(db, {
          ownerId: input.userId, targetId: input.subjectId, jobId: input.jobId, asOfMs: input.asOfMs,
          job: parseHierarchicalHabitJob(input.inputPayload)
        }, runtime);
      default: {
        definition.jobType satisfies never;
        throw new Error("RESEARCH_JOB_MISMATCH");
      }
    }
  };
}
