export const coreAbilityCodes = ["thinking", "expression", "observation", "prediction"] as const;
export type CoreAbilityCode = (typeof coreAbilityCodes)[number];
export const abilityBehaviorEvidenceVersion = "2";

const DAY_MS = 86_400_000;
const COMPARISON_WINDOW_MS = 90 * DAY_MS;
const MINIMUM_TASKS = 3;
const RECENT_DAYS = 3;

export type AbilityAnchor = {
  level: 0 | 1 | 2 | 3 | 4;
  behavior: string;
};

export type AbilityEvidenceReviewStatus =
  "provisional" | "user_confirmed" | "system_verified" | "rejected" | "ai_reviewed" | "human_reviewed";

export const abilityAnchors: Record<
  CoreAbilityCode,
  {
    title: string;
    subdimensions: readonly string[];
    anchors: readonly AbilityAnchor[];
  }
> = {
  thinking: {
    title: "思维",
    subdimensions: ["问题分解", "逻辑推理", "抽象概括", "假设验证", "知识迁移"],
    anchors: [
      { level: 0, behavior: "在适当且可比较的任务中，明确表现出缺乏必要验证。" },
      { level: 1, behavior: "在提示或辅助下完成验证。" },
      { level: 2, behavior: "独立提出假设并实施验证。" },
      { level: 3, behavior: "比较多个假设，并主动寻找反例。" },
      { level: 4, behavior: "在不同任务中独立迁移方法，并依据结果修正判断。" }
    ]
  },
  expression: {
    title: "语言表达",
    subdimensions: ["准确性", "结构性", "逻辑性", "简洁性", "受众适配"],
    anchors: [
      { level: 0, behavior: "在可比较表达任务中，关键信息持续缺失或明显妨碍理解。" },
      { level: 1, behavior: "在提示或辅助下完成基本准确、连贯的表达。" },
      { level: 2, behavior: "独立形成准确、有结构且逻辑连贯的表达。" },
      { level: 3, behavior: "能主动删减冗余，并针对受众调整内容和顺序。" },
      { level: 4, behavior: "在不同受众和场景中独立迁移表达策略，并依据反馈修订。" }
    ]
  },
  observation: {
    title: "观察",
    subdimensions: ["细节识别", "异常发现", "信息筛选", "事实与推测区分"],
    anchors: [
      { level: 0, behavior: "在可比较观察任务中，持续遗漏必要细节或混淆事实与推测。" },
      { level: 1, behavior: "在提示或辅助下识别主要细节。" },
      { level: 2, behavior: "独立识别关键细节，并明确区分观察与推断。" },
      { level: 3, behavior: "能发现异常、筛选相关信息，并说明判断依据。" },
      { level: 4, behavior: "在不同材料中独立迁移观察方法，并主动检验先前判断。" }
    ]
  },
  prediction: {
    title: "预测",
    subdimensions: ["因果判断", "概率估计", "预测准确性", "校准程度", "判断修正"],
    anchors: [
      { level: 0, behavior: "在可比较预测任务中，持续忽略不确定性或结果反馈。" },
      { level: 1, behavior: "在提示或辅助下给出预测并记录结果。" },
      { level: 2, behavior: "独立给出概率预测，并用真实结果核对。" },
      { level: 3, behavior: "能区分相关与因果，依据校准误差修正判断。" },
      { level: 4, behavior: "在不同场景中独立维护预测记录，并持续改进校准。" }
    ]
  }
};

export type AbilityEvidenceInput = {
  abilityCode: CoreAbilityCode;
  evidence: readonly {
    id: string;
    atMs: number | null;
    taskId: string | null;
    rubricVersion: string;
    subdimension: string;
    level: 0 | 1 | 2 | 3 | 4 | null;
    difficulty: "easy" | "moderate" | "hard" | "unknown";
    assistance: "independent" | "ai_assisted" | "tool_assisted" | "delegated" | "unknown";
    independentContribution: boolean;
    reviewStatus: AbilityEvidenceReviewStatus;
    confidence: number;
  }[];
  nowMs: number;
};

export type AbilityEvidenceState = {
  abilityCode: CoreAbilityCode;
  title: string;
  level: number | null;
  median: number | null;
  trend: "improving" | "stable" | "declining" | "unknown";
  status: "insufficient_evidence" | "limited_evidence" | "behavior_evidence" | "observed_decline";
  evidenceCount: number;
  provisionalCount: number;
  assistedCount: number;
  mixedVersionCount: number;
  dominantRubricVersion: string | null;
  comparison: { subdimension: string; difficulty: string; assistance: string } | null;
  independentTaskCount: number;
  stale: boolean;
  calibrated: false;
  theta: null;
  populationPercentile: null;
  note: string;
};

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function trend(recent: readonly number[]): AbilityEvidenceState["trend"] {
  if (recent.length < RECENT_DAYS) return "unknown";
  if (recent[0]! > recent[1]! && recent[1]! > recent[2]! && recent[0]! - recent[2]! >= 2) {
    return "declining";
  }
  if (recent[0]! < recent[1]! && recent[1]! < recent[2]! && recent[2]! - recent[0]! >= 1) {
    return "improving";
  }
  return recent.every((value) => value === recent[0]) ? "stable" : "unknown";
}

