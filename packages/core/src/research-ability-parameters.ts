import { gradedResponseProbability, orderedLogLoss } from "./ordinal";
import {
  updateAbilityLatentState,
  type AbilityLatentState,
  type AbilityStateParameters
} from "./ability-state-space";
import { blockBootstrap } from "./model-validation";

const DAY = 86_400_000;
const DEFAULT_Q_CANDIDATES = [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16] as const;
/** Two disjoint windows are required: one for selection, one for independent scoring. */
const MIN_TRAIN_DAYS = 8;
const MIN_HOLDOUT_DAYS = 8;

export type CalibratedAbilityObservation = { id: string; atMs: number; level: 0 | 1 | 2 | 3 | 4 };

export type AbilityVolatilityStudy = {
  usable: boolean;
  reason: string;
  q: number | null;
  /** The candidate locked by inner training validation, reported even when unusable. */
  selectedQ: number | null;
  selectionMethod: "expanding_inner_validation";
  observations: number;
  distinctDays: number;
  holdoutDays: number;
  innerValidationDays: number;
  candidateLoss: number | null;
  baselineLoss: number | null;
  improvement: { low: number; high: number } | null;
};

function probabilities(mean: number, parameters: AbilityStateParameters) {
  const raw = [0, 1, 2, 3, 4].map((level) =>
    gradedResponseProbability(level, mean, parameters.discrimination, parameters.thresholds)
  );
  const total = raw.reduce((sum, value) => sum + value, 0);
  return raw.map((value) => value / total);
}

function mean(values: readonly number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * Prequential scoring over a day slice: each scored day is predicted before its
 * own observation updates the state. Days before `scoreFrom` train the state only.
 */
function prequentialLosses(
  days: readonly (readonly [number, CalibratedAbilityObservation])[],
  parameters: AbilityStateParameters,
  scoreFrom: number
): number[] {
  let state: AbilityLatentState = { mean: 0, variance: 1, lastObservationAtMs: null };
  const losses: number[] = [];
  days.forEach(([day, row], index) => {
    const atMs = day * DAY;
    const predicted = updateAbilityLatentState(state, parameters, null, atMs);
    if (index >= scoreFrom)
      losses.push(orderedLogLoss(row.level, probabilities(predicted.mean, parameters)));
    const update = updateAbilityLatentState(state, parameters, { atMs, level: row.level }, atMs);
    if (update.calibrated) state = update;
  });
  return losses;
}

/**
 * Research-only volatility (q) study. The candidate q is selected by expanding
 * prequential validation inside the training window only and is then locked; the
 * external future window is scored once with that lock. It never returns
 * production parameters, writes ACTIVE rows, or claims calibrated theta.
 */
export function studyAbilityVolatility(input: {
  observations: readonly CalibratedAbilityObservation[];
  parameters: AbilityStateParameters;
  qCandidates?: readonly number[];
}): AbilityVolatilityStudy {
  const byDay = new Map<number, CalibratedAbilityObservation>();
  for (const row of [...input.observations].sort(
    (a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id)
  )) {
    if (
      !Number.isFinite(row.atMs) ||
      !Number.isInteger(row.level) ||
      row.level < 0 ||
      row.level > 4
    )
      continue;
    byDay.set(Math.floor(row.atMs / DAY), { ...row });
  }
  const days = [...byDay.entries()].sort(([a], [b]) => a - b);
  const empty: AbilityVolatilityStudy = {
    usable: false,
    reason: "insufficient_or_uncalibrated_evidence",
    q: null,
    selectedQ: null,
    selectionMethod: "expanding_inner_validation",
    observations: input.observations.length,
    distinctDays: days.length,
    holdoutDays: 0,
    innerValidationDays: 0,
    candidateLoss: null,
    baselineLoss: null,
    improvement: null
  };
  if (!input.parameters.calibrated) return empty;
  const observationsCount = days.reduce((count, [, row]) => count + 1, 0);
  if (input.observations.length < 12 || observationsCount < 12) return empty;
  const holdoutCount = Math.max(MIN_HOLDOUT_DAYS, Math.round(days.length * 0.3));
  const split = days.length - holdoutCount;
  if (split < MIN_TRAIN_DAYS || holdoutCount < MIN_HOLDOUT_DAYS) return empty;
  const train = days.slice(0, split);
  const test = days.slice(split);
  // The first half of the training window only warms up the latent state.
  const warmup = Math.max(2, Math.floor(train.length / 2));
  const candidates = [
    ...new Set(
      (input.qCandidates ?? DEFAULT_Q_CANDIDATES).filter(
        (q) => Number.isFinite(q) && q >= 0 && q <= 1
      )
    )
  ];
  if (!candidates.length) return empty;

  let selectedQ: number | null = null;
  let bestInnerLoss = Number.POSITIVE_INFINITY;
  for (const q of candidates) {
    const inner = prequentialLosses(train, { ...input.parameters, q }, warmup);
    if (!inner.length) continue;
    const loss = mean(inner);
    if (
      loss < bestInnerLoss - 1e-12 ||
      (Math.abs(loss - bestInnerLoss) <= 1e-12 &&
        selectedQ !== null &&
        Math.abs(q - input.parameters.q) < Math.abs(selectedQ - input.parameters.q))
    ) {
      bestInnerLoss = loss;
      selectedQ = q;
    }
  }
  if (selectedQ === null) return empty;

  const candidateDays = prequentialLosses(test, { ...input.parameters, q: selectedQ }, 0);
  const baselineDays = prequentialLosses(test, input.parameters, 0);
  const candidateLoss = mean(candidateDays);
  const baselineLoss = mean(baselineDays);
  const improvements = baselineDays.map((loss, index) => loss - candidateDays[index]!);
  const interval = blockBootstrap(
    improvements,
    Math.max(2, Math.min(7, Math.floor(improvements.length / 4))),
    1000,
    20261129
  );
  const usable =
    Number.isFinite(candidateLoss) &&
    Number.isFinite(baselineLoss) &&
    candidateLoss < baselineLoss &&
    interval !== null &&
    interval.low > 0;
  return {
    usable,
    reason: usable
      ? "volatility_beats_current_q_with_supported_improvement"
      : interval === null
        ? "improvement_interval_unavailable"
        : candidateLoss < baselineLoss
          ? "improvement_not_supported"
          : "not_better_than_current_q",
    q: usable ? selectedQ : null,
    selectedQ,
    selectionMethod: "expanding_inner_validation",
    observations: input.observations.length,
    distinctDays: days.length,
    holdoutDays: test.length,
    innerValidationDays: Math.max(0, train.length - warmup),
    candidateLoss,
    baselineLoss,
    improvement: interval
  };
}
