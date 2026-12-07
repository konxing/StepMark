import { gradedResponseProbability } from "./ordinal";
import { predictLatentVariance } from "./latent-state-time";

export type HabitLatentState = {
  mean: number;
  variance: number;
  lastEvidenceAtMs: number | null;
  /** Time represented by the variance. Older evidence-only inputs use lastEvidenceAtMs. */
  stateAtMs?: number | null;
};

type TimedHabitState = HabitLatentState & { stateAtMs: number | null };

export type HabitTransition = "none" | "reinforcement" | "decline" | "recovery";
const transitionByRate = { alpha: "reinforcement", beta: "decline", rho: "recovery" } as const;
export type HabitRateKey = keyof typeof transitionByRate;
const rateKeys = Object.keys(transitionByRate) as HabitRateKey[];

export type HabitStateParameters = {
  alpha: number;
  beta: number;
  rho: number;
  hMax: number;
  hMin: number;
  q: number;
  discrimination: number;
  thresholds: readonly [number, number, number, number];
};

export type HabitStateObservation = {
  atMs: number;
  level?: 0 | 1 | 2 | 3 | 4;
  transition: HabitTransition;
};

const DAY = 86_400_000;
const GRID_SIZE = 81;

// The grid depends only on (hMin, hMax); the fit loop rebuilds it thousands of
// times per call otherwise (fine grid at 500 observations ≈ 10^8 allocations).
let stateGridCache: { hMin: number; hMax: number; values: readonly number[] } | null = null;
function stateGridValues(hMin: number, hMax: number): readonly number[] {
  if (stateGridCache && stateGridCache.hMin === hMin && stateGridCache.hMax === hMax)
    return stateGridCache.values;
  const values = Object.freeze(
    Array.from(
      { length: GRID_SIZE },
      (_, index) => hMin + ((hMax - hMin) * index) / (GRID_SIZE - 1)
    )
  );
  stateGridCache = { hMin, hMax, values };
  return values;
}

// Per-level log-likelihood over the grid depends only on the fixed shape
// parameters, not on the changing latent mean, so one vector per level is
// reused across every candidate-rate combination in a fit. Values are produced
// by the original expression, preserving bit-identical output.
const GRM_CACHE_LIMIT = 16;
let grmCache = new Map<string, readonly Float64Array[]>();
function grmLogLikelihoods(parameters: HabitStateParameters): readonly Float64Array[] {
  const key = [
    parameters.hMin,
    parameters.hMax,
    parameters.discrimination,
    ...parameters.thresholds
  ].join("|");
  const cached = grmCache.get(key);
  if (cached) return cached;
  const grid = stateGridValues(parameters.hMin, parameters.hMax);
  const center = (parameters.hMin + parameters.hMax) / 2;
  const vectors = ([0, 1, 2, 3, 4] as const).map((level) =>
    Float64Array.from(grid, (value) =>
      Math.log(
        Math.max(
          gradedResponseProbability(
            level,
            value - center,
            parameters.discrimination,
            parameters.thresholds
          ),
          1e-300
        )
      )
    )
  );
  if (grmCache.size >= GRM_CACHE_LIMIT) grmCache = new Map();
  grmCache.set(key, vectors);
  return vectors;
}

function validateParameters(parameters: HabitStateParameters): void {
  const rates = [parameters.alpha, parameters.beta, parameters.rho];
  if (
    !rates.every((value) => Number.isFinite(value) && value >= 0 && value <= 1) ||
    !Number.isFinite(parameters.hMin) ||
    !Number.isFinite(parameters.hMax) ||
    parameters.hMin < 0 ||
    parameters.hMax > 4 ||
    parameters.hMin >= parameters.hMax ||
    !Number.isFinite(parameters.q) ||
    parameters.q < 0 ||
    !Number.isFinite(parameters.discrimination) ||
    parameters.discrimination <= 0 ||
    parameters.thresholds.length !== 4 ||
    parameters.thresholds.some(
      (value, index) =>
        !Number.isFinite(value) || (index > 0 && value <= parameters.thresholds[index - 1]!)
    )
  ) {
    throw new RangeError("invalid habit state parameters");
  }
}

function validateState(state: HabitLatentState): void {
  if (
    !Number.isFinite(state.mean) ||
    !Number.isFinite(state.variance) ||
    state.variance < 0 ||
    (state.lastEvidenceAtMs !== null && !Number.isFinite(state.lastEvidenceAtMs)) ||
    (state.stateAtMs != null && !Number.isFinite(state.stateAtMs))
  ) {
    throw new RangeError("invalid habit latent state");
  }
}

