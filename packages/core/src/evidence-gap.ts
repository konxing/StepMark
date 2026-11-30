/**
 * Deterministic evidence-gap scoring for the P0 ActiveEvidencePlanner.
 * It approximates information need from coverage, comparable sample size,
 * conflict, unknown states and question relevance; it is NOT an information
 * gain computation and never forces a question.
 */
export type EvidenceGapSignals = {
  observedDays: number;
  targetDays: number;
  comparableRatings: number;
  expectedRatings: number;
  /** Share (0..1) of comparable pairs that disagree about the same pattern. */
  conflictRatio: number;
  /** Share (0..1) of observations whose state is unknown (never scored as zero). */
  unknownRate: number;
  /** How useful additional evidence is for the current user goal (0..1). */
  relevance: number;
  lastPromptAtMs: number | null;
  cooldownMs: number;
};

export type EvidenceGapScore = {
  score: number;
  shouldAsk: boolean;
  reasons: string[];
};

const ASK_THRESHOLD = 0.5;
const COVERAGE_WEIGHT = 0.3;
const SAMPLE_WEIGHT = 0.25;
const CONFLICT_WEIGHT = 0.2;
const UNKNOWN_WEIGHT = 0.15;

const finiteAtLeast = (value: number, min: number) =>
  Number.isFinite(value) && value >= min ? value : null;

export function scoreEvidenceGap(signals: EvidenceGapSignals, nowMs: number): EvidenceGapScore {
  if (!Number.isFinite(nowMs)) throw new RangeError("invalid now");
  const observedDays = finiteAtLeast(signals.observedDays, 0);
  const targetDays = finiteAtLeast(signals.targetDays, Number.MIN_VALUE);
  const comparableRatings = finiteAtLeast(signals.comparableRatings, 0);
  const expectedRatings = finiteAtLeast(signals.expectedRatings, Number.MIN_VALUE);
  const conflictRatio = finiteAtLeast(signals.conflictRatio, 0);
  const unknownRate = finiteAtLeast(signals.unknownRate, 0);
  const relevance = finiteAtLeast(signals.relevance, 0);
  const cooldownMs = finiteAtLeast(signals.cooldownMs, 0);
  const lastPromptAtMs = signals.lastPromptAtMs;
  if (
    observedDays === null ||
    targetDays === null ||
    comparableRatings === null ||
    expectedRatings === null ||
    conflictRatio === null ||
    conflictRatio > 1 ||
    unknownRate === null ||
    unknownRate > 1 ||
    relevance === null ||
    relevance > 1 ||
    cooldownMs === null ||
    (lastPromptAtMs !== null && !Number.isFinite(lastPromptAtMs))
  ) {
    throw new RangeError("invalid evidence gap signals");
  }
  const coverage = Math.min(1, observedDays / targetDays);
  const sample = Math.min(1, comparableRatings / expectedRatings);
  const reasons: string[] = [];
  if (coverage < 0.5) reasons.push("low_coverage");
  if (sample < 0.5) reasons.push("few_comparable_ratings");
  if (conflictRatio > 0) reasons.push("conflicting_evidence");
  if (unknownRate > 0.2) reasons.push("unknown_states");
  const base =
    COVERAGE_WEIGHT * (1 - coverage) +
    SAMPLE_WEIGHT * (1 - sample) +
    CONFLICT_WEIGHT * conflictRatio +
    UNKNOWN_WEIGHT * unknownRate;
  const score = Math.min(1, Math.max(0, base * relevance));
  const coolingDown = lastPromptAtMs !== null && nowMs - lastPromptAtMs < cooldownMs;
  if (coolingDown) reasons.push("cooldown_active");
  return {
    score,
    shouldAsk: score >= ASK_THRESHOLD && relevance > 0 && !coolingDown,
    reasons
  };
}
