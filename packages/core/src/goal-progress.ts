/**
 * Goal progress calculations. These are pure functions shared by Web, desktop
 * and the mini-program so every client shows the same result from the same
 * evidence. Evidence with reviewStatus "corrected" or "withdrawn" never
 * contributes. Missing evidence yields null, never a fabricated percentage.
 */
export type GoalEvidenceInput = {
  progressValue: number | null;
  progressKind: "absolute" | "delta" | null;
  understandingLevel: number | null;
  issueText: string | null;
  reviewStatus: "active" | "corrected" | "withdrawn";
  createdAtMs: number;
  kind?: string;
};
export type GoalStageInput = {
  stageKey: string;
  status: "PENDING" | "ACTIVE" | "COMPLETED" | "SKIPPED";
  weight: number | null;
  orderIndex: number;
};
export type QuantityProgress = { completed: number; percent: number };
export type StageProgress = {
  percent: number | null;
  completedStages: number;
  totalStages: number;
  currentStageKey: string | null;
};
export type MasterySummary = { highestLevel: number | null; openIssues: string[] };
export type GoalSummary = {
  percent: number | null;
  completed: number | null;
  currentStageKey: string | null;
  openIssues: string[];
  latestProgressAtMs: number | null;
};
export type PersonalPlanningStats = {
  avgIntervalDays: number | null;
  avgDelta: number | null;
  topIssues: string[];
};

const DAY_MS = 86_400_000;

function active(evidence: readonly GoalEvidenceInput[]): GoalEvidenceInput[] {
  return evidence.filter(
    (row) =>
      row.reviewStatus === "active" && row.kind !== "status_change" && row.kind !== "plan_change"
  );
}

