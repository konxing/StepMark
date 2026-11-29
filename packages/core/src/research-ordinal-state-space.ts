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

function filterRows(
  rows: readonly OrdinalStateSpaceRow[],
  q: number,
  observation: (row: OrdinalStateSpaceRow) => {
    discrimination: number;
    thresholds: readonly number[];
  },
  initialStates?: ReadonlyMap<
    string,
    { mean: number; variance: number; previousAt: number; history: number[] }
  >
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
    const initial = initialStates?.get(personId);
    let mean = initial?.mean ?? 0;
    let variance = initial?.variance ?? 1;
    let previousAt: number | null = initial?.previousAt ?? null;
    const history: number[] = [...(initial?.history ?? [])];
    for (const row of group) {
      if (previousAt !== null) {
        variance += q * Math.max(0, (row.atMs - previousAt) / DAY);
      }
      const item = observation(row);
      const predicted = probabilities(mean, item.discrimination, item.thresholds);
      const lastTheta = history.length ? history.at(-1)! - 2 : 0;
      const medianTheta = history.length ? median(history) - 2 : 0;
      const ewmaTheta = history.length ? ewma(history) - 2 : 0;
      if (row.level !== null) {
        const sd = Math.sqrt(Math.max(variance, 0.0025));
        const logPrior = GRID.map((value) => -0.5 * ((value - mean) / sd) ** 2);
        const logLike = GRID.map((value) =>
          Math.log(
            Math.max(
              gradedResponseProbability(row.level!, value, item.discrimination, item.thresholds),
              1e-300
            )
          )
        );
        const maximum = Math.max(...logPrior.map((value, index) => value + logLike[index]!));
        const weights = logPrior.map((value, index) => Math.exp(value + logLike[index]! - maximum));
        const total = weights.reduce((sum, value) => sum + value, 0);
        mean = GRID.reduce((sum, value, index) => sum + (value * weights[index]!) / total, 0);
        variance = GRID.reduce(
          (sum, value, index) => sum + (weights[index]! / total) * (value - mean) ** 2,
          0
        );
        history.push(row.level);
      }
      output.push({
        personId,
        atMs: row.atMs,
        actualLevel: row.level,
        probabilities: predicted,
        baselineProbabilities: {
          last: probabilities(lastTheta, item.discrimination, item.thresholds),
          median: probabilities(medianTheta, item.discrimination, item.thresholds),
          ewma: probabilities(ewmaTheta, item.discrimination, item.thresholds)
        },
        mean,
        variance
      });
      previousAt = row.atMs;
    }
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
  const filteredTrain = filterOrdinalStateSpace(trainRows, parameters);
  const historyByPerson = new Map<string, number[]>();
  for (const row of trainRows) {
    if (row.level === null) continue;
    const history = historyByPerson.get(row.personId) ?? [];
    history.push(row.level);
    historyByPerson.set(row.personId, history);
  }
  const initialStates = new Map<
    string,
    { mean: number; variance: number; previousAt: number; history: number[] }
  >();
  for (const row of filteredTrain) {
    initialStates.set(row.personId, {
      mean: row.mean,
      variance: row.variance,
      previousAt: row.atMs,
      history: historyByPerson.get(row.personId) ?? []
    });
  }
  return filterRows(
    testRows,
    parameters.q,
    () => ({
      discrimination: parameters.discrimination,
      thresholds: parameters.thresholds
    }),
    initialStates
  );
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
