import { gradedResponseProbability, orderedLogLoss } from "./ordinal";
import {
  fitHabitStateGrid,
  chronologicalHabitRatings,
  supportedHabitRates,
  assimilateHabitRating,
  forecastHabitRating,
  type HabitStateFit,
  type HabitRateKey,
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

type StandardBaseline = "last" | "median" | "mean" | "ewma" | "incumbent";
export type Baseline = StandardBaseline | "math";
export type HabitRateProposal = Partial<Record<HabitRateKey, number>>;

// v4 changed candidate semantics: at least 8 fresh holdout days, AI proposals only
// when they differ from the incumbent, and a math baseline recorded alongside AI fits.
export const PERSONAL_HABIT_FIT_VERSION = "sparse-ordinal-v4";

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
  source: "ai" | "math";
  candidateKeys: HabitRateKey[];
  parameters: HabitStateParameters;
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
  /**
   * Per-day forecasts of every comparison baseline on the exact same holdout
   * days, so same-window competition never has to guess the target days.
   */
  baselinePredictions?: Partial<
    Record<Baseline, { atMs: number; actual: number; probabilities: number[] }[]>
  >;
};

function splitHabitObservations(
  observations: readonly HabitStateObservation[],
  testedThrough: number | null | undefined
) {
  if (observations.length > 500) throw new RangeError("too many observations");
  const sorted = chronologicalHabitRatings(observations.filter((row) => row.level !== undefined));
  const firstTestDay =
    sorted.length > 1 ? Math.floor(sorted[Math.floor(sorted.length * 0.7)]!.atMs / DAY) : Infinity;
  const testedDay = testedThrough == null ? -Infinity : Math.floor(testedThrough / DAY);
  const testStart = Math.max(firstTestDay, testedDay + 1) * DAY;
  const train = sorted.filter((row) => row.atMs < testStart);
  return { train, test: sorted.slice(train.length) };
}

/** Timestamp-only cutoff for deciding which previously fitted priors were available. */
export function personalHabitTrainingThrough(
  observations: readonly HabitStateObservation[],
  testedThrough?: number | null
): number | null {
  return splitHabitObservations(observations, testedThrough).train.at(-1)?.atMs ?? null;
}

export function preparePersonalHabitFit(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  options: {
    incumbent?: HabitStateParameters;
    testedThrough?: number | null;
    fitOptions?: { fineGrid?: boolean };
  } = {}
) {
  // Keep an entire UTC day on one side and reserve untouched dates for the next fit.
  const { train, test } = splitHabitObservations(observations, options.testedThrough);
  const window = {
    trainFrom: train[0]?.atMs ?? null,
    trainThrough: train.at(-1)?.atMs ?? null,
    testFrom: test[0]?.atMs ?? null,
    testThrough: test.at(-1)?.atMs ?? null
  };
  const incumbent = options.incumbent ?? prior;
  const fit = fitHabitStateGrid(train, prior, incumbent, options.fitOptions);
  const canPropose = fit.fitted && new Set(test.map((row) => Math.floor(row.atMs / DAY))).size >= 8;
  return {
    canPropose,
    trainingSummary: () => buildTrainingSummary(train, fit, incumbent),
    evaluate: (proposal?: HabitRateProposal) =>
      evaluatePreparedFit(train, test, prior, incumbent, fit, window, proposal)
  };
}

export function fitPersonalHabitModel(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  options: { incumbent?: HabitStateParameters; testedThrough?: number | null } = {}
): PersonalHabitFit {
  return preparePersonalHabitFit(observations, prior, options).evaluate();
}

