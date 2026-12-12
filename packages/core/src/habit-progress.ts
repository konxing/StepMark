/**
 * StepMark visual growth indicator, policy v6. This 0-100 value is a user-facing
 * heuristic, NOT a probability of habit formation nor a validated SRBAI score.
 * Observed repetitions and automaticity are deliberately kept separate.
 */
import { wilsonInterval } from "./measurement";
import {
  HABIT_RATING_SAMPLE_DAYS, MAINTENANCE_REVIEW_INTERVAL_DAYS, MAXIMUM_REVIEW_JITTER_DAYS,
  MINIMUM_STABILITY_SPAN_DAYS, habitStabilitySupport, selectHabitRatingDays
} from "./habit-rating-support";

export const HABIT_PROGRESS_POLICY_VERSION = "habit-progress-v6";
export const HABIT_RECENT_OPPORTUNITY_LIMIT = 12;

type ExecutionCounts = { eligible: number; completed: number };

function validCounts(counts: ExecutionCounts): boolean {
  return Number.isSafeInteger(counts?.eligible) && Number.isSafeInteger(counts?.completed) &&
    counts.completed >= 0 && counts.completed <= counts.eligible;
}

/** One group per occurrence time, newest first, after excluding unknown and
 * no-cue events. A mixed tie across the cutoff cannot be ordered reliably.
 * Keep only newer groups in that case, without filling from older evidence. */
export function recentHabitOpportunities(groups: readonly ExecutionCounts[]): ExecutionCounts {
  if (!Array.isArray(groups)) throw new RangeError("invalid habit opportunity groups");
  for (const group of groups) {
    if (!validCounts(group) || group.eligible === 0) throw new RangeError("invalid habit opportunity time group");
  }
  let eligible = 0;
  let completed = 0;
  for (const group of groups) {
    const remaining = HABIT_RECENT_OPPORTUNITY_LIMIT - eligible;
    if (group.eligible > remaining && group.completed > 0 && group.completed < group.eligible) break;
    eligible += Math.min(group.eligible, remaining);
    completed += Math.min(group.completed, remaining);
    if (eligible === HABIT_RECENT_OPPORTUNITY_LIMIT) break;
  }
  return { eligible, completed };
}

export function validateRecentHabitOpportunities(sample: ExecutionCounts, total: ExecutionCounts): void {
  if (!validCounts(total) || !validCounts(sample) || sample.eligible > HABIT_RECENT_OPPORTUNITY_LIMIT ||
      sample.completed > total.completed || sample.eligible - sample.completed > total.eligible - total.completed) {
    throw new RangeError("invalid recent habit opportunities");
  }
}

/** Conservative policy weights, not a measured accuracy or the LLM's confidence. */
export const HABIT_CHAT_EVIDENCE_WEIGHT = 0.5;
export type InitiationLevel = 0 | 1 | 2 | 3 | 4;
export type ReflectionSource = "self_report" | "chat_coded" | "ai_interpretation";
export interface InitiationEvidence {
  atMs: number;
  /** Existing save time, kept separate from the reported occurrence; never scored. */
  recordedAtMs?: number | undefined;
  /** Local calendar date recorded with a dated opportunity, when available. */
  localDate?: string | undefined;
  level: InitiationLevel;
  source: ReflectionSource;
  confidence: number; // retained provenance; never used as empirical reliability
}
export interface HabitProgressInput {
  completedRepetitions: number;
  eligibleOpportunities: number;
  completedOpportunities: number;
  recentOpportunities?: { eligible: number; completed: number };
  observations: readonly InitiationEvidence[];
  nowMs: number;
  lastCompletedAtMs?: number | null;
  seed?: string;
  reviewEnabled?: boolean;
}
export type HabitStage =
  "collecting_evidence" | "developing" | "maintaining" | "review_due" | "needs_fresh_evidence";
