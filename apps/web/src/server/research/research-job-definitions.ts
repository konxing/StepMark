import type { ResearchStage } from "@stepmark/core/ai-native";

export const RESEARCH_ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;

export const HIERARCHICAL_HABIT_MODEL = {
  jobType: "hierarchical_habit",
  code: "habit-hier-map-v1",
  version: "0.1.0",
  mode: "hierarchical",
  stages: ["select", "predict", "score"]
} as const;

export type ResearchJobType =
  | "ability_research"
  | "ability_measurement"
  | "dual_habit_research"
  | "prediction_fusion"
  | "evidence_utility"
  | "habit_ability_research"
  | typeof HIERARCHICAL_HABIT_MODEL.jobType;

export type ResearchPersistenceKind =
  | "run_result"
  | "native_research_batch"
  | "habit_ability_envelope";

export type ResearchJobDefinition = Readonly<{
  jobType: ResearchJobType;
  subjectType: "habit" | "ability" | "assistant";
  /** Value stored on ModelFitJob; B06 retains its pre-existing local alias. */
  jobModelCode: string;
  /** Actual Rust model code advertised by describe/run. */
  code: string;
  version: string;
  role: "research";
  status: "RESEARCH";
  engine: "rust";
  mode: string;
  stages: readonly ResearchStage[];
  adoptionAllowed: false;
  persistence: ResearchPersistenceKind;
  assistant?: Readonly<{
    purpose: string;
    requirements: string;
    calibration: string;
  }>;
}>;

/** One entry per executable job/mode; pending models are deliberately absent. */
export const RESEARCH_JOB_DEFINITIONS: readonly ResearchJobDefinition[] = [
  {
    jobType: "ability_research",
    subjectType: "ability",
    jobModelCode: "ability-dynamic-irt-v1",
    code: "ability-irt-research-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "volatility",
    stages: ["select", "predict", "score"],
    adoptionAllowed: false,
    persistence: "run_result"
  },
  {
    jobType: "ability_measurement",
    subjectType: "ability",
    jobModelCode: "ability-dynamic-irt-v1",
    code: "ability-irt-research-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "measurement",
    stages: ["select"],
    adoptionAllowed: false,
    persistence: "run_result",
    assistant: {
      purpose: "复核四项能力的可比独立任务表现及证据缺口",
      requirements: "同一能力至少三项可比、独立、已核验的实际任务",
      calibration: "行为证据量规，不估计校准后的潜在能力"
    }
  },
  {
    jobType: "dual_habit_research",
    subjectType: "habit",
    jobModelCode: "habit-dual-v1",
    code: "habit-dual-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "dual",
    stages: ["select", "predict", "score"],
    adoptionAllowed: false,
    persistence: "native_research_batch",
    assistant: {
      purpose: "分别研究指定习惯的启动与执行",
      requirements: "至少一个维度有十六个有效自评日",
      calibration: "仅输出研究结果和证据限制"
    }
  },
  {
    jobType: "prediction_fusion",
    subjectType: "habit",
    jobModelCode: "stacking-time-v1",
    code: "stacking-time-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "fusion",
    stages: ["select", "predict", "score"],
    adoptionAllowed: false,
    persistence: "native_research_batch"
  },
  {
    jobType: "evidence_utility",
    subjectType: "assistant",
    jobModelCode: "evidence-utility-v1",
    code: "evidence-utility-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "utility",
    stages: ["decide", "score"],
    adoptionAllowed: false,
    persistence: "native_research_batch"
  },
  {
    jobType: "habit_ability_research",
    subjectType: "habit",
    jobModelCode: "habit-ability-lag-v1",
    code: "habit-ability-lag-v1",
    version: "0.1.0",
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    mode: "lagged",
    stages: ["select", "score"],
    adoptionAllowed: false,
    persistence: "habit_ability_envelope"
  },
  {
    ...HIERARCHICAL_HABIT_MODEL,
    subjectType: "habit",
    jobModelCode: HIERARCHICAL_HABIT_MODEL.code,
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    adoptionAllowed: false,
    persistence: "native_research_batch"
  }
] as const;

export type ResearchMode = Readonly<{ mode: string; stages: readonly ResearchStage[] }>;
export type DeliveredResearchModel = Readonly<{
  code: string;
  version: string;
  kind: "habit" | "ability" | "assistant";
  role: "research";
  status: "RESEARCH";
  engine: "rust";
  adoptionAllowed: false;
  researchModes: readonly ResearchMode[];
}>;

export const DELIVERED_RESEARCH_MODELS: readonly DeliveredResearchModel[] =
  [...new Set(RESEARCH_JOB_DEFINITIONS.map((job) => job.code))].map((code) => {
  const jobs = RESEARCH_JOB_DEFINITIONS.filter((job) => job.code === code);
  const first = jobs[0]!;
  return {
    code,
    version: first.version,
    kind: first.subjectType,
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    adoptionAllowed: false,
    researchModes: jobs.map((job) => ({ mode: job.mode, stages: job.stages }))
  };
});

export const PENDING_RESEARCH_MODELS = [
  "ability-context-v1",
  "learning-dual-v1",
  "intervention-rule-v1"
].map((code) => ({
  code,
  version: "0.1.0",
  kind: code === "ability-context-v1" ? "ability" as const : "habit" as const,
  role: "research" as const,
  status: "NOT_IMPLEMENTED" as const,
  unsupportedStatus: "UNSUPPORTED" as const,
  engine: "rust" as const,
  executable: false as const,
  prediction: "none" as const,
  adoptionAllowed: false as const,
  researchModes: [] as readonly ResearchMode[]
}));

export function isResearchAbilityCode(value: string): boolean {
  return (RESEARCH_ABILITY_CODES as readonly string[]).includes(value);
}

/** Exact stored-job identity matching; aliases and unknown/pending jobs never guess. */
export function researchDefinitionForJob(input: {
  jobType: string;
  modelCode: string;
  subjectType: string;
  subjectId?: string;
}): ResearchJobDefinition | null {
  const definition = RESEARCH_JOB_DEFINITIONS.find((candidate) =>
    candidate.jobType === input.jobType &&
    candidate.jobModelCode === input.modelCode &&
    candidate.subjectType === input.subjectType
  );
  if (!definition || input.subjectId === undefined) return definition ?? null;
  if (definition.jobType === "ability_measurement") {
    return input.subjectId === "all" ? definition : null;
  }
  if (definition.jobType === "ability_research") {
    return isResearchAbilityCode(input.subjectId) ? definition : null;
  }
  if (definition.jobType === "evidence_utility") {
    return input.subjectId === "follow-up" ? definition : null;
  }
  return input.subjectId.length > 0 ? definition : null;
}
