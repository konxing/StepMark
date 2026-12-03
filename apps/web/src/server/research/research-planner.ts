import {
  requiredCapabilityForJob,
  validateResearchPlan,
  type ResearchPlan,
  type ResearchPlanInput
} from "./research-capabilities";

/**
 * Explicit no-provider fallback. It chooses only from the registry/describe
 * intersection and never represents this deterministic decision as an AI call.
 */
export function deterministicResearchPlan(input: ResearchPlanInput): ResearchPlan {
  const required = requiredCapabilityForJob(input);
  const selected = input.capabilities.find(
    (capability) =>
      capability.localModelCode === input.modelCode &&
      capability.modelCode === required.modelCode &&
      capability.modelVersion === required.modelVersion &&
      capability.mode === required.mode &&
      capability.stages.includes("select") &&
      capability.adoptionAllowed === false
  );
  if (!selected) throw new Error("RESEARCH_CAPABILITY_UNAVAILABLE");
  const plan: ResearchPlan = {
    modelCode: selected.modelCode,
    mode: selected.mode,
    stage: "select",
    rationale: "Deterministic planner: select the declared B06 mode; no AI provider was invoked."
  };
  validateResearchPlan(plan, input);
  return plan;
}

export type ResearchPlanner = (input: ResearchPlanInput, signal?: AbortSignal) => Promise<ResearchPlan>;
export type ResolvedResearchPlan = Readonly<{
  source: "ai" | "deterministic_no_provider" | "deterministic_after_ai_failure";
  plan: ResearchPlan;
}>;

export async function resolveResearchPlan(
  input: ResearchPlanInput,
  planner?: ResearchPlanner,
  signal?: AbortSignal
): Promise<ResolvedResearchPlan> {
  if (!planner) return { source: "deterministic_no_provider", plan: deterministicResearchPlan(input) };
  try {
    const proposed = await planner(input, signal);
    const plan: ResearchPlan = {
      modelCode: proposed.modelCode,
      mode: proposed.mode,
      stage: proposed.stage,
      rationale: proposed.rationale
    };
    validateResearchPlan(plan, input);
    return { source: "ai", plan };
  } catch {
    const plan: ResearchPlan = {
      ...deterministicResearchPlan(input),
      rationale: "Deterministic fallback after AI planner failure; AI proposal was not executed."
    };
    validateResearchPlan(plan, input);
    return { source: "deterministic_after_ai_failure", plan };
  }
}