export interface HabitProgress {
  policyVersion: typeof HABIT_PROGRESS_POLICY_VERSION;
  progress: number;
  repetitionSignal: number;
  automaticitySignal: number | null;
  evidenceLevel: "insufficient" | "limited" | "moderate" | "repeated";
  stage: HabitStage;
  completedRepetitions: number;
  /** Includes observed eligible opportunities only. No inference about missing records. */
  eligibleOpportunities: number;
  /** Proportion in [0, 1], or null when no eligible opportunities are recorded. */
  observedCompletionRate: number | null;
  recentExecution: { eligible: number; completed: number; inconsistent: boolean } | null;
  evidenceCount: number;
  directRatingDays: number;
  inferredDays: number;
  evidenceBasis: "none" | "self_report" | "conversation" | "mixed";
  /** Unverified AI annotations in the input, never scored; public API may expose a separate historical count. */
  aiAnnotationCount: number;
  /** Calendar-day span of the latest cluster used to support stability. */
  evidenceSpanDays: number;
  evidenceStale: boolean;
  lastRatingAt: string | null;
  mostRecentAutomaticity: number | null;
  reviewDue: boolean;
  nextReviewAt: string | null;
  reviewReason:
    | "none"
    | "low_evidence"
    | "routine_check"
    | "maintenance"
    | "recent_difficulty"
    | "recent_misses";
  note: string;
}
const DAY = 24 * 60 * 60 * 1000;
const STABLE_SCORE = 80;
const levelStrength: Record<InitiationLevel, number> = { 0: 0, 1: 15, 2: 35, 3: 70, 4: 100 };

/** Personal forecast replay uses the same initiation scale and recency
 * weights as the indicator, but only directly dated, known self-reports. */
export function initiationForecastHistory(rows: readonly InitiationEvidence[], knownBefore: number) {
  const known = rows.filter(row => row.source === "self_report" && row.atMs < knownBefore &&
    row.recordedAtMs !== undefined && row.recordedAtMs < knownBefore &&
    Number.isInteger(row.level) && row.level >= 0 && row.level <= 4);
  const days = selectHabitRatingDays(known, row => row.level);
  const sample = days.slice(0, HABIT_RATING_SAMPLE_DAYS).map(({ rating }) => rating);
  const current = sample.length ? scoreAutomaticity(sample, sample[0]!.atMs) : null;
  return {
    current,
    series: days.map(({ dateKey, rating }) => ({
      day: dateKey, atMs: rating.atMs, value: levelStrength[rating.level]
    })).sort((a, b) => a.day.localeCompare(b.day))
  };
}

