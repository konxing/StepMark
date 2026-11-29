import { clusterBootstrap } from "./model-validation";

const DAY = 86_400_000;

export type HabitAbilityRow = {
  userId: string;
  atMs: number;
  practice: number;
  ability: number;
};

export type LaggedRow = {
  userId: string;
  atMs: number;
  practice: number;
  ability: number;
};

export function alignLagWindows(
  rows: readonly HabitAbilityRow[],
  lagDays: number,
  windowDays: number
): LaggedRow[] {
  if (!Number.isFinite(lagDays) || lagDays < 0 || !Number.isFinite(windowDays) || windowDays <= 0) {
    throw new RangeError("invalid lag window");
  }
  const byUser = new Map<string, HabitAbilityRow[]>();
  for (const row of rows) {
    if (
      !row.userId ||
      !Number.isFinite(row.atMs) ||
      !Number.isFinite(row.practice) ||
      !Number.isFinite(row.ability)
    ) {
      throw new RangeError("invalid habit-ability row");
    }
    const group = byUser.get(row.userId) ?? [];
    group.push(row);
    byUser.set(row.userId, group);
  }
  const output: LaggedRow[] = [];
  for (const [userId, group] of byUser) {
    group.sort((a, b) => a.atMs - b.atMs);
    for (const target of group) {
      const end = target.atMs - lagDays * DAY;
      const start = end - windowDays * DAY;
      const prior = group.filter((row) => row.atMs >= start && row.atMs < end);
      if (prior.length === 0) continue;
      output.push({
        userId,
        atMs: target.atMs,
        practice: prior.reduce((sum, row) => sum + row.practice, 0) / prior.length,
        ability: target.ability
      });
    }
  }
  return output;
}

function correlation(rows: readonly LaggedRow[]): number | null {
  if (rows.length < 4) return null;
  const meanPractice = rows.reduce((sum, row) => sum + row.practice, 0) / rows.length;
  const meanAbility = rows.reduce((sum, row) => sum + row.ability, 0) / rows.length;
  let covariance = 0;
  let practiceVariance = 0;
  let abilityVariance = 0;
  for (const row of rows) {
    const p = row.practice - meanPractice;
    const a = row.ability - meanAbility;
    covariance += p * a;
    practiceVariance += p * p;
    abilityVariance += a * a;
  }
  if (practiceVariance === 0 || abilityVariance === 0) return null;
  return covariance / Math.sqrt(practiceVariance * abilityVariance);
}

export function clusterBootstrapByUser(
  values: readonly { userId: string; value: number }[],
  iterations = 2000,
  seed = 20261129
): { low: number; high: number } | null {
  return clusterBootstrap(
    values.map((row) => ({ cluster: row.userId, value: row.value })),
    iterations,
    seed
  );
}

export function estimateLaggedAssociation(input: {
  rows: readonly HabitAbilityRow[];
  lagDays: number;
  windowDays: number;
}): {
  estimate: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  userCount: number;
  interpretation: "predictive_association" | "insufficient_evidence";
} {
  const aligned = alignLagWindows(input.rows, input.lagDays, input.windowDays);
  const byUser = new Map<string, LaggedRow[]>();
  for (const row of aligned) {
    const group = byUser.get(row.userId) ?? [];
    group.push(row);
    byUser.set(row.userId, group);
  }
  const estimates = [...byUser.entries()].flatMap(([userId, rows]) => {
    const value = correlation(rows);
    return value === null ? [] : [{ userId, value }];
  });
  if (byUser.size < 5 || estimates.length < 5 || aligned.length < 20) {
    return {
      estimate: null,
      ciLow: null,
      ciHigh: null,
      userCount: byUser.size,
      interpretation: "insufficient_evidence"
    };
  }
  const estimate = estimates.reduce((sum, row) => sum + row.value, 0) / estimates.length;
  const interval = clusterBootstrapByUser(estimates, 2000, 20261129);
  return {
    estimate,
    ciLow: interval?.low ?? null,
    ciHigh: interval?.high ?? null,
    userCount: byUser.size,
    interpretation: "predictive_association"
  };
}
