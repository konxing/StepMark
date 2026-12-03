import type { DescribeResult, ResearchStage } from "@stepmark/core/ai-native";
import { modelEngineByCode } from "../model-engines";
import { QUANT_MODELS } from "../quant-models";
import { RESEARCH_JOB_DEFINITIONS, type ResearchJobDefinition } from "./research-job-definitions";

export const ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;
export type AbilityCode = (typeof ABILITY_CODES)[number];
export type AbilityResearchMode = "volatility" | "measurement";
export type AbilityResearchJobType = "ability_research" | "ability_measurement";

export type ResearchCapability = Readonly<{
  localModelCode: "ability-dynamic-irt-v1";
  modelCode: string;
  modelVersion: string;
  role: "research";
  status: "RESEARCH";
  mode: AbilityResearchMode;
  stages: readonly ResearchStage[];
  engine: "rust";
  protocolVersion: 1;
  schemaVersion: 2;
  adoptionAllowed: false;
}>;

export type ResearchPlan = Readonly<{
  modelCode: string;
  mode: AbilityResearchMode;
  stage: "select";
  rationale: string;
}>;

export type ResearchPlanInput = Readonly<{
  jobType: AbilityResearchJobType;
  modelCode: string;
  abilityCode: string;
  capabilities: readonly ResearchCapability[];
}>;

const localModelCode = "ability-dynamic-irt-v1" as const;
const definition = QUANT_MODELS.find((model) => model.code === localModelCode);
const engine = modelEngineByCode(localModelCode);
if (!definition || !engine || engine.role !== "research" || !engine.executable) {
  throw new Error("ABILITY_RESEARCH_REGISTRY_MISSING");
}
const config = definition.config as unknown as Readonly<{
  researchModelCode?: unknown;
  researchModelVersion?: unknown;
}>;
if (
  typeof config.researchModelCode !== "string" ||
  typeof config.researchModelVersion !== "string"
) {
  throw new Error("ABILITY_RESEARCH_REGISTRY_INVALID");
}

const base = {
  localModelCode,
  modelCode: config.researchModelCode,
  modelVersion: config.researchModelVersion,
  role: "research",
  status: "RESEARCH",
  engine: "rust",
  protocolVersion: 1,
  schemaVersion: 2,
  adoptionAllowed: false
} as const;

/** Application registry: the local model alias and the two implemented Rust modes. */
export const ABILITY_RESEARCH_CAPABILITIES: readonly ResearchCapability[] = [
  { ...base, mode: "volatility", stages: ["select", "predict", "score"] },
  { ...base, mode: "measurement", stages: ["select"] }
];

/**
 * Only the intersection of the application registry and the actual binary's
 * describe response is executable. Reserved/pending models never enter it.
 */
export function executableResearchCapabilities(
  described: DescribeResult
): ResearchCapability[] {
  return ABILITY_RESEARCH_CAPABILITIES.filter((registered) => supportsResearchCapability(described, registered));
}

export function supportsResearchCapability(
  described: DescribeResult,
  registered: { modelCode: string; modelVersion: string; mode: string; stages: readonly ResearchStage[] }
): boolean {
  if (
    described.engineLanguage !== "rust" ||
    described.protocolVersion !== 1 ||
    described.schemaVersion !== 2 ||
    described.adoptionAllowed !== false
  ) {
    return false;
  }
  const model = described.models.find((candidate) =>
    candidate.modelCode === registered.modelCode &&
    candidate.modelVersion === registered.modelVersion &&
    candidate.researchStatus === "RESEARCH"
  );
  const mode = model?.modes.find((candidate) => candidate.mode === registered.mode);
  return !!mode && registered.stages.every((stage) => mode.stages.includes(stage));
}

type AssistantJob = ResearchJobDefinition & Required<Pick<ResearchJobDefinition, "assistant">>;

export type AssistantResearchCapability = Readonly<{
  ref: string;
  jobType: ResearchJobDefinition["jobType"];
  subjectType: ResearchJobDefinition["subjectType"];
  modelCode: string;
  modelVersion: string;
  mode: string;
  stage: "select" | "decide";
  purpose: string;
  requirements: string;
  calibration: string;
  adoptionAllowed: false;
}>;

/** The Worker job registry owns the opt-in policy for each integrated model. */
export function assistantResearchCatalog(described: DescribeResult | null) {
  return RESEARCH_JOB_DEFINITIONS
    .filter((job): job is AssistantJob => job.assistant !== undefined)
    .map((job) => {
      const engine = modelEngineByCode(job.code);
      const capability: AssistantResearchCapability = {
        ref: `stepmark.research.${job.code}.${job.mode}`,
        jobType: job.jobType,
        subjectType: job.subjectType,
        modelCode: job.code,
        modelVersion: job.version,
        mode: job.mode,
        ...job.assistant,
        stage: job.assistant.stage,
        adoptionAllowed: false
      };
      const available = !!engine?.executable && engine.status === "RESEARCH" &&
        engine.role === "research" && described !== null &&
        supportsResearchCapability(described, { ...capability, stages: job.stages });
      return { capability, available };
    });
}

export function isAbilityCode(value: string): value is AbilityCode {
  return (ABILITY_CODES as readonly string[]).includes(value);
}

export function requiredCapabilityForJob(input: {
  jobType: string;
  modelCode: string;
  abilityCode: string;
}): ResearchCapability {
  const mode: AbilityResearchMode =
    input.jobType === "ability_measurement" ? "measurement" : "volatility";
  if (
    input.modelCode !== localModelCode ||
    (input.jobType !== "ability_research" && input.jobType !== "ability_measurement") ||
    (mode === "measurement" ? input.abilityCode !== "all" : !isAbilityCode(input.abilityCode))
  ) {
    throw new Error("RESEARCH_JOB_MISMATCH");
  }
  const capability = ABILITY_RESEARCH_CAPABILITIES.find((candidate) => candidate.mode === mode);
  if (!capability || !capability.stages.includes("select")) {
    throw new Error("RESEARCH_CAPABILITY_UNAVAILABLE");
  }
  return capability;
}

/** Revalidate even a planner-produced selection against job identity and describe. */
export function validateResearchPlan(
  plan: ResearchPlan,
  input: ResearchPlanInput
): ResearchCapability {
  const required = requiredCapabilityForJob(input);
  const selected = input.capabilities.find(
    (capability) =>
      capability.localModelCode === input.modelCode &&
      capability.modelCode === plan.modelCode &&
      capability.modelVersion === required.modelVersion &&
      capability.mode === plan.mode &&
      capability.stages.includes(plan.stage) &&
      capability.adoptionAllowed === false
  );
  if (
    !selected ||
    selected.modelCode !== required.modelCode ||
    selected.mode !== required.mode ||
    plan.stage !== "select" ||
    plan.rationale.length === 0 ||
    plan.rationale.length > 500
  ) {
    throw new Error("RESEARCH_PLAN_MISMATCH");
  }
  return selected;
}
