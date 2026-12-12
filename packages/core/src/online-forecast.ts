/**
 * Fixed Share (Herbster & Warmuth, 1998) for one next observation on one
 * comparable series. The caller supplies historical values only, on 0–100.
 * This is a forecast, never a measurement of automaticity or transfer.
 */
export const onlineForecastPolicy = Object.freeze({
  version: "fixed-share-v1", learningRate: 8, share: 0.04,
  slow: 0.1, standard: 0.3, fast: 0.7
} as const);

export function nextObservedForecast(values: readonly number[]) {
  if (values.length === 0) return null;
  if (values.some(value => !Number.isFinite(value) || value < 0 || value > 100)) {
    throw new RangeError("FORECAST_OBSERVATIONS_OUT_OF_RANGE");
  }
  const policy = onlineForecastPolicy;
  const rates = [policy.slow, policy.standard, policy.fast];
  const smoothed = rates.map(() => values[0]!);
  const count = rates.length + 2;
  let weights = Array<number>(count).fill(1 / count);
  let last = values[0]!;
  let median = last;
  for (let i = 1; i < values.length; i++) {
    const actual = values[i]!;
    // Loss is charged to yesterday's predictions before assimilating today.
    const predictions = [last, median, ...smoothed];
    const masses = predictions.map((prediction, j) =>
      weights[j]! * Math.exp(-policy.learningRate * ((prediction - actual) / 100) ** 2));
    const total = masses.reduce((a, b) => a + b, 0);
    // Redistribute a fixed share to the other experts, so no rate is
    // permanently locked out after a long stable period.
    weights = masses.map(mass => ((1 - policy.share) * mass +
      policy.share * (total - mass) / (count - 1)) / total);
    for (const [j, rate] of rates.entries()) smoothed[j] = smoothed[j]! + rate * (actual - smoothed[j]!);
    last = actual;
    const recent = values.slice(Math.max(0, i - 2), i + 1).sort((a, b) => a - b);
    median = recent.length === 2 ? (recent[0]! + recent[1]!) / 2 : recent[1]!;
  }
  const combined = [last, median, ...smoothed].reduce((sum, prediction, i) => sum + prediction * weights[i]!, 0);
  return { last, median, slow: smoothed[0]!, standard: smoothed[1]!, fast: smoothed[2]!,
    combined: Math.max(0, Math.min(100, combined)) };
}