function logSumExp(values: readonly number[]): number {
  const maximum = Math.max(...values);
  if (!Number.isFinite(maximum)) return maximum;
  return maximum + Math.log(values.reduce((sum, value) => sum + Math.exp(value - maximum), 0));
}

function stepHabitState(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  observation: HabitStateObservation,
  targetAtMs: number
): { state: TimedHabitState; logLikelihood: number } {
  validateParameters(parameters);
  validateState(state);
  if (
    !Number.isFinite(observation.atMs) ||
    observation.atMs < 0 ||
    !["none", "reinforcement", "decline", "recovery"].includes(observation.transition) ||
    (observation.level !== undefined &&
      (!Number.isInteger(observation.level) || observation.level < 0 || observation.level > 4))
  ) {
    throw new RangeError("invalid habit observation");
  }
  const previousStateAtMs = state.stateAtMs ?? state.lastEvidenceAtMs;
  const variance = predictLatentVariance(state.variance, parameters.q, previousStateAtMs, targetAtMs);
  const hasObservation = observation.level !== undefined;
  const hasEvidence = hasObservation || observation.transition !== "none";
  const lastEvidenceAtMs = hasEvidence ? observation.atMs : state.lastEvidenceAtMs;
  const stateAtMs = hasEvidence || previousStateAtMs !== null ? targetAtMs : null;
  let mean = state.mean;
  if (observation.transition === "reinforcement") {
    mean += parameters.alpha * (parameters.hMax - mean);
  } else if (observation.transition === "decline") {
    mean -= parameters.beta * (mean - parameters.hMin);
  } else if (observation.transition === "recovery") {
    mean += parameters.rho * (parameters.hMax - mean);
  }
  if (hasEvidence) mean = Math.min(parameters.hMax, Math.max(parameters.hMin, mean));

  if (!hasObservation) {
    return { state: { mean, variance, lastEvidenceAtMs, stateAtMs }, logLikelihood: 0 };
  }

  const sd = Math.sqrt(Math.max(variance, 0.0025));
  const grid = stateGridValues(parameters.hMin, parameters.hMax);
  const logPrior = grid.map((value) => -0.5 * ((value - mean) / sd) ** 2);
  const logLike = grmLogLikelihoods(parameters)[observation.level!]!;
  const logNormalizer = logSumExp(logPrior);
  const logWeights = logPrior.map((value, index) => value + logLike[index]! - logNormalizer);
  const posteriorNormalizer = logSumExp(logWeights);
  const weights = logWeights.map((value) => Math.exp(value - posteriorNormalizer));
  const posteriorMean = grid.reduce((sum, value, index) => sum + value * weights[index]!, 0);
  const posteriorVariance = grid.reduce(
    (sum, value, index) => sum + weights[index]! * (value - posteriorMean) ** 2,
    0
  );
  return {
    state: { mean: posteriorMean, variance: posteriorVariance, lastEvidenceAtMs, stateAtMs },
    logLikelihood: posteriorNormalizer
  };
}

export function updateHabitLatentState(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  event: HabitStateObservation,
  nowMs: number
): TimedHabitState {
  if (!Number.isFinite(nowMs) || nowMs < event.atMs) throw new RangeError("invalid update time");
  const hasEvidence = event.level !== undefined || event.transition !== "none";
  const updated = stepHabitState(state, parameters, event, hasEvidence ? event.atMs : nowMs).state;
  if (!hasEvidence || event.atMs === nowMs) return updated;
  return {
    ...updated,
    variance: predictLatentVariance(updated.variance, parameters.q, event.atMs, nowMs),
    stateAtMs: nowMs
  };
}

// A transition inferred from today's rating is available only after scoring that rating.
export function assimilateHabitRating(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  row: HabitStateObservation
): { state: TimedHabitState; logLikelihood: number } {
  const observation = stepHabitState(state, parameters, { ...row, transition: "none" }, row.atMs);
  const next = stepHabitState(
    observation.state,
    parameters,
    { atMs: row.atMs, transition: row.transition },
    row.atMs
  );
  return { state: next.state, logLikelihood: observation.logLikelihood };
}

export function forecastHabitRating(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  atMs: number
): number[] {
  return ([0, 1, 2, 3, 4] as const).map((level) =>
    Math.exp(
      stepHabitState(state, parameters, { atMs, transition: "none", level }, atMs).logLikelihood
    )
  );
}

