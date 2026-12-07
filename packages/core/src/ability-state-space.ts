import { gradedResponseProbability } from "./ordinal";
import { predictLatentVariance } from "./latent-state-time";

export type AbilityLatentState = {
  mean: number;
  variance: number;
  lastObservationAtMs: number | null;
  /** Time represented by the variance. Older evidence-only inputs use lastObservationAtMs. */
  stateAtMs?: number | null;
};

export type AbilityStateParameters = {
  q: number;
  discrimination: number;
  thresholds: readonly [number, number, number, number];
  calibrated: boolean;
};

export type AbilityLatentUpdate = AbilityLatentState & { calibrated: boolean; stateAtMs: number | null };

const GRID_SIZE = 81;

function logSumExp(values: readonly number[]): number {
  const maximum = Math.max(...values);
  if (!Number.isFinite(maximum)) return maximum;
  return maximum + Math.log(values.reduce((sum, value) => sum + Math.exp(value - maximum), 0));
}

export function updateAbilityLatentState(
  state: AbilityLatentState,
  parameters: AbilityStateParameters,
  observation: { atMs: number; level: 0 | 1 | 2 | 3 | 4 } | null,
  nowMs: number
): AbilityLatentUpdate {
  if (
    !Number.isFinite(state.mean) ||
    !Number.isFinite(state.variance) ||
    state.variance < 0 ||
    (state.lastObservationAtMs !== null && !Number.isFinite(state.lastObservationAtMs)) ||
    (state.stateAtMs != null && !Number.isFinite(state.stateAtMs)) ||
    !Number.isFinite(parameters.q) ||
    parameters.q < 0 ||
    !Number.isFinite(parameters.discrimination) ||
    parameters.discrimination <= 0 ||
    parameters.thresholds.length !== 4 ||
    parameters.thresholds.some(
      (value, index) =>
        !Number.isFinite(value) || (index > 0 && value <= parameters.thresholds[index - 1]!)
    ) ||
    !Number.isFinite(nowMs) ||
    nowMs < 0
  ) {
    throw new RangeError("invalid ability state input");
  }
  if (
    observation !== null &&
    (!Number.isFinite(observation.atMs) ||
      observation.atMs < 0 ||
      !Number.isInteger(observation.level) ||
      observation.level < 0 ||
      observation.level > 4 ||
      observation.atMs > nowMs)
  ) {
    throw new RangeError("invalid ability observation");
  }
  const previousStateAtMs = state.stateAtMs ?? state.lastObservationAtMs;
  if (!parameters.calibrated || observation === null) {
    return {
      mean: state.mean,
      variance: predictLatentVariance(state.variance, parameters.q, previousStateAtMs, nowMs),
      lastObservationAtMs: state.lastObservationAtMs,
      stateAtMs: previousStateAtMs === null ? null : nowMs,
      calibrated: false
    };
  }

  const predictedVariance = predictLatentVariance(
    state.variance,
    parameters.q,
    previousStateAtMs,
    observation.atMs
  );
  const sd = Math.sqrt(Math.max(predictedVariance, 0.0025));
  const grid = Array.from({ length: GRID_SIZE }, (_, index) => -4 + (8 * index) / (GRID_SIZE - 1));
  const logPrior = grid.map((value) => -0.5 * ((value - state.mean) / sd) ** 2);
  const logLike = grid.map((value) =>
    Math.log(
      Math.max(
        gradedResponseProbability(
          observation.level,
          value,
          parameters.discrimination,
          parameters.thresholds
        ),
        1e-300
      )
    )
  );
  const normalizer = logSumExp(logPrior);
  const logWeights = logPrior.map((value, index) => value + logLike[index]! - normalizer);
  const posteriorNormalizer = logSumExp(logWeights);
  const weights = logWeights.map((value) => Math.exp(value - posteriorNormalizer));
  const mean = grid.reduce((sum, value, index) => sum + value * weights[index]!, 0);
  const variance = grid.reduce(
    (sum, value, index) => sum + weights[index]! * (value - mean) ** 2,
    0
  );
  return {
    mean,
    variance: predictLatentVariance(variance, parameters.q, observation.atMs, nowMs),
    lastObservationAtMs: observation.atMs,
    stateAtMs: nowMs,
    calibrated: true
  };
}