function buildTrainingSummary(
  train: readonly HabitStateObservation[],
  fit: HabitStateFit,
  incumbent: HabitStateParameters
) {
  const transitions = { alpha: "reinforcement", beta: "decline", rho: "recovery" } as const;
  const ratingCounts = [0, 0, 0, 0, 0];
  for (const row of train) ratingCounts[row.level!]!++;
  return {
    observationDays: fit.distinctDays,
    ratingCounts,
    rates: fit.fittedKeys.map((key) => {
      const dailyChanges = new Map<number, number>();
      let nextDayRating: HabitStateObservation | undefined;
      for (let index = train.length - 1; index >= 0; index--) {
        const row = train[index]!;
        const day = Math.floor(row.atMs / DAY);
        const next = train[index + 1];
        if (next && Math.floor(next.atMs / DAY) > day) nextDayRating = next;
        if (nextDayRating && row.transition === transitions[key] && !dailyChanges.has(day)) {
          dailyChanges.set(day, nextDayRating.level! - row.level!);
        }
      }
      const changes = [...dailyChanges.values()];
      return {
        key,
        transition: transitions[key],
        current: incumbent[key],
        math: fit.parameters[key],
        comparableNextRatings: changes.length,
        meanNextChange: changes.length ? Number(meanLoss(changes).toFixed(2)) : null
      };
    })
  };
}

export type HabitTrainingSummary = ReturnType<typeof buildTrainingSummary>;

