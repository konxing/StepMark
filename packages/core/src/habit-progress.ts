/**
 * StepMark visual growth indicator, policy v6. This 0-100 value is a user-facing
 * heuristic, NOT a probability of habit formation nor a validated SRBAI score.
 * Observed repetitions and automaticity are deliberately kept separate.
 */
import { wilsonInterval } from "./measurement";

export const HABIT_PROGRESS_POLICY_VERSION = "habit-progress-v6";
export const HABIT_RECENT_OPPORTUNITY_LIMIT = 12;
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
const MINIMUM_STABILITY_SPAN_DAYS = 14;
const MAINTENANCE_REVIEW_INTERVAL_DAYS = 28;
const MAXIMUM_REVIEW_JITTER_DAYS = 2;
// Following the longest suggested maintenance interval must not sever sustained
// evidence. This follows the review schedule, not a fitted formation threshold.
const MAXIMUM_STABILITY_GAP_DAYS = MAINTENANCE_REVIEW_INTERVAL_DAYS + MAXIMUM_REVIEW_JITTER_DAYS;
const levelStrength: Record<InitiationLevel, number> = { 0: 0, 1: 15, 2: 35, 3: 70, 4: 100 };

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

  const sample = input.recentOpportunities;
  if (
    sample &&
    (!Number.isSafeInteger(sample.eligible) ||
      !Number.isSafeInteger(sample.completed) ||
      sample.completed < 0 ||
      sample.completed > sample.eligible ||
      sample.completed > completedOpportunities ||
      sample.eligible > Math.min(HABIT_RECENT_OPPORTUNITY_LIMIT, eligibleOpportunities) ||
      sample.eligible - sample.completed > eligibleOpportunities - completedOpportunities)
  ) {
    throw new RangeError("invalid recent habit opportunities");
  }
}

function prepareRatingEvidence(evidence: readonly InitiationEvidence[], nowMs: number) {
  const observations = [...evidence].sort((a, b) => b.atMs - a.atMs);
  const dates = new Map<string, InitiationEvidence>();
  let aiAnnotationCount = 0;

  for (const observation of observations) {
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
    if (observation.source === "ai_interpretation") {
      aiAnnotationCount++;
      continue;
    }

    // Dated opportunities use the person's calendar day. Older records use the UTC day.
    if (observation.localDate !== undefined) {
      const date = new Date(observation.localDate + "T00:00:00.000Z");
      if (
        !/^\d{4}-\d{2}-\d{2}$/u.test(observation.localDate) ||
        !Number.isFinite(date.getTime()) ||
        date.toISOString().slice(0, 10) !== observation.localDate
      ) {
        throw new RangeError("invalid local evidence date");
      }
    }
    const dateKey = observation.localDate ?? new Date(observation.atMs).toISOString().slice(0, 10);
    const previous = dates.get(dateKey);
    // The person's rating wins over an inference on the same day. Multiple
    // retellings or two sources never become two independent evidence days.
    if (!previous || (previous.source === "chat_coded" && observation.source === "self_report"))
      dates.set(dateKey, observation);
  }
  const daily = [...dates.values()].sort((a, b) => b.atMs - a.atMs);
  const ratings = daily.slice(0, 12);
  // Keep the 12-rating scoring window independent of the support span. Taking
  // the span from only those ratings would prevent daily reporters from ever
  // spanning two weeks. An old point separated by a long gap must not bridge
  // the latest cluster, even if it is present in the input after a backfill.
  const calendarDays = [...dates.entries()].map(([day, rating]) => ({
    day: Date.parse(day + "T00:00:00.000Z") / DAY,
    atMs: rating.atMs,
    weight: rating.source === "chat_coded" ? HABIT_CHAT_EVIDENCE_WEIGHT : 1
  })).sort((a, b) => b.day - a.day);
  const firstDay = calendarDays[0]?.day;
  let prior = calendarDays[0];
  let stabilityDays = 0;
  for (const entry of calendarDays) {
    const calendarGap = prior ? prior.day - entry.day : 0;
    const elapsedGap = prior ? prior.atMs - entry.atMs : 0;
    // The UI shows a review date, not a deadline time. Across a clock change a
    // 30 * DAY review can land 31 local dates later; include that date's remaining
    // hours only while the forward elapsed gap is strictly less than 31 * DAY.
    const withinCalendarDayAllowance = calendarGap === MAXIMUM_STABILITY_GAP_DAYS + 1 &&
      elapsedGap > 0 && elapsedGap < (MAXIMUM_STABILITY_GAP_DAYS + 1) * DAY;
    if (calendarGap > MAXIMUM_STABILITY_GAP_DAYS && !withinCalendarDayAllowance) break;
    prior = entry;
    stabilityDays += entry.weight;
  }
  const span = firstDay === undefined || prior === undefined ? 0 : firstDay - prior.day;
  return { ratings, aiAnnotationCount, stabilityDays, span };
}

function scoreAutomaticity(
  ratings: readonly InitiationEvidence[],
  latestRatingAtMs: number
): number {
  let weighted = 0;
  let weights = 0;
  for (const rating of ratings) {
    // Relative age keeps the score stable until the person records another rating.
    const ageDays = Math.max(0, (latestRatingAtMs - rating.atMs) / DAY);
    const weight = Math.pow(0.5, ageDays / 35) *
      (rating.source === "chat_coded" ? HABIT_CHAT_EVIDENCE_WEIGHT : 1);
    weighted += levelStrength[rating.level] * weight;
    weights += weight;
  }
  return weighted / weights;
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
      ratings.slice(0, 3).every((rating) => rating.level <= 2));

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
