import { gradedResponseProbability, orderedLogLoss } from "./ordinal";
import {
  fitHabitStateGrid,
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
  const sorted = observations
    .filter((row) => row.level !== undefined)
    .sort((a, b) => a.atMs - b.atMs);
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
  const fit = fitHabitStateGrid(train, prior);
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
    mean: prior.hMin + (prior.hMax - prior.hMin) * 0.25,
    variance: 0.5,
    lastEvidenceAtMs: null
  };
  const incumbent = options.incumbent ?? prior;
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
  const bestBaseline = (Object.entries(baselines) as [Baseline, ValidationMetrics][]).sort(
    (a, b) => a[1].ordinalLogLoss - b[1].ordinalLogLoss
  )[0]!;
  const lossesByDay = new Map<number, number[]>();
  for (const [index, prediction] of predictions.entries()) {
    const day = Math.floor(prediction.atMs / DAY);
    const daily = lossesByDay.get(day) ?? [];
    daily.push(
      orderedLogLoss(prediction.actual, rows[bestBaseline[0]][index]!.probabilities) -
        orderedLogLoss(prediction.actual, prediction.probabilities)
    );
    lossesByDay.set(day, daily);
  }
  const improvements = [...lossesByDay.values()].map(
    (values) => values.reduce((a, b) => a + b, 0) / values.length
  );
  const blockLength = Math.max(2, Math.min(7, Math.floor(improvements.length / 4)));
  const bootstrapImprovement = blockBootstrap(improvements, blockLength, 1000, 20261129);
  const identifiable = checkIdentifiability(
    {
      alpha: fit.parameters.alpha,
      beta: fit.parameters.beta,
      rho: fit.parameters.rho
    },
    fit.evidenceCount
  );
  const stableParameters = (["alpha", "beta", "rho"] as const).every((key) => {
    const mean = fit.parameters[key];
    const sd = fit.posteriorSd[key];
    return mean > 0.01 && mean < 0.99 && mean - 1.96 * sd > 0 && mean + 1.96 * sd < 1;
  });
  const validation = decideModelPromotion({
    candidate,
    baselines: Object.entries(baselines).map(([name, metrics]) => ({ name, metrics })),
    observationCount: sorted.length,
    distinctDays: new Set(sorted.map((row) => new Date(row.atMs).toISOString().slice(0, 10))).size,
    holdoutCount: test.length,
    freeParameters: 3,
    gate: {
      minObservations: 12,
      minDistinctDays: 8,
      minHoldoutObservations: 4,
      maxFreeParameters: 3
    },
    identifiable,
    stableParameters,
    bootstrapImprovement
  });
  return { fit, candidate, baselines, validation, holdoutCount: test.length, window, predictions };
}