function evaluatePreparedFit(
  train: readonly HabitStateObservation[],
  test: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  incumbent: HabitStateParameters,
  fit: HabitStateFit,
  window: PersonalHabitFit["window"],
  proposal?: HabitRateProposal
): PersonalHabitFit {
  const proposedKeys = Object.keys(proposal ?? {}) as HabitRateKey[];
  if (
    proposedKeys.some(
      (key) =>
        !fit.fittedKeys.includes(key) ||
        !Number.isFinite(proposal?.[key]) ||
        proposal![key]! < 0.02 ||
        proposal![key]! > 0.35 ||
        Math.abs(proposal![key]! - fit.parameters[key]) > 0.1
    )
  ) {
    throw new RangeError("invalid AI habit rate proposal");
  }
  const candidateKeys = proposedKeys.filter(
    (key) => Math.abs(proposal![key]! - incumbent[key]) >= 0.005
  );
  const mathKeys = fit.fittedKeys.filter(
    (key) => Math.abs(fit.parameters[key] - incumbent[key]) >= 0.005
  );
  const mathParameters = { ...incumbent };
  for (const key of mathKeys) mathParameters[key] = fit.parameters[key];
  const source = candidateKeys.length ? "ai" : "math";
  const parameters = source === "ai" ? { ...incumbent } : mathParameters;
  for (const key of candidateKeys) parameters[key] = proposal![key]!;
  const comparisonKeys = source === "ai" ? candidateKeys : mathKeys;
  if (comparisonKeys.length === 0 || test.length === 0) {
    return {
      fit,
      source,
      candidateKeys: comparisonKeys,
      parameters,
      candidate: null,
      baselines: { last: null, median: null, mean: null, ewma: null, incumbent: null, math: null },
      validation: {
        decision: "INCONCLUSIVE",
        reason:
          test.length === 0
            ? "no_unused_holdout"
            : fit.fitted
              ? "no_material_parameter_change"
              : fit.reason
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
  let mathState = state;
  for (const row of train) {
    state = assimilateHabitRating(state, parameters, row).state;
    incumbentState = assimilateHabitRating(incumbentState, incumbent, row).state;
    if (source === "ai") mathState = assimilateHabitRating(mathState, mathParameters, row).state;
  }
  const history = train.map((row) => row.level!);
  let smoothed = history.reduce<number>((last, value) => 0.35 * value + 0.65 * last, history[0]!);
  const rows: Record<
    StandardBaseline,
    { atMs: number; actual: number; probabilities: number[] }[]
  > = {
    last: [],
    median: [],
    mean: [],
    ewma: [],
    incumbent: []
  };
  const mathPredictions: { atMs: number; actual: number; probabilities: number[] }[] = [];
  const predictions: PersonalHabitFit["predictions"] = [];

  for (const row of test) {
    const actual = row.level!;
    const atMs = row.atMs;
    const center = (prior.hMax + prior.hMin) / 2;
    rows.last.push({ atMs, actual, probabilities: probabilities(history.at(-1)! - center, prior) });
    rows.median.push({
      atMs,
      actual,
      probabilities: probabilities(median(history) - center, prior)
    });
    const mean = history.reduce<number>((sum, value) => sum + value, 0) / history.length;
    rows.mean.push({ atMs, actual, probabilities: probabilities(mean - center, prior) });
    rows.ewma.push({ atMs, actual, probabilities: probabilities(smoothed - center, prior) });
    rows.incumbent.push({
      atMs,
      actual,
      probabilities: forecastHabitRating(incumbentState, incumbent, row.atMs)
    });
    predictions.push({
      atMs,
      actual,
      probabilities: forecastHabitRating(state, parameters, row.atMs)
    });
    if (source === "ai") {
      mathPredictions.push({
        atMs,
        actual,
        probabilities: forecastHabitRating(mathState, mathParameters, row.atMs)
      });
      mathState = assimilateHabitRating(mathState, mathParameters, row).state;
    }
    state = assimilateHabitRating(state, parameters, row).state;
    incumbentState = assimilateHabitRating(incumbentState, incumbent, row).state;
    history.push(actual);
    smoothed = 0.35 * actual + 0.65 * smoothed;
  }

  const candidate = evaluateOrdinalForecast(predictions);
  const baselines: Record<Baseline, ValidationMetrics | null> = {
    last: evaluateOrdinalForecast(rows.last),
    median: evaluateOrdinalForecast(rows.median),
    mean: evaluateOrdinalForecast(rows.mean),
    ewma: evaluateOrdinalForecast(rows.ewma),
    incumbent: evaluateOrdinalForecast(rows.incumbent),
    math: mathPredictions.length ? evaluateOrdinalForecast(mathPredictions) : null
  };
  // Each UTC day has equal weight both in point comparisons and paired intervals.
  const candidateDays = dailyLosses(predictions, test);
  candidate.ordinalLogLoss = meanLoss(candidateDays);
  const blockLength = Math.max(2, Math.min(7, Math.floor(candidateDays.length / 4)));
  let weakestInterval: { low: number; high: number } | null = null;
  const scoredBaselines: { name: Baseline; metrics: ValidationMetrics }[] = [];
  for (const name of Object.keys(baselines) as Baseline[]) {
    const metrics = baselines[name];
    if (!metrics) continue;
    const baselineDays = dailyLosses(name === "math" ? mathPredictions : rows[name], test);
    metrics.ordinalLogLoss = meanLoss(baselineDays);
    scoredBaselines.push({ name, metrics });
    const improvements = baselineDays.map((loss, index) => loss - candidateDays[index]!);
    const interval = blockBootstrap(improvements, blockLength, 1000, 20261129);
    if (interval && (!weakestInterval || interval.low < weakestInterval.low))
      weakestInterval = interval;
  }
  const identifiable = checkIdentifiability(
    Object.fromEntries(comparisonKeys.map((key) => [key, parameters[key]])),
    fit.evidenceCount
  );
  const stableParameters = comparisonKeys.every((key) => {
    const mean = parameters[key];
    const sd = fit.posteriorSd[key]!;
    return mean > 0.01 && mean < 0.99 && mean - 1.96 * sd > 0 && mean + 1.96 * sd < 1;
  });
  const testedRates = supportedHabitRates(test, 1);
  const validation = comparisonKeys.every((key) => testedRates.includes(key))
    ? decideModelPromotion({
        candidate,
        baselines: scoredBaselines,
        observationCount: train.length + test.length,
        distinctDays: fit.distinctDays + candidateDays.length,
        holdoutCount: test.length,
        freeParameters: comparisonKeys.length,
        gate: {
          minObservations: 12,
          minDistinctDays: 8,
          minHoldoutObservations: 8,
          maxFreeParameters: 3
        },
        identifiable,
        stableParameters,
        bootstrapImprovement: weakestInterval
      })
    : { decision: "INCONCLUSIVE" as const, reason: "missing_later_holdout_for_fitted_transition" };
  return {
    fit,
    source,
    candidateKeys: comparisonKeys,
    parameters,
    candidate,
    baselines,
    validation,
    holdoutCount: test.length,
    window,
    predictions,
    baselinePredictions: mathPredictions.length
      ? {
          last: rows.last,
          median: rows.median,
          mean: rows.mean,
          ewma: rows.ewma,
          incumbent: rows.incumbent,
          math: mathPredictions
        }
      : {
          last: rows.last,
          median: rows.median,
          mean: rows.mean,
          ewma: rows.ewma,
          incumbent: rows.incumbent
        }
  };
}
