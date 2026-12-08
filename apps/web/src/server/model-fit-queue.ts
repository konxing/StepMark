import type { PrismaClient } from "@/generated/prisma/client";
import { createHabitFitJobHandler, HABIT_FIT_JOB_TYPES, type FitRunner } from "./habit-model-fit-handler";
import type { HabitFitRuntime } from "./habit-model-fit-service";
import type { JobHandler, ProcessJobsSummary, ResearchRunner, SchedulerOptions } from "./model-fit/contracts";
import { runModelFitBatch } from "./model-fit/scheduler";
import { registerResearchJobHandlers } from "./research/research-runner";
import { createHabitAnnotationHandler, HABIT_NOTE_JOB } from "./habit-reflection-jobs";
import { ABILITY_GROWTH_JOB, abilityGrowthJobHandler } from "./ability-growth-state";
import { NATURAL_ABILITY_ASSESSMENT_JOB } from "./ability-assessment-enqueue";
import { createNaturalAbilityAssessmentHandler } from "./ability-assessment-jobs";
import { conversationAnalysisHandler } from "./assistant-conversation-jobs";
import { CONVERSATION_ANALYSIS_JOB } from "./assistant-conversation";

// Compatibility entry point for existing workers and integrations.
export { enqueueHabitDriftChecks, type DriftEvaluation } from "./habit-model-fit-drift";
export type { FitRunner } from "./habit-model-fit-handler";
export type {
  AbilityResearchJobInput, FitRequestSource, ProcessJobsSummary, ResearchJobInput, ResearchJobReceipt, ResearchRunner
} from "./model-fit/contracts";
export {
  HABIT_MODEL_CODE, habitFitDedupeKey, ModelFitQueueFullError, enqueueHabitFitCheck, enqueueDualHabitResearch,
  enqueueHierarchicalHabitResearch, enqueueAbilityContextResearch, enqueueLearningDualResearch,
  enqueuePredictionFusionResearch, enqueueHabitAbilityResearch, enqueueHabitEvidenceResearch,
  enqueueEvidenceUtilityResearch, enqueueAbilityResearchJob, enqueueAbilityResearchCheck, enqueueAbilityEvidenceResearch
} from "./model-fit/enqueue";
export { cancelModelFitJobs } from "./model-fit/job-store";

type ProcessJobsOptions = SchedulerOptions & {
  runFit?: FitRunner;
  runResearch?: ResearchRunner;
  habitFitRuntime?: HabitFitRuntime;
  habitAnnotation?: Parameters<typeof createHabitAnnotationHandler>[0];
  naturalAbilityAssessment?: Parameters<typeof createNaturalAbilityAssessmentHandler>[0];
};

export async function processModelFitJobs(db: PrismaClient, options: ProcessJobsOptions = {}): Promise<ProcessJobsSummary> {
  const personal = createHabitFitJobHandler(options.runFit, options.habitFitRuntime);
  const handlers = new Map<string, JobHandler>([
    ...HABIT_FIT_JOB_TYPES.map((jobType) => [jobType, personal] as const),
    [HABIT_NOTE_JOB, createHabitAnnotationHandler(options.habitAnnotation)],
    [ABILITY_GROWTH_JOB, abilityGrowthJobHandler],
    [NATURAL_ABILITY_ASSESSMENT_JOB, createNaturalAbilityAssessmentHandler(options.naturalAbilityAssessment)],
    [CONVERSATION_ANALYSIS_JOB, conversationAnalysisHandler],
    ...registerResearchJobHandlers(options.runResearch)
  ]);
  return runModelFitBatch(db, handlers, options);
}
