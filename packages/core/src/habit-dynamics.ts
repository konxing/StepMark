import { wilsonInterval } from "./measurement";
import { recentHabitOpportunities, validateRecentHabitOpportunities } from "./habit-progress";
import { HABIT_RATING_SAMPLE_DAYS, MINIMUM_STABILITY_SPAN_DAYS, habitRatingDateKey,
  habitStabilitySupport, selectHabitRatingDays } from "./habit-rating-support";

export type HabitDynamicsInput = {
  nowMs: number;
  /** Full counts when the events below are just a bounded context sample.
   * Explicit null means there is no usable recent window. */
  executionCounts?: {
    eligible: number;
    completed: number;
    recent?: { eligible: number; completed: number } | null | undefined;
  };
  ratings: readonly {
    atMs: number;
    localDate?: string | undefined;
    initiation: 0 | 1 | 2 | 3 | 4 | null;
    execution: 0 | 1 | 2 | 3 | 4 | null;
    source: "self_report" | "ai_interpretation";
    confidence: number;
  }[];
  opportunities: readonly {
    atMs: number;
    state: "done" | "missed" | "no_cue" | "unknown";
    contextTag?: string | undefined;
  }[];
};

export type HabitDynamics = {
  modelVersion: "habit-evidence-baseline-v1";
  initiation: {
    level: number | null;
    medianRange: [number, number] | null;
    median: number | null;
    ewma: number | null;
    trend: "growing" | "stable" | "declining" | "recovering" | "unknown";
    evidenceDays: number;
    stale: boolean;
  };
  execution: {
    level: number | null;
    medianRange: [number, number] | null;
    median: number | null;
    ewma: number | null;
    evidenceDays: number;
  };
  stability: {
    eligible: number;
    completed: number;
    rate: number | null;
    wilsonLow: number | null;
    wilsonHigh: number | null;
    recentEligible: number;
    recentCompleted: number;
  };
  context: {
    stability: "unknown" | "limited" | "moderate" | "strong";
    taggedOpportunities: number;
    dominantTag: string | null;
  };
  history: { completed: number; eligible: number };
  lifecycle:
    | "insufficient_evidence"
    | "forming"
    | "maintaining"
    | "suspected_decline"
    | "declining"
    | "recovering"
    | "unknown";
  evidenceLevel: "insufficient" | "limited" | "moderate" | "strong";
  uncertainty: number;
  note: string;
};

type DirectRating = {
  atMs: number;
  dateKey: string;
  initiation: 0 | 1 | 2 | 3 | 4 | null;
  execution: 0 | 1 | 2 | 3 | 4 | null;
};

const DAY = 86_400_000;
const STALE_AFTER_MS = 45 * DAY;

function validLevel(value: number | null): value is 0 | 1 | 2 | 3 | 4 | null {
  return value === null || (Number.isInteger(value) && value >= 0 && value <= 4);
}

function directRatings(
  input: HabitDynamicsInput,
  dimension: "initiation" | "execution"
): DirectRating[] {
  return selectHabitRatingDays(input.ratings, row => row[dimension]).reverse()
    .map(({ dateKey, rating }) => ({
      dateKey, atMs: rating.atMs, initiation: rating.initiation, execution: rating.execution
    }));
}

function medianRange(values: readonly number[]): [number, number] | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return [sorted[Math.floor((sorted.length - 1) / 2)]!, sorted[middle]!];
}

function ewma(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let value = values[0]!;
  for (const next of values.slice(1)) value = 0.35 * next + 0.65 * value;
  return value;
}

function trend(
  values: readonly number[]
): "growing" | "stable" | "declining" | "recovering" | "unknown" {
  if (values.length < 3) return "unknown";
  const last = values.at(-1)!;
  const previous = values.at(-2)!;
  const beforePrevious = values.at(-3)!;
  const recentIncreasing = last > previous && previous > beforePrevious;
  const recentDecreasing = last < previous && previous < beforePrevious;
  if (recentDecreasing) return "declining";
  if (recentIncreasing) {
    const previouslyFell = values
      .slice(0, -2)
      .some(
        (value, i, earlier) =>
          i >= 2 && earlier[i - 2]! > earlier[i - 1]! && earlier[i - 1]! > value
      );
    return previouslyFell ? "recovering" : "growing";
  }
  return last === previous && previous === beforePrevious ? "stable" : "unknown";
}

function summarizeDimension(
  rows: readonly DirectRating[],
  key: "initiation" | "execution",
  nowMs: number,
  continuousDays: number
) {
  const values = rows.flatMap((row) => (row[key] === null ? [] : [row[key]]));
  const latest = rows.at(-1);
  const evidenceDays = values.length;
  const stale = latest !== undefined && nowMs - latest.atMs > STALE_AFTER_MS;
  const range = medianRange(values);
  const midpoint = range ? (range[0] + range[1]) / 2 : null;
  return {
    level: midpoint,
    median: midpoint,
    medianRange: range,
    ewma: ewma(values),
    // Retain historical level estimates, but only compare a continuous run
    // for current direction. Direct ratings have one unit of support per day.
    trend: trend(stale || !continuousDays ? [] : values.slice(-continuousDays)),
    evidenceDays,
    stale
  };
}

function contextSummary(input: HabitDynamicsInput): HabitDynamics["context"] {
  const tagged = input.opportunities.filter(
    (row) => row.contextTag !== undefined && (row.state === "done" || row.state === "missed")
  );
  if (tagged.length === 0)
    return { stability: "unknown", taggedOpportunities: 0, dominantTag: null };
  const counts = new Map<string, number>();
  for (const row of tagged) {
    const tag = row.contextTag!;
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const dominant = [...counts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0])
  )[0]!;
  const share = dominant[1] / tagged.length;
  const stability =
    tagged.length >= 6 && share >= 0.8
      ? "strong"
      : tagged.length >= 3 && share >= 0.6
        ? "moderate"
        : "limited";
  return { stability, taggedOpportunities: tagged.length, dominantTag: dominant[0] };
}

