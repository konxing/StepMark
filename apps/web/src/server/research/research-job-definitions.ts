import type { ResearchStage } from "@stepmark/core/ai-native";

export const RESEARCH_ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;

export const HIERARCHICAL_HABIT_MODEL = {
  jobType: "hierarchical_habit",
  code: "habit-hier-map-v1",
  version: "0.1.0",
  mode: "hierarchical",
  stages: ["select", "predict", "score"]
} as const;

export const ABILITY_CONTEXT_MODEL = {
  jobType: "ability_context",
  code: "ability-context-v1",
  version: "0.1.0",
  mode: "context",
  stages: ["select", "predict", "score"]
} as const;

export const INTERVENTION_RULE_MODEL = {
  jobType: "intervention_rule",
  code: "intervention-rule-v1",
  version: "0.1.0",
  mode: "intervention",
  stages: ["decide", "score"],
  subjectType: "habit",
  requestSource: "intervention_request",
  policyVersion: "intervention-policy-2026-12"
} as const;

export const LEARNING_DUAL_MODEL = {
  jobType: "learning_dual",
  code: "learning-dual-v1",
  version: "0.1.0",
  mode: "learning",
  stages: ["select", "predict", "score"]
} as const;

export type ResearchJobType =
  | "ability_research"
  | "ability_measurement"
  | "dual_habit_research"
  | "prediction_fusion"
  | "evidence_utility"
  | "habit_ability_research"
  | typeof HIERARCHICAL_HABIT_MODEL.jobType
  | typeof ABILITY_CONTEXT_MODEL.jobType
  | typeof LEARNING_DUAL_MODEL.jobType
  | typeof INTERVENTION_RULE_MODEL.jobType;

export type ResearchPersistenceKind =
  | "run_result"
  | "native_research_batch"
  | "habit_ability_envelope";

export type ResearchJobDefinition = Readonly<{
  jobType: ResearchJobType;
  subjectType: "habit" | "ability" | "assistant" | "learning";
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
    stage: "select" | "decide";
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
      stage: "select",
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
      stage: "select",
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
    persistence: "native_research_batch",
    assistant: {
      stage: "select",
      purpose: "复用已批准层级习惯构念、相邻转移与明确计划研究目标习惯",
      requirements: "同 owner 仍有有效的层级 forecast 构念与主题，且当前消息明确计划转移",
      calibration: "仅复用已批准有效校准；缺少构念、转移或计划时不可用"
    }
  },
  {
    ...ABILITY_CONTEXT_MODEL,
    subjectType: "ability",
    jobModelCode: ABILITY_CONTEXT_MODEL.code,
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    adoptionAllowed: false,
    persistence: "native_research_batch",
    assistant: {
      stage: "select",
      purpose: "区分已校准长期能力与自愿记录的短期情境表现",
      requirements: "相关认可目标、同 taskId/taskVersion 独立证据及自愿情境记录",
      calibration: "必须存在已批准且有效的生产校准；不得合成默认 theta"
    }
  },
  {
    ...LEARNING_DUAL_MODEL,
    subjectType: "learning",
    jobModelCode: LEARNING_DUAL_MODEL.code,
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    adoptionAllowed: false,
    persistence: "native_research_batch",
    assistant: {
      stage: "select",
      purpose: "根据相关认可主题中的真实练习剂量与独立复测研究保持",
      requirements: "learning-dual-event-v1 同 series/task/version、显式 dose、独立二元测试与授权",
      calibration: "不改写 chosenModel、识别状态或 transfer；无独立测试即无候选"
    }
  },
  {
    ...INTERVENTION_RULE_MODEL,
    subjectType: "habit",
    jobModelCode: INTERVENTION_RULE_MODEL.code,
    role: "research",
    status: "RESEARCH",
    engine: "rust",
    adoptionAllowed: false,
    persistence: "native_research_batch",
    assistant: {
      stage: "decide",
      purpose: "在认可目标、用户控制策略与真实 COM-B 证据内生成非因果干预建议",
      requirements: "有效 habit/goal 关联、最新 intervention-rule-control-v1 与独立研究授权",
      calibration: "只 recommend 或 no_action；不执行外部动作，证据不足或状态冲突时 no_action"
    }
  }
] as const;

export type ResearchMode = Readonly<{ mode: string; stages: readonly ResearchStage[] }>;
export type DeliveredResearchModel = Readonly<{
  code: string;
  version: string;
  kind: "habit" | "ability" | "assistant" | "learning";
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

export const PENDING_RESEARCH_MODELS = [] as const;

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
  if (definition.jobType === "ability_research" || definition.jobType === ABILITY_CONTEXT_MODEL.jobType) {
    return isResearchAbilityCode(input.subjectId) ? definition : null;
  }
  if (definition.jobType === "evidence_utility") {
    return input.subjectId === "follow-up" ? definition : null;
  }
  return input.subjectId.length > 0 ? definition : null;
}