export function calculateAbilityEvidenceState(input: AbilityEvidenceInput): AbilityEvidenceState {
  if (!coreAbilityCodes.includes(input.abilityCode)) throw new RangeError("invalid ability code");
  if (!Number.isFinite(input.nowMs) || input.evidence.length > 1000)
    throw new RangeError("invalid ability evidence input");
  for (const row of input.evidence) {
    if (
      (row.atMs !== null &&
        (!Number.isFinite(row.atMs) || row.atMs < 0 || row.atMs > input.nowMs + DAY_MS)) ||
      (row.level !== null && (!Number.isInteger(row.level) || row.level < 0 || row.level > 4)) ||
      !Number.isFinite(row.confidence) ||
      row.confidence < 0 ||
      row.confidence > 1 ||
      !row.id ||
      !row.rubricVersion ||
      !row.subdimension ||
      (row.taskId !== null && !row.taskId)
    ) {
      throw new RangeError("invalid ability evidence row");
    }
  }

  const comparableEvidence = input.evidence.filter(
    (row) =>
      (row.reviewStatus === "system_verified" || row.reviewStatus === "user_confirmed") &&
      row.independentContribution &&
      (row.assistance === "independent" || row.assistance === "tool_assisted") &&
      row.level !== null &&
      row.taskId !== null &&
      (row.atMs === null || row.atMs <= input.nowMs) &&
      row.subdimension !== "unclassified" &&
      row.difficulty !== "unknown"
  );
  type Row = (typeof comparableEvidence)[number];
  const groups = new Map<string, Map<string, Row>>();
  for (const row of comparableEvidence) {
    const key = JSON.stringify([
      row.rubricVersion,
      row.subdimension,
      row.difficulty,
      row.assistance
    ]);
    const tasks = groups.get(key) ?? new Map<string, Row>();
    const previous = tasks.get(row.taskId!);
    // A second report cannot outweigh an independently verified result for the same task.
    if (
      !previous ||
      (row.reviewStatus !== previous.reviewStatus
        ? row.reviewStatus === "system_verified"
        : (row.atMs ?? -1) > (previous.atMs ?? -1) ||
          (row.atMs === previous.atMs && row.id < previous.id))
    )
      tasks.set(row.taskId!, row);
    groups.set(key, tasks);
  }
  const candidates = [...groups.entries()].map(([key, tasks]) => {
    const rows = [...tasks.values()];
    return { key, rows, latest: Math.max(...rows.map((row) => row.atMs ?? -1)) };
  });
  // Anchor selection to actual evidence so the passage of time alone cannot change the level.
  const from =
    candidates.reduce((latest, group) => Math.max(latest, group.latest), -1) - COMPARISON_WINDOW_MS;
  const selected = candidates
    .map((group) => ({
      ...group,
      dated: group.rows.filter(
        (row): row is Row & { atMs: number } => row.atMs !== null && row.atMs >= from
      )
    }))
    .sort(
      (a, b) =>
        Number(b.dated.length >= MINIMUM_TASKS) - Number(a.dated.length >= MINIMUM_TASKS) ||
        b.latest - a.latest ||
        b.dated.length - a.dated.length ||
        b.rows.length - a.rows.length ||
        a.key.localeCompare(b.key)
    )[0];
  const comparable = selected?.rows ?? [];
  const sample = comparable[0];
  const dominant = sample?.rubricVersion ?? null;
  const values = comparable.map((row) => row.level!);
  // Multiple tasks on one date provide one time point. Undated tasks have no current level.
  const daily = new Map<number, number[]>();
  for (const row of selected?.dated ?? []) {
    const day = Math.floor(row.atMs / DAY_MS);
    const levels = daily.get(day) ?? [];
    levels.push(row.level!);
    daily.set(day, levels);
  }
  const recent = [...daily.entries()]
    .sort(([a], [b]) => a - b)
    .slice(-RECENT_DAYS)
    .map(([, levels]) => median(levels)!);
  const currentTrend = trend(recent);
  const stale =
    selected !== undefined &&
    selected.latest >= 0 &&
    input.nowMs - selected.latest > COMPARISON_WINDOW_MS;
  const evidenceCount = comparable.length;
  const status: AbilityEvidenceState["status"] =
    evidenceCount === 0
      ? "insufficient_evidence"
      : currentTrend === "declining"
        ? "observed_decline"
        : (selected?.dated.length ?? 0) < MINIMUM_TASKS
          ? "limited_evidence"
          : "behavior_evidence";

  return {
    abilityCode: input.abilityCode,
    title: abilityAnchors[input.abilityCode].title,
    level: median(recent),
    median: median(values),
    trend: currentTrend,
    status,
    evidenceCount,
    provisionalCount: input.evidence.filter((row) => row.reviewStatus === "provisional").length,
    assistedCount: input.evidence.filter(
      (row) => row.assistance === "ai_assisted" || row.assistance === "delegated"
    ).length,
    mixedVersionCount:
      dominant === null
        ? 0
        : comparableEvidence.filter((row) => row.rubricVersion !== dominant).length,
    dominantRubricVersion: dominant,
    comparison: sample
      ? {
          subdimension: sample.subdimension,
          difficulty: sample.difficulty,
          assistance: sample.assistance
        }
      : null,
    independentTaskCount: evidenceCount,
    stale,
    calibrated: false,
    theta: null,
    populationPercentile: null,
    note: "行为等级取最近三个可比观测日的中位数。未注明发生日期的任务仅进入历史汇总。AI 辅助贡献与独立表现分开记录。"
  };
}
