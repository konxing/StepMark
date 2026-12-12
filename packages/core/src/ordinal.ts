export function sigmoid(value: number): number {
  if (!Number.isFinite(value)) throw new RangeError("invalid sigmoid input");
  if (value >= 0) {
    const exp = Math.exp(-value);
    return 1 / (1 + exp);
  }
  const exp = Math.exp(value);
  return exp / (1 + exp);
}

function validateGrm(
  level: number,
  theta: number,
  discrimination: number,
  thresholds: readonly number[]
): void {
  if (!thresholds.length || !Number.isInteger(level) || level < 0 || level > thresholds.length) {
    throw new RangeError("invalid ordinal level");
  }
  if (![theta, discrimination].every(Number.isFinite) || discrimination <= 0) {
    throw new RangeError("invalid GRM location or discrimination");
  }
  if (
    thresholds.some(
      (threshold, index) =>
        !Number.isFinite(threshold) || (index > 0 && threshold <= thresholds[index - 1]!)
    )
  ) {
    throw new RangeError("GRM thresholds must be finite and strictly increasing");
  }
}

/** Probability of an observed category under a graded response model. */
export function gradedResponseProbability(
  level: number,
  theta: number,
  discrimination: number,
  thresholds: readonly number[]
): number {
  validateGrm(level, theta, discrimination, thresholds);
  const above = level === 0 ? 1 : sigmoid(discrimination * (theta - thresholds[level - 1]!));
  if (level === thresholds.length) return above;
  const high = thresholds[level]!;
  const difference = above - sigmoid(discrimination * (theta - high));
  // Keep normal-range results bit-compatible. Switch when cancellation
  // would cost over half of double precision's significant bits.
  if (difference >= Math.sqrt(Number.EPSILON) * above) return difference;
  const below = sigmoid(discrimination * (high - theta));
  if (level === 0) return below;
  // σ(x) - σ(y) = σ(x) σ(-y) (1 - exp(y - x)). Form y-x directly
  // from the gap to retain narrow bands and tails near saturation.
  return above * below * -Math.expm1(discrimination * (thresholds[level - 1]! - high));
}

/** Only rounding error is allowed. Do not infer the missing probability mass. */
export function isOrdinalDistribution(values: unknown, levels?: number): values is number[] {
  if (!Array.isArray(values) || values.length < 2 || (levels !== undefined && levels !== values.length)) return false;
  let total = 0;
  for (const p of values) {
    if (!Number.isFinite(p) || p < 0 || p > 1) return false;
    total += p;
  }
  return Math.abs(total - 1) <= 1e-6;
}

export function orderedLogLoss(actual: number, probabilities: readonly number[]): number {
  if (!Number.isInteger(actual) || actual < 0 || actual >= probabilities.length) {
    throw new RangeError("invalid observed ordinal level");
  }
  if (!isOrdinalDistribution(probabilities)) {
    throw new RangeError("invalid ordinal probabilities");
  }
  return logLossForProbability(probabilities[actual]!);
}

export function logLossForProbability(probability: number): number {
  if (!Number.isFinite(probability) || probability < 0 || probability > 1) throw new RangeError("invalid probability");
  return -Math.log(Math.max(probability, Number.EPSILON));
}

/** Sum-form RPS, matching native-research/src/stats.rs. For five ordered
 * levels the four cumulative errors give a total in [0, 4]. Lower is better. */
export function rankedProbabilityScore(actual: number, probabilities: readonly number[]): number {
  if (!isOrdinalDistribution(probabilities) || !Number.isInteger(actual) || actual < 0 || actual >= probabilities.length)
    throw new RangeError("invalid ordinal forecast");
  let cumulative = 0, score = 0;
  for (let i = 0; i < probabilities.length - 1; i++) {
    cumulative += probabilities[i]!;
    score += (cumulative - Number(actual <= i)) ** 2;
  }
  return score;
}

/** Quadratic weighted kappa for equally ordered integer categories. */
export function weightedKappa(
  actual: readonly number[],
  predicted: readonly number[],
  levels?: number
): number {
  if (actual.length !== predicted.length || actual.length === 0) {
    throw new RangeError("invalid kappa inputs");
  }
  const all = [...actual, ...predicted];
  if (all.some((value) => !Number.isInteger(value) || value < 0)) {
    throw new RangeError("kappa values must be non-negative integers");
  }
  const categoryCount = levels ?? Math.max(...all) + 1;
  if (
    !Number.isInteger(categoryCount) ||
    categoryCount < 2 ||
    all.some((value) => value >= categoryCount)
  ) {
    throw new RangeError("invalid kappa category count");
  }
  const observed = Array.from({ length: categoryCount }, () =>
    Array<number>(categoryCount).fill(0)
  );
  const actualCounts = Array<number>(categoryCount).fill(0);
  const predictedCounts = Array<number>(categoryCount).fill(0);
  for (let index = 0; index < actual.length; index++) {
    const a = actual[index]!;
    const p = predicted[index]!;
    observed[a]![p]! += 1;
    actualCounts[a]! += 1;
    predictedCounts[p]! += 1;
  }
  const n = actual.length;
  let observedDisagreement = 0;
  let expectedDisagreement = 0;
  for (let a = 0; a < categoryCount; a++) {
    for (let p = 0; p < categoryCount; p++) {
      const weight = ((a - p) / (categoryCount - 1)) ** 2;
      observedDisagreement += observed[a]![p]! * weight;
      expectedDisagreement += ((actualCounts[a]! * predictedCounts[p]!) / n) * weight;
    }
  }
  if (expectedDisagreement === 0) return observedDisagreement === 0 ? 1 : 0;
  return 1 - observedDisagreement / expectedDisagreement;
}
