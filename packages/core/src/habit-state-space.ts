import { gradedResponseProbability } from "./ordinal";

export type HabitLatentState = {
  mean: number;
  variance: number;
  lastEvidenceAtMs: number | null;
};

export type HabitTransition = "none" | "reinforcement" | "decline" | "recovery";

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
    (state.lastEvidenceAtMs !== null && !Number.isFinite(state.lastEvidenceAtMs))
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
  nowMs: number
): { state: HabitLatentState; logLikelihood: number } {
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
  const elapsedDays =
    state.lastEvidenceAtMs === null ? 0 : Math.max(0, (nowMs - state.lastEvidenceAtMs) / DAY);
  let mean = state.mean;
  if (observation.transition === "reinforcement") {
    mean += parameters.alpha * (parameters.hMax - mean);
  } else if (observation.transition === "decline") {
    mean -= parameters.beta * (mean - parameters.hMin);
  } else if (observation.transition === "recovery") {
    mean += parameters.rho * (parameters.hMax - mean);
  }
  mean = Math.min(parameters.hMax, Math.max(parameters.hMin, mean));
  const variance = state.variance + parameters.q * elapsedDays;
  const hasObservation = observation.level !== undefined;
  const lastEvidenceAtMs =
    hasObservation || observation.transition !== "none" ? observation.atMs : state.lastEvidenceAtMs;

  if (!hasObservation) {
    return { state: { mean, variance, lastEvidenceAtMs }, logLikelihood: 0 };
  }

  const sd = Math.sqrt(Math.max(variance, 0.0025));
  const grid = Array.from(
    { length: GRID_SIZE },
    (_, index) => parameters.hMin + ((parameters.hMax - parameters.hMin) * index) / (GRID_SIZE - 1)
  );
  const logPrior = grid.map((value) => -0.5 * ((value - mean) / sd) ** 2);
  const logLike = grid.map((value) =>
    Math.log(
      Math.max(
        gradedResponseProbability(
          observation.level!,
          value - (parameters.hMin + parameters.hMax) / 2,
          parameters.discrimination,
          parameters.thresholds
        ),
        1e-300
      )
    )
  );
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
    state: { mean: posteriorMean, variance: posteriorVariance, lastEvidenceAtMs },
    logLikelihood: posteriorNormalizer
  };
}

export function updateHabitLatentState(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  event: { atMs: number; transition: HabitTransition; level?: 0 | 1 | 2 | 3 | 4 },
  nowMs: number
): HabitLatentState {
  if (!Number.isFinite(nowMs) || nowMs < event.atMs) throw new RangeError("invalid update time");
  return stepHabitState(state, parameters, event, nowMs).state;
}

// A transition inferred from today's rating is available only after scoring that rating.
export function assimilateHabitRating(
  state: HabitLatentState,
  parameters: HabitStateParameters,
  row: HabitStateObservation
): { state: HabitLatentState; logLikelihood: number } {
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
  posteriorSd: { alpha: number; beta: number; rho: number };
  evidenceCount: number;
  distinctDays: number;
};

export function fitHabitStateGrid(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters
): HabitStateFit {
  validateParameters(prior);
  if (observations.length > 500) throw new RangeError("too many observations");
  const sorted = [...observations].sort((a, b) => a.atMs - b.atMs);
  const distinctDays = new Set(sorted.map((row) => new Date(row.atMs).toISOString().slice(0, 10)))
    .size;
  const informativeTransitions = sorted.slice(0, -1).map((row) => row.transition);
  const fallback: HabitStateFit = {
    fitted: false,
    reason: "insufficient_or_unidentifiable_evidence",
    parameters: prior,
    posteriorSd: { alpha: 1, beta: 1, rho: 1 },
    evidenceCount: sorted.length,
    distinctDays
  };
  if (
    sorted.length < 12 ||
    distinctDays < 8 ||
    !["reinforcement", "decline", "recovery"].every(
      (kind) => informativeTransitions.filter((transition) => transition === kind).length >= 2
    ) ||
    sorted.some((row) => row.level === undefined)
  )
    return fallback;

  const rateGrid = [...new Set([0.02, 0.05, 0.1, 0.2, prior.alpha, prior.beta, prior.rho])]
    .filter((value) => value > 0 && value < 1)
    .sort((a, b) => a - b);
  const candidates: { parameters: HabitStateParameters; score: number }[] = [];
  for (const alpha of rateGrid) {
    for (const beta of rateGrid) {
      for (const rho of rateGrid) {
        const parameters = { ...prior, alpha, beta, rho };
        let state: HabitLatentState = {
          mean: prior.hMin + (prior.hMax - prior.hMin) * 0.25,
          variance: 0.5,
          lastEvidenceAtMs: null
        };
        let score = 0;
        for (let index = 0; index < sorted.length; index++) {
          const row = sorted[index]!;
          const step = assimilateHabitRating(state, parameters, row);
          state = step.state;
          score += step.logLikelihood;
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
  return {
    fitted: true,
    reason: "grid_posterior_estimated",
    parameters: {
      ...prior,
      alpha: posteriorMean("alpha"),
      beta: posteriorMean("beta"),
      rho: posteriorMean("rho")
    },
    posteriorSd: {
      alpha: posteriorSd("alpha"),
      beta: posteriorSd("beta"),
      rho: posteriorSd("rho")
    },
    evidenceCount: sorted.length,
    distinctDays
  };
}