export function calculateHabitProgress(input: HabitProgressInput): HabitProgress {
  validateProgressInput(input);
  const { completedRepetitions, eligibleOpportunities, completedOpportunities, nowMs } = input;

  // The sample uses recorded opportunities. Passing time alone never lifts its cap.
  const sample = input.recentOpportunities;
  const recentInterval =
    sample && sample.eligible >= 6 ? wilsonInterval(sample.completed, sample.eligible) : null;
  const recentMisses = recentInterval !== null && recentInterval.high < 0.8;
  const recentExecution =
    sample && sample.eligible > 0 ? { ...sample, inconsistent: recentMisses } : null;

  const { ratings, aiAnnotationCount, stabilityDays, span } = prepareRatingEvidence(input.observations, nowMs);
  const count = ratings.length;
  const directRatings = ratings.filter(rating => rating.source === "self_report");
  const directRatingDays = directRatings.length;
  const inferredDays = count - directRatingDays;
  const effectiveDays = directRatingDays + inferredDays * HABIT_CHAT_EVIDENCE_WEIGHT;
  const evidenceBasis = count === 0 ? "none" : inferredDays === 0 ? "self_report"
    : directRatingDays === 0 ? "conversation" : "mixed";
  const latest = ratings[0];
  const sustainedEvidence = stabilityDays >= 3 && span >= MINIMUM_STABILITY_SPAN_DAYS;
  const daysSinceLastRating = latest ? Math.max(0, (nowMs - latest.atMs) / DAY) : null;
  // 45 days is a UI freshness threshold. Older ratings still contribute to the score.
  const evidenceStale = daysSinceLastRating !== null && daysSinceLastRating > 45;

  const repetitionSignal = 100 * -Math.expm1(-completedRepetitions / 55);
  const automaticitySignal = latest ? scoreAutomaticity(ratings, latest.atMs) : null;
  // Grounded conversation can add evidence, but one inferred day is weaker than
  // a direct rating. Repetitions, time decay and the 45/55 formula are unchanged.
  const cap = count === 0 ? 45 : effectiveDays < 1 ? 55 : effectiveDays < 2 ? 65
    : effectiveDays < 3 ? 80 : sustainedEvidence ? 96 : 85;
  const raw = 0.45 * repetitionSignal + 0.55 * (automaticitySignal ?? 0);
  const supportedCap = recentMisses ? Math.min(cap, STABLE_SCORE - 0.1) : cap;
  const progress = Number(between(raw, 0, supportedCap).toFixed(1));
  const evidenceLevel =
    count === 0
      ? "insufficient"
      : effectiveDays < 2
        ? "limited"
        : !sustainedEvidence
          ? "moderate"
          : "repeated";
  const lastRating = latest ? levelStrength[latest.level] : null;
  const stable =
    evidenceLevel === "repeated" &&
    completedRepetitions >= 20 &&
    progress >= STABLE_SCORE &&
    lastRating !== null &&
    lastRating >= 70;

  const { reviewDue, reviewReason, nextReviewMs } = reviewTiming(
    input,
    ratings,
    recentMisses,
    stable
  );
  const stage: HabitStage = reviewDue
    ? "review_due"
    : evidenceStale
      ? "needs_fresh_evidence"
      : stable
        ? "maintaining"
        : count === 0
          ? "collecting_evidence"
          : "developing";

  return {
    policyVersion: HABIT_PROGRESS_POLICY_VERSION,
    progress,
    repetitionSignal: Number(repetitionSignal.toFixed(1)),
    automaticitySignal: automaticitySignal === null ? null : Number(automaticitySignal.toFixed(1)),
    evidenceLevel,
    stage,
    completedRepetitions,
    eligibleOpportunities,
    observedCompletionRate:
      eligibleOpportunities === 0 ? null : completedOpportunities / eligibleOpportunities,
    recentExecution,
    evidenceCount: count,
    directRatingDays,
    inferredDays,
    evidenceBasis,
    aiAnnotationCount,
    evidenceSpanDays: span,
    evidenceStale,
    lastRatingAt: latest ? new Date(latest.atMs).toISOString() : null,
    mostRecentAutomaticity: lastRating,
    reviewDue,
    reviewReason,
    nextReviewAt:
      input.reviewEnabled === false || nextReviewMs === null
        ? null
        : new Date(nextReviewMs).toISOString(),
    note: inferredDays > 0
      ? "Progress includes grounded conversation estimates, not personally selected ratings or a validated probability of formation. Conversation days carry reduced policy weight and need a sustained pattern. Unverified AI annotations are excluded."
      : "Exploratory progress combines recorded repetitions and direct self-ratings. A sustained pattern of recorded missed opportunities limits the score. Unverified AI annotations are excluded. Ability change is evaluated with independent tasks.",
  };
}

function validateProgressInput(input: HabitProgressInput): void {
  const { completedRepetitions, eligibleOpportunities, completedOpportunities, nowMs } = input;
  if (
    ![completedRepetitions, eligibleOpportunities, completedOpportunities].every(
      Number.isSafeInteger
    ) ||
    completedRepetitions < 0 ||
    eligibleOpportunities < 0 ||
    completedOpportunities < 0 ||
    completedOpportunities > eligibleOpportunities ||
    completedRepetitions !== completedOpportunities ||
    !Number.isFinite(nowMs) ||
    input.observations.length > 500 ||
    (input.lastCompletedAtMs != null &&
      (!Number.isFinite(input.lastCompletedAtMs) ||
        input.lastCompletedAtMs > nowMs + 5 * 60 * 1000))
  ) {
    throw new RangeError("invalid habit progress inputs");
  }

  if (input.recentOpportunities !== undefined) {
    validateRecentHabitOpportunities(input.recentOpportunities, {
      eligible: eligibleOpportunities, completed: completedOpportunities
    });
  }
}

