import { gradedResponseProbability, orderedLogLoss } from "./ordinal";
import {
  fitHabitStateGrid,
  chronologicalHabitRatings,
  supportedHabitRates,
  assimilateHabitRating,
  forecastHabitRating,
  type HabitStateFit,
  type HabitStateObservation,
  type HabitStateParameters,
  type HabitLatentState
} from "./habit-state-space";
import {
  blockBootstrap,
  decideModelPromotion,
  evaluateOrdinalForecast,
  type ValidationMetrics
} from "./model-validation";
import { checkIdentifiability } from "./personal-parameters";

const DAY = 86_400_000;

function probabilities(theta: number, parameters: HabitStateParameters): number[] {
  return [0, 1, 2, 3, 4].map((level) =>
    gradedResponseProbability(level, theta, parameters.discrimination, parameters.thresholds)
  );
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

type Baseline = "last" | "median" | "mean" | "ewma" | "incumbent";

export const PERSONAL_HABIT_FIT_VERSION = "sparse-ordinal-v3";

function dailyLosses(
  rows: readonly { actual: number; probabilities: number[] }[],
  test: readonly HabitStateObservation[]
) {
  const days = new Map<number, number[]>();
  for (const [index, row] of rows.entries()) {
    const day = Math.floor(test[index]!.atMs / DAY);
    const losses = days.get(day) ?? [];
    losses.push(orderedLogLoss(row.actual, row.probabilities));
    days.set(day, losses);
  }
  return [...days.values()].map(meanLoss);
}

function meanLoss(values: readonly number[]) {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export type PersonalHabitFit = {
  fit: HabitStateFit;
  candidate: ValidationMetrics | null;
  baselines: Record<Baseline, ValidationMetrics | null>;
  validation: { decision: "ADOPT" | "REJECT" | "INCONCLUSIVE"; reason: string };
  holdoutCount: number;
  window: {
    trainFrom: number | null;
    trainThrough: number | null;
    testFrom: number | null;
    testThrough: number | null;
  };
  predictions: { atMs: number; actual: number; probabilities: number[] }[];
};

export function fitPersonalHabitModel(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  options: { incumbent?: HabitStateParameters; testedThrough?: number | null } = {}
): PersonalHabitFit {
  if (observations.length > 500) throw new RangeError("too many observations");
  const sorted = chronologicalHabitRatings(observations.filter((row) => row.level !== undefined));
  // Keep an entire UTC day on one side and reserve untouched dates for the next fit.
  const firstTestDay =
    sorted.length > 1 ? Math.floor(sorted[Math.floor(sorted.length * 0.7)]!.atMs / DAY) : Infinity;
  const testedDay =
    options.testedThrough == null ? -Infinity : Math.floor(options.testedThrough / DAY);
  const testStart = Math.max(firstTestDay, testedDay + 1) * DAY;
  const train = sorted.filter((row) => row.atMs < testStart);
  const test = sorted.slice(train.length);
  const window = {
    trainFrom: train[0]?.atMs ?? null,
    trainThrough: train.at(-1)?.atMs ?? null,
    testFrom: test[0]?.atMs ?? null,
    testThrough: test.at(-1)?.atMs ?? null
  };
  const incumbent = options.incumbent ?? prior;
  const fit = fitHabitStateGrid(train, prior, incumbent);
  if (!fit.fitted || test.length === 0) {
    return {
      fit,
      candidate: null,
      baselines: { last: null, median: null, mean: null, ewma: null, incumbent: null },
      validation: {
        decision: "INCONCLUSIVE",
        reason: test.length === 0 ? "no_unused_holdout" : fit.reason
      },
      holdoutCount: test.length,
      window,
      predictions: []
    };
  }

  let state: HabitLatentState = {
    mean: incumbent.hMin + (incumbent.hMax - incumbent.hMin) * 0.25,
    variance: 0.5,
    lastEvidenceAtMs: null
  };
  let incumbentState = state;
  for (const row of train) {
    state = assimilateHabitRating(state, fit.parameters, row).state;
    incumbentState = assimilateHabitRating(incumbentState, incumbent, row).state;
  }
  const history = train.map((row) => row.level!);
  let smoothed = history.reduce<number>((last, value) => 0.35 * value + 0.65 * last, history[0]!);
  const rows: Record<Baseline, { actual: number; probabilities: number[] }[]> = {
    last: [],
    median: [],
    mean: [],
    ewma: [],
    incumbent: []
  };
  const predictions: PersonalHabitFit["predictions"] = [];

  for (const row of test) {
    const actual = row.level!;
    const center = (prior.hMax + prior.hMin) / 2;
    rows.last.push({ actual, probabilities: probabilities(history.at(-1)! - center, prior) });
    rows.median.push({ actual, probabilities: probabilities(median(history) - center, prior) });
    const mean = history.reduce<number>((sum, value) => sum + value, 0) / history.length;
    rows.mean.push({ actual, probabilities: probabilities(mean - center, prior) });
    rows.ewma.push({ actual, probabilities: probabilities(smoothed - center, prior) });
    rows.incumbent.push({
      actual,
      probabilities: forecastHabitRating(incumbentState, incumbent, row.atMs)
    });
    predictions.push({
      atMs: row.atMs,
      actual,
      probabilities: forecastHabitRating(state, fit.parameters, row.atMs)
    });
    state = assimilateHabitRating(state, fit.parameters, row).state;
    incumbentState = assimilateHabitRating(incumbentState, incumbent, row).state;
    history.push(actual);
    smoothed = 0.35 * actual + 0.65 * smoothed;
  }

  const candidate = evaluateOrdinalForecast(predictions);
  const baselines = {
    last: evaluateOrdinalForecast(rows.last),
    median: evaluateOrdinalForecast(rows.median),
    mean: evaluateOrdinalForecast(rows.mean),
    ewma: evaluateOrdinalForecast(rows.ewma),
    incumbent: evaluateOrdinalForecast(rows.incumbent)
  };
  // Each UTC day has equal weight both in point comparisons and paired intervals.
  const candidateDays = dailyLosses(predictions, test);
  candidate.ordinalLogLoss = meanLoss(candidateDays);
  const blockLength = Math.max(2, Math.min(7, Math.floor(candidateDays.length / 4)));
  let weakestInterval: { low: number; high: number } | null = null;
  for (const name of Object.keys(baselines) as Baseline[]) {
    const baselineDays = dailyLosses(rows[name], test);
    baselines[name].ordinalLogLoss = meanLoss(baselineDays);
    const improvements = baselineDays.map((loss, index) => loss - candidateDays[index]!);
    const interval = blockBootstrap(improvements, blockLength, 1000, 20261129);
    if (interval && (!weakestInterval || interval.low < weakestInterval.low))
      weakestInterval = interval;
  }
  const identifiable = checkIdentifiability(
    Object.fromEntries(fit.fittedKeys.map((key) => [key, fit.parameters[key]])),
    fit.evidenceCount
  );
  const stableParameters = fit.fittedKeys.every((key) => {
    const mean = fit.parameters[key];
    const sd = fit.posteriorSd[key]!;
    return mean > 0.01 && mean < 0.99 && mean - 1.96 * sd > 0 && mean + 1.96 * sd < 1;
  });
  const testedRates = supportedHabitRates(test, 1);
  const validation = fit.fittedKeys.every((key) => testedRates.includes(key))
    ? decideModelPromotion({
        candidate,
        baselines: Object.entries(baselines).map(([name, metrics]) => ({ name, metrics })),
        observationCount: sorted.length,
        distinctDays: new Set(sorted.map((row) => new Date(row.atMs).toISOString().slice(0, 10)))
          .size,
        holdoutCount: test.length,
        freeParameters: fit.fittedKeys.length,
        gate: {
          minObservations: 12,
          minDistinctDays: 8,
          minHoldoutObservations: 4,
          maxFreeParameters: 3
        },
        identifiable,
        stableParameters,
        bootstrapImprovement: weakestInterval
      })
    : { decision: "INCONCLUSIVE" as const, reason: "missing_later_holdout_for_fitted_transition" };
  return { fit, candidate, baselines, validation, holdoutCount: test.length, window, predictions };
}