export type HabitStateFit = {
  fitted: boolean;
  reason: string;
  parameters: HabitStateParameters;
  fittedKeys: HabitRateKey[];
  posteriorSd: Partial<Record<HabitRateKey, number>>;
  evidenceCount: number;
  distinctDays: number;
};

// Repeated notes on one day add only one opportunity to observe a rate.
// A transition on the final day has no strictly later day's rating to predict.
export function supportedHabitRates(
  sorted: readonly HabitStateObservation[],
  minDays: number
): HabitRateKey[] {
  const finalDay = Math.floor((sorted.at(-1)?.atMs ?? 0) / DAY);
  return rateKeys.filter((key) => {
    const days = new Set(
      sorted
        .filter((row) => row.level !== undefined && row.transition === transitionByRate[key])
        .map((row) => Math.floor(row.atMs / DAY))
        .filter((day) => day < finalDay)
    );
    return days.size >= minDays;
  });
}

// At a shared evidence time there is no ordering to predict. Collapse duplicate ratings
// and omit a conflicting group until its order or rating is clarified.
export function chronologicalHabitRatings<
  T extends { atMs: number; level?: number | null; transition?: HabitTransition }
>(rows: readonly T[]): T[] {
  const sorted = [...rows].sort((a, b) => a.atMs - b.atMs);
  const result: T[] = [];
  for (let start = 0; start < sorted.length; ) {
    const first = sorted[start]!;
    let end = start + 1;
    let agrees = true;
    while (end < sorted.length && sorted[end]!.atMs === first.atMs) {
      if (sorted[end]!.level !== first.level || sorted[end]!.transition !== first.transition)
        agrees = false;
      end++;
    }
    if (agrees) result.push(first);
    start = end;
  }
  return result;
}

export function fitHabitStateGrid(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  incumbent: HabitStateParameters = prior,
  options: { fineGrid?: boolean } = {}
): HabitStateFit {
  validateParameters(prior);
  validateParameters(incumbent);
  if (observations.length > 500) throw new RangeError("too many observations");
  // Validate before any date arithmetic: NaN/Infinity timestamps and out-of-range
  // levels otherwise surface as TypeError or silently fall back.
  for (const row of observations) {
    if (
      !row ||
      !Number.isFinite(row.atMs) ||
      row.atMs < 0 ||
      !["none", "reinforcement", "decline", "recovery"].includes(row.transition) ||
      (row.level !== undefined &&
        (!Number.isInteger(row.level) || row.level < 0 || row.level > 4))
    )
      throw new RangeError("invalid habit observation");
  }
  const sorted = chronologicalHabitRatings(observations);
  const distinctDays = new Set(sorted.map((row) => new Date(row.atMs).toISOString().slice(0, 10)))
    .size;
  const fittedKeys = supportedHabitRates(sorted, 2);
  const fallback: HabitStateFit = {
    fitted: false,
    reason: "insufficient_or_unidentifiable_evidence",
    parameters: incumbent,
    fittedKeys: [],
    posteriorSd: {},
    evidenceCount: sorted.length,
    distinctDays
  };
  if (
    sorted.length < 12 ||
    distinctDays < 8 ||
    fittedKeys.length === 0 ||
    sorted.some((row) => row.level === undefined)
  )
    return fallback;

  const candidates: { parameters: HabitStateParameters; score: number }[] = [];
  const countsByDay = new Map<number, number>();
  for (const row of sorted) {
    const day = Math.floor(row.atMs / DAY);
    countsByDay.set(day, (countsByDay.get(day) ?? 0) + 1);
  }
  const grid = (key: HabitRateKey) => {
    if (!fittedKeys.includes(key)) return [{ value: incumbent[key], logWidth: 0 }];
    const base = [...new Set([0.02, 0.05, 0.1, 0.2, 0.35, prior[key], incumbent[key]])]
      .filter((value) => value > 0 && value < 1)
      .sort((a, b) => a - b);
    // AI-requested fine search: add deterministic midpoints between coarse values.
    const midpoints = options.fineGrid
      ? base
          .slice(0, -1)
          .map((value, index) => Number(((value + base[index + 1]!) / 2).toFixed(3)))
          .filter((value) => value > base[0]! && value < base.at(-1)!)
      : [];
    const values = midpoints.length
      ? [...new Set([...base, ...midpoints])].sort((a, b) => a - b)
      : base;
    // A grid point represents the cell bounded by adjacent midpoints.
    return values.map((value, index) => {
      const left = values[index - 1] ?? value;
      const right = values[index + 1] ?? value;
      return { value, logWidth: Math.log((right - left) / 2) };
    });
  };
  const logit = (rate: number) => {
    const bounded = Math.min(0.98, Math.max(0.02, rate));
    return Math.log(bounded / (1 - bounded));
  };
  const [alphas, betas, rhos] = [grid("alpha"), grid("beta"), grid("rho")];
  for (const alpha of alphas) {
    for (const beta of betas) {
      for (const rho of rhos) {
        const parameters = { ...incumbent, alpha: alpha.value, beta: beta.value, rho: rho.value };
        let state: HabitLatentState = {
          mean: parameters.hMin + (parameters.hMax - parameters.hMin) * 0.25,
          variance: 0.5,
          lastEvidenceAtMs: null
        };
        // Weak prior pulls sparse personal estimates toward the shared rate.
        // Treat each observation day as one unit of fitting evidence.
        let score = fittedKeys.reduce(
          (sum, key) => sum - 0.5 * ((logit(parameters[key]) - logit(prior[key])) / 1.25) ** 2,
          alpha.logWidth + beta.logWidth + rho.logWidth
        );
        for (const row of sorted) {
          const step = assimilateHabitRating(state, parameters, row);
          state = step.state;
          score += step.logLikelihood / countsByDay.get(Math.floor(row.atMs / DAY))!;
        }
        candidates.push({ parameters, score });
      }
    }
  }
  const maximum = Math.max(...candidates.map((candidate) => candidate.score));
  const weights = candidates.map((candidate) => Math.exp(candidate.score - maximum));
  const total = weights.reduce((sum, value) => sum + value, 0);
  const posteriorMean = (key: "alpha" | "beta" | "rho") =>
    candidates.reduce(
      (sum, candidate, index) => sum + candidate.parameters[key] * weights[index]!,
      0
    ) / total;
  const posteriorSd = (key: "alpha" | "beta" | "rho") => {
    const mean = posteriorMean(key);
    return Math.sqrt(
      candidates.reduce(
        (sum, candidate, index) => sum + weights[index]! * (candidate.parameters[key] - mean) ** 2,
        0
      ) / total
    );
  };
  const parameters = { ...incumbent };
  const uncertainties: HabitStateFit["posteriorSd"] = {};
  for (const key of fittedKeys) {
    parameters[key] = posteriorMean(key);
    uncertainties[key] = posteriorSd(key);
  }
  return {
    fitted: true,
    reason: "grid_posterior_estimated",
    parameters,
    fittedKeys,
    posteriorSd: uncertainties,
    evidenceCount: sorted.length,
    distinctDays
  };
}

