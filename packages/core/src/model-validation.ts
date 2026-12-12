import { trainingPrefix70 } from "./training-prefix.ts";
import { orderedLogLoss, weightedKappa } from "./ordinal";

export type ValidationGate = {
  minObservations: number;
  minDistinctDays: number;
  minHoldoutDays: number;
  maxFreeParameters: number;
};

export type ValidationMetrics = {
  ordinalLogLoss: number;
  mae: number;
  rmse: number;
  weightedKappa: number | null;
  intervalCoverage: number | null;
  intervalWidth: number | null;
};

export const VALIDATION_DAY_MS = 86_400_000;

export function dailyMeans(rows: readonly { atMs: number }[], values: readonly number[]): number[] {
  const days = new Map<number, { sum: number; count: number }>();
  for (const [index, row] of rows.entries()) {
    const day = Math.floor(row.atMs / VALIDATION_DAY_MS);
    const group = days.get(day) ?? { sum: 0, count: 0 };
    group.sum += values[index]!;
    group.count++;
    days.set(day, group);
  }
  return [...days.values()].map(({ sum, count }) => sum / count);
}

export function splitTimeSeries<T extends { atMs: number }>(
  rows: readonly T[],
  trainRatio = 0.7
): { train: T[]; test: T[] } {
  if (!Number.isFinite(trainRatio) || trainRatio <= 0 || trainRatio >= 1) {
    throw new RangeError("invalid time split");
  }
  const sorted = [...rows].sort((a, b) => a.atMs - b.atMs);
  const days = [...new Set(sorted.map((row) => Math.floor(row.atMs / VALIDATION_DAY_MS)))];
  if (days.length < 2) return { train: sorted, test: [] };
  const prefix = trainRatio === 0.7 ? trainingPrefix70(days.length) : Math.floor(days.length * trainRatio);
  const firstTestDay = days[Math.max(1, prefix)]!;
  const trainCount = sorted.findIndex((row) => row.atMs >= firstTestDay * VALIDATION_DAY_MS);
  return { train: sorted.slice(0, trainCount), test: sorted.slice(trainCount) };
}

