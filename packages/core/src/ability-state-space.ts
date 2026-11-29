import { gradedResponseProbability } from "./ordinal";

export type AbilityLatentState = {
  mean: number;
  variance: number;
  lastObservationAtMs: number | null;
};

export type AbilityStateParameters = {
  q: number;
  discrimination: number;
  thresholds: readonly [number, number, number, number];
  calibrated: boolean;
};

export type AbilityLatentUpdate = AbilityLatentState & { calibrated: boolean };

const DAY = 86_400_000;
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
    !Number.isFinite(parameters.q) ||
    parameters.q < 0 ||
    !Number.isFinite(parameters.discrimination) ||
    parameters.discrimination <= 0 ||
    parameters.thresholds.length !== 4 ||
    parameters.thresholds.some(
      (value, index) =>
        !Number.isFinite(value) || (index > 0 && value <= parameters.thresholds[index - 1]!)
    ) ||
    !Number.isFinite(nowMs)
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
  const elapsedDays =
    state.lastObservationAtMs === null ? 0 : Math.max(0, (nowMs - state.lastObservationAtMs) / DAY);
  const predictedVariance = state.variance + parameters.q * elapsedDays;
  if (!parameters.calibrated || observation === null) {
    return {
      mean: state.mean,
      variance: predictedVariance,
      lastObservationAtMs: observation?.atMs ?? state.lastObservationAtMs,
      calibrated: false
    };
  }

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
  return { mean, variance, lastObservationAtMs: observation.atMs, calibrated: true };
}