const FORWARD_DAY_MS = 86_400_000;

export type HabitForwardForecast = {
  targetAtMs: number;
  distribution: number[];
  expectedLevel: number;
};

/**
 * Forward forecast for the next unobserved UTC day. Only observations at or
 * before `nowMs` train the state; the initial state matches the personal fitter
 * prior so the forecast stays on the same scale as the fitted model.
 */
export function forecastHabitNextDay(
  observations: readonly HabitStateObservation[],
  parameters: HabitStateParameters,
  issuedAtMs: number
): HabitForwardForecast | null {
  if (!Number.isFinite(issuedAtMs)) throw new RangeError("invalid forecast time");
  const usable = [...observations]
    .filter((row) => Number.isFinite(row.atMs) && row.level !== undefined && row.atMs <= issuedAtMs)
    .sort((a, b) => a.atMs - b.atMs);
  if (!usable.length) return null;
  let state: HabitLatentState = {
    mean: parameters.hMin + (parameters.hMax - parameters.hMin) * 0.25,
    variance: 0.5,
    lastEvidenceAtMs: null
  };
  for (const row of usable) state = assimilateHabitRating(state, parameters, row).state;
  const targetAtMs = (Math.floor(issuedAtMs / FORWARD_DAY_MS) + 1) * FORWARD_DAY_MS;
  if (!(issuedAtMs < targetAtMs)) throw new RangeError("invalid forecast target");
  const raw = forecastHabitRating(state, parameters, targetAtMs);
  const total = raw.reduce((sum, value) => sum + value, 0);
  if (!Number.isFinite(total) || total <= 0 || raw.some((value) => !Number.isFinite(value)))
    throw new RangeError("invalid forecast distribution");
  const distribution = raw.map((value) => value / total);
  const expectedLevel = distribution.reduce((sum, value, level) => sum + value * level, 0);
  return { targetAtMs, distribution, expectedLevel };
}