function clamp(value: number, low: number, high: number): number {
  return Math.min(high, Math.max(low, value));
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/**
 * Quantity goals: Progress = completed / total. "absolute" means the user
 * reported where they are (e.g. "已经看到第210页"); "delta" means newly
 * finished amount. When mixed, the latest absolute value is the baseline and
 * only later increments are added.
 */
export function quantityProgress(
  evidence: readonly GoalEvidenceInput[],
  total: number | null
): QuantityProgress | null {
  if (total === null || !Number.isFinite(total) || total <= 0) return null;
  const rows = active(evidence).filter(
    (row) =>
      row.progressValue !== null && Number.isFinite(row.progressValue) && row.progressValue >= 0
  );
  if (rows.length === 0) return null;
  const ordered = [...rows].sort((a, b) => a.createdAtMs - b.createdAtMs);
  const completed = accumulatedValue(ordered);
  if (completed === null) return null;
  const bounded = clamp(completed, 0, total);
  return { completed: round1(bounded), percent: round1((bounded / total) * 100) };
}

function accumulatedValue(ordered: readonly GoalEvidenceInput[]): number | null {
  let value: number | null = null;
  for (const row of ordered) {
    if (row.progressValue === null || !Number.isFinite(row.progressValue)) continue;
    if (row.progressKind === "absolute") value = row.progressValue;
    if (row.progressKind === "delta") value = (value ?? 0) + row.progressValue;
  }
  return value;
}

/** Only fractions and explicit completion observations describe a stage. */
export function reportedStageRatio(rows: readonly GoalEvidenceInput[]): number {
  const observations = active(rows)
    .filter(
      (row) => row.progressValue === null || (row.progressValue >= 0 && row.progressValue <= 1)
    )
    .sort((a, b) => a.createdAtMs - b.createdAtMs)
    .map((row) =>
      row.kind === "stage_complete" && row.progressValue === null
        ? { ...row, progressValue: 1, progressKind: "absolute" as const }
        : row
    );
  return clamp(accumulatedValue(observations) ?? 0, 0, 1);
}

/**
 * Staged goals use Σ(wᵢ·pᵢ)/Σwᵢ only when every stage has a real workload
 * weight. Otherwise report completed stage counts instead of inventing a
 * precise-looking percentage.
 */
export function stageProgress(
  stages: readonly GoalStageInput[],
  evidenceByStage: ReadonlyMap<string, readonly GoalEvidenceInput[]>
): StageProgress {
  const ordered = [...stages].sort((a, b) => a.orderIndex - b.orderIndex);
  const countable = ordered.filter((stage) => stage.status !== "SKIPPED");
  const completedStages = ordered.filter((stage) => stage.status === "COMPLETED").length;
  const current =
    ordered.find((stage) => stage.status !== "COMPLETED" && stage.status !== "SKIPPED") ?? null;
  let percent: number | null = null;
  if (
    countable.length > 0 &&
    countable.every((stage) => stage.weight !== null && stage.weight > 0)
  ) {
    const totalWeight = countable.reduce((sum, stage) => sum + stage.weight!, 0);
    const weighted = countable.reduce(
      (sum, stage) =>
        sum +
        stage.weight! *
          (stage.status === "COMPLETED"
            ? 1
            : reportedStageRatio(evidenceByStage.get(stage.stageKey) ?? [])),
      0
    );
    percent = round1((weighted / totalWeight) * 100);
  }
  return {
    percent,
    completedStages,
    totalStages: countable.length,
    currentStageKey: current?.stageKey ?? null
  };
}

/**
 * Mastery evidence is self-reported understanding levels plus unresolved
 * issues. Finishing content is not mastery and never enters this summary.
 */
export function masterySummary(evidence: readonly GoalEvidenceInput[]): MasterySummary {
  const rows = active(evidence);
  const levels = rows
    .map((row) => row.understandingLevel)
    .filter((level): level is number => level !== null && level >= 0 && level <= 3);
  const openIssues = [
    ...new Set(rows.map((row) => row.issueText?.trim()).filter((text): text is string => !!text))
  ].slice(0, 5);
  return { highestLevel: levels.length > 0 ? Math.max(...levels) : null, openIssues };
}

export function goalSummary(args: {
  progressMode: string;
  quantityTotal: number | null;
  stages: readonly GoalStageInput[];
  evidence: readonly GoalEvidenceInput[];
  evidenceByStage: ReadonlyMap<string, readonly GoalEvidenceInput[]>;
}): GoalSummary {
  const rows = active(args.evidence);
  const latestProgressAtMs =
    rows.length > 0 ? Math.max(...rows.map((row) => row.createdAtMs)) : null;
  const { openIssues } = masterySummary(args.evidence);
  if (args.progressMode === "quantity") {
    const quantity = quantityProgress(args.evidence, args.quantityTotal);
    return {
      percent: quantity?.percent ?? null,
      completed: quantity?.completed ?? null,
      currentStageKey: stageProgress(args.stages, args.evidenceByStage).currentStageKey,
      openIssues,
      latestProgressAtMs
    };
  }
  if (args.progressMode === "staged") {
    const staged = stageProgress(args.stages, args.evidenceByStage);
    return {
      percent: staged.percent,
      completed: null,
      currentStageKey: staged.currentStageKey,
      openIssues,
      latestProgressAtMs
    };
  }
  return {
    percent: null,
    completed: null,
    currentStageKey: stageProgress(args.stages, args.evidenceByStage).currentStageKey,
    openIssues,
    latestProgressAtMs
  };
}

/**
 * Simple descriptive statistics for future AI planning. With little data the
 * result is null; these numbers never predict a completion date.
 */
export function personalPlanningStats(
  evidence: readonly GoalEvidenceInput[]
): PersonalPlanningStats | null {
  const rows = active(evidence).sort((a, b) => a.createdAtMs - b.createdAtMs);
  if (rows.length < 3) return null;
  const intervals: number[] = [];
  for (let index = 1; index < rows.length; index += 1) {
    const gap = rows[index]!.createdAtMs - rows[index - 1]!.createdAtMs;
    if (gap > 0) intervals.push(gap / DAY_MS);
  }
  const deltas = rows
    .filter((row) => row.progressKind === "delta" && row.progressValue !== null)
    .map((row) => row.progressValue!);
  const issueCounts = new Map<string, number>();
  for (const row of rows) {
    const issue = row.issueText?.trim();
    if (issue) issueCounts.set(issue, (issueCounts.get(issue) ?? 0) + 1);
  }
  const topIssues = [...issueCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([text]) => text);
  return {
    avgIntervalDays:
      intervals.length > 0 ? round1(intervals.reduce((a, b) => a + b, 0) / intervals.length) : null,
    avgDelta: deltas.length > 0 ? round1(deltas.reduce((a, b) => a + b, 0) / deltas.length) : null,
    topIssues
  };
}