function prepareRatingEvidence(evidence: readonly InitiationEvidence[], nowMs: number) {
  let aiAnnotationCount = 0;

  for (const observation of evidence) {
    if (
      !Number.isFinite(observation.atMs) ||
      observation.atMs > nowMs + 5 * 60 * 1000 ||
      observation.atMs < 0 ||
      !Number.isInteger(observation.level) ||
      observation.level < 0 ||
      observation.level > 4 ||
      !Number.isFinite(observation.confidence) ||
      observation.confidence < 0 ||
      observation.confidence > 1 ||
      !["self_report", "chat_coded", "ai_interpretation"].includes(observation.source)
    ) {
      throw new RangeError("invalid subjective evidence");
    }
    // Arbitrary AI labels are still excluded. Only the caller's grounded,
    // dated, completed-event chat_coded projection is eligible.
    if (observation.source === "ai_interpretation") aiAnnotationCount++;
  }
  const daily = selectHabitRatingDays(evidence, row => row.level);
  const ratings = daily.slice(0, HABIT_RATING_SAMPLE_DAYS).map(({ rating }) => rating);
  const { stabilityDays, span } = habitStabilitySupport(daily.map(({ dateKey, rating }) => ({
    dateKey,
    atMs: rating.atMs,
    weight: rating.source === "chat_coded" ? HABIT_CHAT_EVIDENCE_WEIGHT : 1
  })));
  return { ratings, aiAnnotationCount, stabilityDays, span };
}

function scoreAutomaticity(
  ratings: readonly InitiationEvidence[],
  latestRatingAtMs: number
): number {
  let weighted = 0;
  let weights = 0;
  let lowest = 100;
  let highest = 0;
  for (const rating of ratings) {
    // Relative age keeps the score stable until the person records another rating.
    const ageDays = Math.max(0, (latestRatingAtMs - rating.atMs) / DAY);
    const weight = Math.pow(0.5, ageDays / 35) *
      (rating.source === "chat_coded" ? HABIT_CHAT_EVIDENCE_WEIGHT : 1);
    const value = levelStrength[rating.level];
    lowest = Math.min(lowest, value);
    highest = Math.max(highest, value);
    weighted += value * weight;
    weights += weight;
  }
  // A positive-weight mean cannot leave the observed range. Enforce that
  // before scoring forecast errors, which use the unrounded estimate.
  return between(weighted / weights, lowest, highest);
}

function reviewTiming(
  input: HabitProgressInput,
  ratings: readonly InitiationEvidence[],
  recentMisses: boolean,
  stable: boolean
): {
  reviewDue: boolean;
  reviewReason: HabitProgress["reviewReason"];
  nextReviewMs: number | null;
} {
  const [latest, previous] = ratings;
  const lastAnchor = latest?.atMs ?? input.lastCompletedAtMs ?? null;
  if (lastAnchor === null) {
    return { reviewDue: false, reviewReason: "none", nextReviewMs: null };
  }

  const recentDifficulty =
    latest !== undefined &&
    previous !== undefined &&
    latest.level <= 2 &&
    (previous.level - latest.level >= 2 ||
      (ratings.length >= 3 && ratings.slice(0, 3).every((rating) => rating.level <= 2)));

  let reviewReason: HabitProgress["reviewReason"] = "routine_check";
  let baseInterval = 14;
  if (recentDifficulty) {
    reviewReason = "recent_difficulty";
    baseInterval = 6;
  } else if (recentMisses) {
    reviewReason = "recent_misses";
    baseInterval = 7;
  } else if (stable) {
    reviewReason = "maintenance";
    baseInterval = MAINTENANCE_REVIEW_INTERVAL_DAYS;
  } else if (ratings.length < 2) {
    reviewReason = "low_evidence";
    baseInterval = 7;
  }

  const interval = Math.max(5, baseInterval + (stable ? reviewJitter(input.seed ?? "") : 0));
  const nextReviewMs = lastAnchor + interval * DAY;
  return {
    reviewDue: input.reviewEnabled !== false && input.nowMs >= nextReviewMs,
    reviewReason,
    nextReviewMs,
  };
}

function between(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

/** A deterministic, reproducible jitter of {-2,-1,0,1,2} days. */
function reviewJitter(seed: string): number {
  let acc = 0;
  for (let index = 0; index < seed.length; index++) {
    acc = (acc * 31 + seed.charCodeAt(index)) >>> 0;
  }
  return (acc % (MAXIMUM_REVIEW_JITTER_DAYS * 2 + 1)) - MAXIMUM_REVIEW_JITTER_DAYS;
}