export function evaluateOrdinalForecast(
  rows: readonly {
    actual: number;
    probabilities: readonly number[];
    intervalLow?: number;
    intervalHigh?: number;
  }[]
): ValidationMetrics {
  if (rows.length === 0) throw new RangeError("empty forecast");
  const actual: number[] = [];
  const predicted: number[] = [];
  let logLoss = 0;
  let squaredError = 0;
  let absoluteError = 0;
  const coverage: boolean[] = [];
  const widths: number[] = [];
  for (const row of rows) {
    if (
      !Number.isInteger(row.actual) ||
      row.actual < 0 ||
      row.actual >= row.probabilities.length ||
      row.probabilities.some((value) => !Number.isFinite(value) || value < 0 || value > 1) ||
      Math.abs(row.probabilities.reduce((sum, value) => sum + value, 0) - 1) > 1e-6
    ) {
      throw new RangeError("invalid ordinal forecast row");
    }
    const prediction = row.probabilities.indexOf(Math.max(...row.probabilities));
    actual.push(row.actual);
    predicted.push(prediction);
    logLoss += orderedLogLoss(row.actual, row.probabilities);
    absoluteError += Math.abs(row.actual - prediction);
    squaredError += (row.actual - prediction) ** 2;
    if (row.intervalLow !== undefined && row.intervalHigh !== undefined) {
      if (
        !Number.isFinite(row.intervalLow) ||
        !Number.isFinite(row.intervalHigh) ||
        row.intervalLow > row.intervalHigh
      ) {
        throw new RangeError("invalid forecast interval");
      }
      coverage.push(row.actual >= row.intervalLow && row.actual <= row.intervalHigh);
      widths.push(row.intervalHigh - row.intervalLow);
    }
  }
  return {
    ordinalLogLoss: logLoss / rows.length,
    mae: absoluteError / rows.length,
    rmse: Math.sqrt(squaredError / rows.length),
    weightedKappa:
      new Set([...actual, ...predicted]).size === 1 ? null : weightedKappa(actual, predicted),
    intervalCoverage:
      coverage.length === 0 ? null : coverage.filter(Boolean).length / coverage.length,
    intervalWidth:
      widths.length === 0 ? null : widths.reduce((sum, value) => sum + value, 0) / widths.length
  };
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function quantile(sorted: readonly number[], probability: number): number {
  const position = (sorted.length - 1) * probability;
  const lower = Math.floor(position);
  const fraction = position - lower;
  return (
    sorted[lower]! * (1 - fraction) + sorted[Math.min(lower + 1, sorted.length - 1)]! * fraction
  );
}

export function clusterBootstrap(
  values: readonly { cluster: string; value: number }[],
  iterations = 2000,
  seed = 20261129
): { low: number; high: number } | null {
  if (
    !Number.isSafeInteger(iterations) ||
    iterations < 200 ||
    iterations > 10000 ||
    !Number.isSafeInteger(seed) ||
    values.length > 10000
  ) {
    throw new RangeError("invalid bootstrap configuration");
  }
  const byCluster = new Map<string, number[]>();
  for (const row of values) {
    if (!row.cluster || !Number.isFinite(row.value))
      throw new RangeError("invalid bootstrap value");
    const cluster = byCluster.get(row.cluster) ?? [];
    cluster.push(row.value);
    byCluster.set(row.cluster, cluster);
  }
  if (byCluster.size < 5) return null;
  const means = [...byCluster.values()].map(
    (cluster) => cluster.reduce((sum, value) => sum + value, 0) / cluster.length
  );
  const random = seededRandom(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    let total = 0;
    for (let index = 0; index < means.length; index++)
      total += means[Math.floor(random() * means.length)]!;
    samples.push(total / means.length);
  }
  samples.sort((a, b) => a - b);
  return { low: quantile(samples, 0.025), high: quantile(samples, 0.975) };
}

export function blockBootstrap(
  values: readonly number[],
  blockLength = 7,
  iterations = 2000,
  seed = 20261129
): { low: number; high: number } | null {
  if (
    !Number.isSafeInteger(blockLength) ||
    blockLength < 2 ||
    !Number.isSafeInteger(iterations) ||
    iterations < 200 ||
    iterations > 10000 ||
    !Number.isSafeInteger(seed) ||
    values.length > 100000 ||
    values.some((value) => !Number.isFinite(value))
  ) {
    throw new RangeError("invalid block bootstrap configuration");
  }
  if (values.length < blockLength * 4) return null;
  const random = seededRandom(seed);
  const samples: number[] = [];
  for (let iteration = 0; iteration < iterations; iteration++) {
    let total = 0;
    let index = 0;
    while (index < values.length) {
      const start = Math.floor(random() * values.length);
      for (let offset = 0; offset < blockLength && index < values.length; offset++, index++) {
        total += values[(start + offset) % values.length]!;
      }
    }
    samples.push(total / values.length);
  }
  samples.sort((a, b) => a - b);
  return { low: quantile(samples, 0.025), high: quantile(samples, 0.975) };
}

export function decideModelPromotion(input: {
  candidate: ValidationMetrics;
  baselines: readonly { name: string; metrics: ValidationMetrics }[];
  observationCount: number;
  distinctDays: number;
  holdoutDays: number;
  freeParameters: number;
  gate: ValidationGate;
  identifiable: boolean;
  stableParameters: boolean;
  bootstrapImprovement: { low: number; high: number } | null;
}): { decision: "ADOPT" | "REJECT" | "INCONCLUSIVE"; reason: string } {
  const { candidate, gate } = input;
  if (
    input.observationCount < gate.minObservations ||
    input.distinctDays < gate.minDistinctDays ||
    input.holdoutDays < gate.minHoldoutDays ||
    input.freeParameters > gate.maxFreeParameters ||
    !input.identifiable ||
    !input.stableParameters
  ) {
    return { decision: "INCONCLUSIVE", reason: "insufficient_evidence_or_unstable_parameters" };
  }
  if (input.baselines.length === 0) return { decision: "INCONCLUSIVE", reason: "missing_baseline" };
  if (
    !Number.isFinite(candidate.ordinalLogLoss) ||
    input.baselines.some(({ metrics }) => !Number.isFinite(metrics.ordinalLogLoss))
  )
    return { decision: "INCONCLUSIVE", reason: "invalid_validation_metrics" };
  const best = [...input.baselines].sort(
    (a, b) => a.metrics.ordinalLogLoss - b.metrics.ordinalLogLoss
  )[0]!;
  if (candidate.ordinalLogLoss >= best.metrics.ordinalLogLoss) {
    return { decision: "REJECT", reason: `not_better_than_${best.name}` };
  }
  if (
    input.bootstrapImprovement === null ||
    !Number.isFinite(input.bootstrapImprovement.low) ||
    !Number.isFinite(input.bootstrapImprovement.high) ||
    input.bootstrapImprovement.low > input.bootstrapImprovement.high ||
    input.bootstrapImprovement.low <= 0
  ) {
    return { decision: "INCONCLUSIVE", reason: "improvement_interval_not_supported" };
  }
  return { decision: "ADOPT", reason: `beats_${best.name}_with_supported_holdout_improvement` };
}
