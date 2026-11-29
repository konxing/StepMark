import { gradedResponseProbability, orderedLogLoss } from "./ordinal";

export type GrmItem = {
  discrimination: number;
  thresholds: readonly [number, number, number, number];
};

export type GrmResponse = {
  ability: number;
  personIndex: number;
  itemIndex: number;
  level: 0 | 1 | 2 | 3 | 4;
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

function sampleCategory(probabilities: readonly number[], random: () => number): 0 | 1 | 2 | 3 | 4 {
  const target = random();
  let cumulative = 0;
  for (let index = 0; index < probabilities.length; index++) {
    cumulative += probabilities[index]!;
    if (target <= cumulative) return index as 0 | 1 | 2 | 3 | 4;
  }
  return 4;
}

export function simulateGrm(
  items: readonly GrmItem[],
  abilities: readonly number[],
  seed: number
): GrmResponse[] {
  if (
    items.length === 0 ||
    items.length > 100 ||
    abilities.length === 0 ||
    abilities.length > 10000
  ) {
    throw new RangeError("invalid GRM simulation size");
  }
  const random = randomGenerator(seed);
  const responses: GrmResponse[] = [];
  for (let personIndex = 0; personIndex < abilities.length; personIndex++) {
    const ability = abilities[personIndex]!;
    if (!Number.isFinite(ability)) throw new RangeError("invalid ability");
    for (let itemIndex = 0; itemIndex < items.length; itemIndex++) {
      const item = items[itemIndex]!;
      const probabilities = [0, 1, 2, 3, 4].map((level) =>
        gradedResponseProbability(level, ability, item.discrimination, item.thresholds)
      );
      responses.push({
        ability,
        personIndex,
        itemIndex,
        level: sampleCategory(probabilities, random)
      });
    }
  }
  return responses;
}

function thresholdCombinations(grid: readonly number[]): number[][] {
  const values = [...new Set(grid)].sort((a, b) => a - b);
  const result: number[][] = [];
  const visit = (start: number, current: number[]) => {
    if (current.length === 4) {
      result.push([...current]);
      return;
    }
    for (let index = start; index < values.length; index++) {
      current.push(values[index]!);
      visit(index + 1, current);
      current.pop();
    }
  };
  visit(0, []);
  return result;
}

function capCandidates<T>(values: readonly T[], maximum: number): T[] {
  if (values.length <= maximum) return [...values];
  const result: T[] = [];
  for (let index = 0; index < maximum; index++) {
    result.push(values[Math.floor((index * values.length) / maximum)]!);
  }
  return result;
}

export function fitGrmGrid(
  responses: readonly GrmResponse[],
  itemCount: number,
  limits: {
    maxIterations: number;
    discriminationGrid: readonly number[];
    thresholdGrid: readonly number[];
  }
): { items: GrmItem[]; converged: boolean; iterations: number } {
  if (
    !Number.isInteger(itemCount) ||
    itemCount < 1 ||
    itemCount > 100 ||
    !Number.isInteger(limits.maxIterations) ||
    limits.maxIterations < 1 ||
    limits.discriminationGrid.length === 0 ||
    limits.thresholdGrid.length < 4 ||
    responses.length > 100000
  ) {
    throw new RangeError("invalid GRM fit configuration");
  }
  const byItem = Array.from({ length: itemCount }, () => [] as GrmResponse[]);
  for (const response of responses) {
    if (
      !Number.isInteger(response.itemIndex) ||
      response.itemIndex < 0 ||
      response.itemIndex >= itemCount ||
      !Number.isFinite(response.ability) ||
      !Number.isInteger(response.level) ||
      response.level < 0 ||
      response.level > 4
    ) {
      throw new RangeError("invalid GRM response");
    }
    byItem[response.itemIndex]!.push(response);
  }
  const candidates: { discrimination: number; thresholds: [number, number, number, number] }[] = [];
  for (const discrimination of limits.discriminationGrid) {
    for (const thresholds of thresholdCombinations(limits.thresholdGrid)) {
      candidates.push({
        discrimination,
        thresholds: thresholds as [number, number, number, number]
      });
    }
  }
  const bounded = capCandidates(candidates, limits.maxIterations);
  let iterations = 0;
  const items: GrmItem[] = [];
  let converged = true;
  for (let itemIndex = 0; itemIndex < itemCount; itemIndex++) {
    const rows = byItem[itemIndex]!;
    const categories = new Set(rows.map((row) => row.level));
    if (rows.length < 20 || categories.size < 3) {
      converged = false;
      items.push({ discrimination: 1, thresholds: [-1, 0, 1, 2] });
      continue;
    }
    let best = bounded[0]!;
    let bestLoss = Number.POSITIVE_INFINITY;
    for (const candidate of bounded) {
      iterations++;
      let loss = 0;
      for (const row of rows) {
        const probabilities = [0, 1, 2, 3, 4].map((level) =>
          gradedResponseProbability(
            level,
            row.ability,
            candidate.discrimination,
            candidate.thresholds
          )
        );
        loss += orderedLogLoss(row.level, probabilities);
      }
      if (loss < bestLoss) {
        bestLoss = loss;
        best = candidate;
      }
    }
    items.push({ discrimination: best.discrimination, thresholds: best.thresholds });
  }
  return { items, converged, iterations };
}

export function summarizeRecovery(trueItems: readonly GrmItem[], fittedItems: readonly GrmItem[]) {
  if (trueItems.length !== fittedItems.length || trueItems.length === 0) {
    throw new RangeError("matching item sets required");
  }
  let discriminationError = 0;
  let thresholdError = 0;
  for (let index = 0; index < trueItems.length; index++) {
    const truth = trueItems[index]!;
    const fitted = fittedItems[index]!;
    discriminationError += Math.abs(truth.discrimination - fitted.discrimination);
    for (let threshold = 0; threshold < 4; threshold++) {
      thresholdError += Math.abs(truth.thresholds[threshold]! - fitted.thresholds[threshold]!);
    }
  }
  return {
    discriminationMae: discriminationError / trueItems.length,
    thresholdMae: thresholdError / (trueItems.length * 4)
  };
}
