import { gradedResponseProbability, orderedLogLoss } from "./ordinal";
import {
  updateAbilityLatentState,
  type AbilityLatentState,
  type AbilityStateParameters
} from "./ability-state-space";
import { blockBootstrap } from "./model-validation";

const DAY = 86_400_000;
export type CalibratedAbilityObservation = { id: string; atMs: number; level: 0 | 1 | 2 | 3 | 4 };

export type AbilityVolatilityStudy = {
  usable: boolean;
  reason: string;
  q: number | null;
  observations: number;
  distinctDays: number;
  holdoutDays: number;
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

/**
 * Research-only volatility (q) study. Uses calibrated, comparable ordinal evidence,
 * holds out whole UTC days and requires a supported paired improvement over the
 * current q. It never returns production parameters or writes ACTIVE rows.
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
    observations: input.observations.length,
    distinctDays: days.length,
    holdoutDays: 0,
    candidateLoss: null,
    baselineLoss: null,
    improvement: null
  };
  if (!input.parameters.calibrated) return empty;
  const split = Math.floor(days.length * 0.7);
  const train = days.slice(0, split);
  const test = days.slice(split);
  if (input.observations.length < 12 || days.length < 8 || test.length < 8) return empty;

  const lossesFor = (q: number) => {
    const parameters = { ...input.parameters, q };
    let state: AbilityLatentState = {
      mean: 0,
      variance: 1,
      lastObservationAtMs: null
    };
    for (const [day, row] of train) {
      state = updateAbilityLatentState(
        state,
        parameters,
        { atMs: day * DAY, level: row.level },
        day * DAY
      );
    }
    const daily: number[] = [];
    for (const [day, row] of test) {
      const atMs = day * DAY;
      const predicted = updateAbilityLatentState(state, parameters, null, atMs);
      daily.push(orderedLogLoss(row.level, probabilities(predicted.mean, parameters)));
      const update = updateAbilityLatentState(state, parameters, { atMs, level: row.level }, atMs);
      if (update.calibrated) state = update;
    }
    return daily;
  };

  const baselineDays = lossesFor(input.parameters.q);
  let best: { q: number; days: number[] } | null = null;
  for (const q of input.qCandidates ?? [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16]) {
    const daily = lossesFor(q);
    if (!best || daily.reduce((a, b) => a + b, 0) < best.days.reduce((a, b) => a + b, 0))
      best = { q, days: daily };
  }
  if (!best) return empty;
  const candidateLoss = best.days.reduce((a, b) => a + b, 0) / best.days.length;
  const baselineLoss = baselineDays.reduce((a, b) => a + b, 0) / baselineDays.length;
  const improvements = baselineDays.map((loss, index) => loss - best.days[index]!);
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
    q: usable ? best.q : null,
    observations: input.observations.length,
    distinctDays: days.length,
    holdoutDays: test.length,
    candidateLoss,
    baselineLoss,
    improvement: interval
  };
}