function validateInput(input: HabitDynamicsInput): void {
  if (
    !Number.isFinite(input.nowMs) ||
    input.executionCounts === null ||
    input.ratings.length > 500 ||
    input.opportunities.length > 1000
  ) {
    throw new RangeError("invalid habit dynamics input");
  }
  for (const row of input.ratings) {
    if (
      !Number.isFinite(row.atMs) ||
      row.atMs < 0 ||
      row.atMs > input.nowMs + 5 * 60 * 1000 ||
      !validLevel(row.initiation) ||
      !validLevel(row.execution) ||
      !Number.isFinite(row.confidence) ||
      row.confidence < 0 ||
      row.confidence > 1 ||
      (row.source !== "self_report" && row.source !== "ai_interpretation")
    ) {
      throw new RangeError("invalid habit rating");
    }
    habitRatingDateKey(row);
  }
  for (const row of input.opportunities) {
    if (
      !Number.isFinite(row.atMs) ||
      row.atMs < 0 ||
      row.atMs > input.nowMs + 5 * 60 * 1000 ||
      !["done", "missed", "no_cue", "unknown"].includes(row.state) ||
      (row.contextTag !== undefined &&
        (row.contextTag.trim().length === 0 || row.contextTag.length > 80))
    ) {
      throw new RangeError("invalid habit opportunity");
    }
  }
}

function recentFromEvents(rows: HabitDynamicsInput["opportunities"]) {
  const groups = new Map<number, { eligible: number; completed: number }>();
  for (const row of rows) {
    if (row.state !== "done" && row.state !== "missed") continue;
    const group = groups.get(row.atMs) ?? { eligible: 0, completed: 0 };
    group.eligible++;
    if (row.state === "done") group.completed++;
    groups.set(row.atMs, group);
  }
  return recentHabitOpportunities([...groups].sort(([a], [b]) => b - a).map(([, group]) => group));
}

export function calculateHabitDynamics(input: HabitDynamicsInput): HabitDynamics {
  validateInput(input);
  const initiationHistory = directRatings(input, "initiation");
  const ratings = initiationHistory.slice(-HABIT_RATING_SAMPLE_DAYS);
  const support = habitStabilitySupport(initiationHistory);
  const initiation = summarizeDimension(ratings, "initiation", input.nowMs, support.stabilityDays);
  const executionHistory = directRatings(input, "execution");
  const execution = summarizeDimension(
    executionHistory.slice(-HABIT_RATING_SAMPLE_DAYS), "execution", input.nowMs,
    habitStabilitySupport(executionHistory).stabilityDays
  );

  const { eligible, completed } = input.executionCounts ?? {
    eligible: input.opportunities.filter(row => row.state === "done" || row.state === "missed").length,
    completed: input.opportunities.filter(row => row.state === "done").length
  };
  const recent = input.executionCounts?.recent === undefined
    ? recentFromEvents(input.opportunities)
    : input.executionCounts.recent ?? { eligible: 0, completed: 0 };
  validateRecentHabitOpportunities(recent, { eligible, completed });
  const { eligible: recentEligible, completed: recentCompleted } = recent;
  const interval = wilsonInterval(completed, eligible);
  const rate = eligible === 0 ? null : completed / eligible;

  const evidenceLevel: HabitDynamics["evidenceLevel"] =
    ratings.length === 0
      ? "insufficient"
      : ratings.length <= 3
        ? "limited"
        : ratings.length < 8
          ? "moderate"
          : "strong";
  const uncertainty = Math.min(
    1,
    Math.max(0.05, (1 - ratings.length / HABIT_RATING_SAMPLE_DAYS) * 0.7 + (initiation.stale ? 0.3 : 0))
  );

  let lifecycle: HabitDynamics["lifecycle"] = "insufficient_evidence";
  if (initiation.level !== null) {
    if (initiation.stale) lifecycle = "unknown";
    else if (initiation.trend === "recovering") lifecycle = "recovering";
    else if (initiation.trend === "declining")
      lifecycle = support.stabilityDays >= 4 ? "declining" : "suspected_decline";
    else if (initiation.level <= 1) lifecycle = "insufficient_evidence";
    else if (
      initiation.medianRange !== null &&
      initiation.medianRange[0] >= 3 &&
      initiation.trend === "stable" &&
      // Equal recent ratings also describe a plateau at 0, 1 or 2.
      (ratings.at(-1)?.initiation ?? -1) >= 3 &&
      support.stabilityDays >= 4 &&
      support.span >= MINIMUM_STABILITY_SPAN_DAYS &&
      recentEligible >= 6 &&
      recentCompleted / recentEligible >= 0.7
    )
      lifecycle = "maintaining";
    else lifecycle = "forming";
  }

  return {
    modelVersion: "habit-evidence-baseline-v1",
    initiation,
    execution,
    stability: {
      eligible,
      completed,
      rate,
      wilsonLow: interval?.low ?? null,
      wilsonHigh: interval?.high ?? null,
      recentEligible,
      recentCompleted
    },
    context: contextSummary(input),
    history: { completed, eligible },
    lifecycle,
    evidenceLevel,
    uncertainty: Number(uncertainty.toFixed(3)),
    note: "启动与执行自动化、执行稳定性和历史实践量分别估计。未知结果与无触发机会不计为失败；没有新证据只增加不确定性。"
  };
}
