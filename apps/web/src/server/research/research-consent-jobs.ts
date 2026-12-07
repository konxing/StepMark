import type { Prisma } from "@/generated/prisma/client";
import { ABILITY_CONTEXT_MODEL, HIERARCHICAL_HABIT_MODEL, INTERVENTION_RULE_MODEL, LEARNING_DUAL_MODEL,
  RESEARCH_JOB_DEFINITIONS } from "./research-job-definitions";

export async function cancelResearchConsentJobs(db: Pick<Prisma.TransactionClient, "modelFitJob">, userId: string) {
  return db.modelFitJob.updateMany({
    where: { userId, cancelRequestedAt: null, status: { in: ["PENDING", "CLAIMED"] }, OR: [
      { jobType: { in: ["fit", "habit_fit"] }, consentScope: "persistent" },
      { jobType: { in: RESEARCH_JOB_DEFINITIONS.filter(({ assistant }) => assistant).map(({ jobType }) => jobType) },
        requestSource: "assistant_decision", inputPayload: { path: ["assistantDecision", "authorizedAtMs"], gte: 0 } },
      { jobType: HIERARCHICAL_HABIT_MODEL.jobType, requestSource: "hierarchical_request" },
      { jobType: ABILITY_CONTEXT_MODEL.jobType, requestSource: "ability_context_request" },
      { jobType: LEARNING_DUAL_MODEL.jobType, requestSource: "learning_dual_request" },
      { jobType: INTERVENTION_RULE_MODEL.jobType, requestSource: INTERVENTION_RULE_MODEL.requestSource }
    ] },
    data: { cancelRequestedAt: new Date() }
  });
}
