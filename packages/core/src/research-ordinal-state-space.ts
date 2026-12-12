import { gradedResponseProbability } from "./ordinal";
import { evaluateOrdinalForecast, type ValidationMetrics } from "./model-validation";

const DAY = 86_400_000;
const GRID_SIZE = 81;
const GRID = Array.from({ length: GRID_SIZE }, (_, index) => -4 + (8 * index) / (GRID_SIZE - 1));

export type OrdinalStateSpaceRow = {
  personId: string;
  atMs: number;
  level: 0 | 1 | 2 | 3 | 4 | null;
};

export type StateSpaceParameters = {
  q: number;
  discrimination: number;
  thresholds: readonly [number, number, number, number];
};

export type DynamicIrtRow = OrdinalStateSpaceRow & { itemIndex: number };
export type DynamicIrtItem = {
  discrimination: number;
  thresholds: readonly [number, number, number, number];
};

function randomGenerator(seed: number): () => number {
  let state = seed >>> 0 || 0x9e3779b9;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 4294967296;
  };
}

function normal(random: () => number): number {
  const u = Math.max(random(), Number.EPSILON);
  const v = Math.max(random(), Number.EPSILON);
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

function probabilities(
  theta: number,
  discrimination: number,
  thresholds: readonly number[]
): number[] {
  return [0, 1, 2, 3, 4].map((level) =>
    gradedResponseProbability(level, theta, discrimination, thresholds)
  );
}

function sample(probabilities: readonly number[], random: () => number): 0 | 1 | 2 | 3 | 4 {
  const target = random();
  let cumulative = 0;
  for (let index = 0; index < probabilities.length; index++) {
    cumulative += probabilities[index]!;
    if (target <= cumulative) return index as 0 | 1 | 2 | 3 | 4;
  }
  return 4;
}

function validateParameters(parameters: StateSpaceParameters): void {
  if (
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
    throw new RangeError("invalid state-space parameters");
  }
}

export function simulateOrdinalStateSpace(input: {
  persons: number;
  days: number;
  seed: number;
  q: number;
  discrimination: number;
  thresholds: readonly [number, number, number, number];
}): OrdinalStateSpaceRow[] {
  validateParameters(input);
  if (
    !Number.isInteger(input.persons) ||
    input.persons < 1 ||
    input.persons > 1000 ||
    !Number.isInteger(input.days) ||
    input.days < 2 ||
    input.days > 1000 ||
    !Number.isSafeInteger(input.seed)
  ) {
    throw new RangeError("invalid state-space simulation size");
  }
  const random = randomGenerator(input.seed);
  const rows: OrdinalStateSpaceRow[] = [];
  for (let person = 0; person < input.persons; person++) {
    let theta = normal(random);
    for (let day = 0; day < input.days; day++) {
      theta += Math.sqrt(input.q) * normal(random);
      const level = sample(probabilities(theta, input.discrimination, input.thresholds), random);
      rows.push({ personId: `p${person}`, atMs: day * DAY, level });
    }
  }
  return rows;
}

export type FilteredStateSpaceRow = {
  personId: string;
  atMs: number;
  actualLevel: 0 | 1 | 2 | 3 | 4 | null;
  probabilities: number[];
  baselineProbabilities: { last: number[]; median: number[]; ewma: number[] };
  mean: number;
  variance: number;
};

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function ewma(values: readonly number[]): number {
  if (values.length === 0) return 0;
  let value = values[0]!;
  for (const next of values.slice(1)) value = 0.35 * next + 0.65 * value;
  return value;
}

type FilterState = { mean: number; variance: number; previousAt: number; history: number[] };

function filterRows(
  rows: readonly OrdinalStateSpaceRow[],
  q: number,
  observation: (row: OrdinalStateSpaceRow) => {
    discrimination: number;
    thresholds: readonly number[];
  },
  states?: Map<string, FilterState>
): FilteredStateSpaceRow[] {
  if (!Number.isFinite(q) || q < 0 || rows.length > 100000)
    throw new RangeError("invalid filter input");
  const groups = new Map<string, OrdinalStateSpaceRow[]>();
  for (const row of rows) {
    if (
      !row.personId ||
      !Number.isFinite(row.atMs) ||
      row.atMs < 0 ||
      (row.level !== null && (!Number.isInteger(row.level) || row.level < 0 || row.level > 4))
    ) {
      throw new RangeError("invalid state-space row");
    }
    const group = groups.get(row.personId) ?? [];
    group.push(row);
    groups.set(row.personId, group);
  }
  const output: FilteredStateSpaceRow[] = [];
  for (const [personId, group] of groups) {
    group.sort((a, b) => a.atMs - b.atMs);
    const initial = states?.get(personId);
    if (initial && group[0]!.atMs <= initial.previousAt)
      throw new RangeError("holdout must follow training for the same participant");
    let mean = initial?.mean ?? 0;
    let variance = initial?.variance ?? 1;
    let previousAt: number | null = initial?.previousAt ?? null;
    const history: number[] = [...(initial?.history ?? [])];
    for (let start = 0; start < group.length;) {
      const atMs = group[start]!.atMs;
      let end = start + 1;
      while (end < group.length && group[end]!.atMs === atMs) end++;
      const batch = group.slice(start, end).map(row => ({
        row, item: observation(row),
        itemIndex: "itemIndex" in row && typeof row.itemIndex === "number" ? row.itemIndex : 0
      }));
      if (previousAt !== null) {
        variance += q * ((atMs - previousAt) / DAY);
      }
      // Concurrent items are separate targets. Forecast all from the same prior,
      // then update the posterior once with their joint likelihood.
      const priorMean = mean;
      const lastTheta = history.length ? history.at(-1)! - 2 : 0;
      const medianTheta = history.length ? median(history) - 2 : 0;
      const ewmaTheta = history.length ? ewma(history) - 2 : 0;
      const observed = batch.filter(({ row }) => row.level !== null);
      if (observed.length) {
        // Deterministic summation without changing the item order in the output.
        observed.sort((a, b) => a.row.level! - b.row.level! || a.itemIndex - b.itemIndex);
        const sd = Math.sqrt(Math.max(variance, 0.0025));
        const logWeights = GRID.map(value => {
          let logWeight = -0.5 * ((value - priorMean) / sd) ** 2;
          for (const { row, item } of observed) {
            const probability = gradedResponseProbability(row.level!, value, item.discrimination, item.thresholds);
            logWeight += Math.log(Math.max(probability, 1e-300));
          }
          return logWeight;
        });
        const maximum = Math.max(...logWeights);
        const weights = logWeights.map(value => Math.exp(value - maximum));
        const total = weights.reduce((sum, value) => sum + value, 0);
        mean = GRID.reduce((sum, value, index) => sum + (value * weights[index]!) / total, 0);
        variance = GRID.reduce(
          (sum, value, index) => sum + (weights[index]! / total) * (value - mean) ** 2,
          0
        );
        // One observation time gives the simple forecasters one update.
        history.push(observed.reduce((sum, { row }) => sum + row.level!, 0) / observed.length);
      }
      for (const { row, item } of batch) output.push({
        personId,
        atMs: row.atMs,
        actualLevel: row.level,
        probabilities: probabilities(priorMean, item.discrimination, item.thresholds),
        baselineProbabilities: {
          last: probabilities(lastTheta, item.discrimination, item.thresholds),
          median: probabilities(medianTheta, item.discrimination, item.thresholds),
          ewma: probabilities(ewmaTheta, item.discrimination, item.thresholds)
        },
        mean,
        variance
      });
      previousAt = atMs;
      start = end;
    }
    states?.set(personId, { mean, variance, previousAt: previousAt!, history });
  }
  return output;
}

export function filterOrdinalStateSpace(
  rows: readonly OrdinalStateSpaceRow[],
  parameters: StateSpaceParameters
): FilteredStateSpaceRow[] {
  validateParameters(parameters);
  return filterRows(rows, parameters.q, () => ({
    discrimination: parameters.discrimination,
    thresholds: parameters.thresholds
  }));
}

export function selectStateSpaceQ(
  rows: readonly OrdinalStateSpaceRow[],
  candidates: readonly number[]
): { q: number; metrics: ReturnType<typeof evaluateStateSpaceForecast> } {
  if (candidates.length === 0 || candidates.some((value) => !Number.isFinite(value) || value < 0)) {
    throw new RangeError("invalid q grid");
  }
  let best = candidates[0]!;
  let bestMetrics = evaluateStateSpaceForecast(
    filterOrdinalStateSpace(rows, {
      q: best,
      discrimination: 1.2,
      thresholds: [-1.5, -0.5, 0.5, 1.5]
    })
  );
  for (const q of candidates.slice(1)) {
    const metrics = evaluateStateSpaceForecast(
      filterOrdinalStateSpace(rows, {
        q,
        discrimination: 1.2,
        thresholds: [-1.5, -0.5, 0.5, 1.5]
      })
    );
    if (metrics.candidate.ordinalLogLoss < bestMetrics.candidate.ordinalLogLoss) {
      best = q;
      bestMetrics = metrics;
    }
  }
  return { q: best, metrics: bestMetrics };
}

export function filterOrdinalStateSpaceHoldout(
  trainRows: readonly OrdinalStateSpaceRow[],
  testRows: readonly OrdinalStateSpaceRow[],
  parameters: StateSpaceParameters
): FilteredStateSpaceRow[] {
  validateParameters(parameters);
  const states = new Map<string, FilterState>();
  filterRows(trainRows, parameters.q, () => parameters, states);
  return filterRows(testRows, parameters.q, () => parameters, states);
}

export function simulateDynamicIrt(input: {
  persons: number;
  days: number;
  seed: number;
  q: number;
  items: readonly DynamicIrtItem[];
}): DynamicIrtRow[] {
  if (
    !Number.isInteger(input.persons) ||
    input.persons < 1 ||
    input.persons > 1000 ||
    !Number.isInteger(input.days) ||
    input.days < 2 ||
    input.days > 1000 ||
    !Number.isSafeInteger(input.seed) ||
    input.items.length === 0
  ) {
    throw new RangeError("invalid dynamic IRT simulation size");
  }
  const random = randomGenerator(input.seed);
  const rows: DynamicIrtRow[] = [];
  for (let person = 0; person < input.persons; person++) {
    let theta = normal(random);
    for (let day = 0; day < input.days; day++) {
      theta += Math.sqrt(input.q) * normal(random);
      const itemIndex = day % input.items.length;
      const item = input.items[itemIndex]!;
      rows.push({
        personId: `p${person}`,
        atMs: day * DAY,
        itemIndex,
        level: sample(probabilities(theta, item.discrimination, item.thresholds), random)
      });
    }
  }
  return rows;
}

export function filterDynamicIrt(
  rows: readonly DynamicIrtRow[],
  input: { q: number; items: readonly DynamicIrtItem[] }
): FilteredStateSpaceRow[] {
  if (!Number.isFinite(input.q) || input.q < 0 || input.items.length === 0) {
    throw new RangeError("invalid dynamic IRT filter input");
  }
  for (const row of rows) {
    if (
      !Number.isInteger(row.itemIndex) ||
      row.itemIndex < 0 ||
      row.itemIndex >= input.items.length
    ) {
      throw new RangeError("invalid dynamic IRT item index");
    }
  }
  return filterRows(rows, input.q, (row) => {
    const item = input.items[(row as DynamicIrtRow).itemIndex]!;
    return { discrimination: item.discrimination, thresholds: item.thresholds };
  });
}

export function evaluateStateSpaceForecast(rows: readonly FilteredStateSpaceRow[]): {
  candidate: ValidationMetrics;
  baselines: { last: ValidationMetrics; median: ValidationMetrics; ewma: ValidationMetrics };
} {
  const observed = rows.filter((row) => row.actualLevel !== null);
  if (observed.length === 0) throw new RangeError("no observed outcomes");
  return {
    candidate: evaluateOrdinalForecast(
      observed.map((row) => ({
        actual: row.actualLevel!,
        probabilities: row.probabilities
      }))
    ),
    baselines: {
      last: evaluateOrdinalForecast(
        observed.map((row) => ({
          actual: row.actualLevel!,
          probabilities: row.baselineProbabilities.last
        }))
      ),
      median: evaluateOrdinalForecast(
        observed.map((row) => ({
          actual: row.actualLevel!,
          probabilities: row.baselineProbabilities.median
        }))
      ),
      ewma: evaluateOrdinalForecast(
        observed.map((row) => ({
          actual: row.actualLevel!,
          probabilities: row.baselineProbabilities.ewma
        }))
      )
    }
  };
}
