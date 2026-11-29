export type HalfLifeObservation = { elapsedMs: number; correct: boolean };
export type HalfLifeLimits = {
  minHalfLifeMs: number;
  maxHalfLifeMs: number;
  gridSize: number;
};

export function halfLifeProbability(elapsedMs: number, halfLifeMs: number): number {
  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    !Number.isFinite(halfLifeMs) ||
    halfLifeMs <= 0
  ) {
    throw new RangeError("invalid half-life inputs");
  }
  return 2 ** (-elapsedMs / halfLifeMs);
}

export function powerLawProbability(elapsedMs: number, halfLifeMs: number): number {
  if (
    !Number.isFinite(elapsedMs) ||
    elapsedMs < 0 ||
    !Number.isFinite(halfLifeMs) ||
    halfLifeMs <= 0
  ) {
    throw new RangeError("invalid power-law inputs");
  }
  return 1 / (1 + elapsedMs / halfLifeMs);
}

function validateLimits(limits: HalfLifeLimits): void {
  if (
    !Number.isFinite(limits.minHalfLifeMs) ||
    !Number.isFinite(limits.maxHalfLifeMs) ||
    limits.minHalfLifeMs <= 0 ||
    limits.maxHalfLifeMs <= limits.minHalfLifeMs ||
    !Number.isInteger(limits.gridSize) ||
    limits.gridSize < 2 ||
    limits.gridSize > 1000
  ) {
    throw new RangeError("invalid half-life grid");
  }
}

function score(
  observations: readonly HalfLifeObservation[],
  probability: (elapsedMs: number) => number
) {
  let logLoss = 0;
  let brier = 0;
  for (const row of observations) {
    const p = Math.min(1 - Number.EPSILON, Math.max(Number.EPSILON, probability(row.elapsedMs)));
    const y = row.correct ? 1 : 0;
    logLoss += -(y * Math.log(p) + (1 - y) * Math.log(1 - p));
    brier += (p - y) ** 2;
  }
  return { logLoss: logLoss / observations.length, brier: brier / observations.length };
}

export function fitHalfLifeGrid(
  observations: readonly HalfLifeObservation[],
  limits: HalfLifeLimits
) {
  validateLimits(limits);
  if (
    observations.length === 0 ||
    observations.length > 100000 ||
    observations.some(
      (row) =>
        !Number.isFinite(row.elapsedMs) || row.elapsedMs < 0 || typeof row.correct !== "boolean"
    )
  ) {
    throw new RangeError("invalid half-life observations");
  }
  let best = limits.minHalfLifeMs;
  let bestScore = score(observations, (elapsedMs) => halfLifeProbability(elapsedMs, best));
  for (let index = 0; index < limits.gridSize; index++) {
    const halfLifeMs =
      limits.minHalfLifeMs +
      ((limits.maxHalfLifeMs - limits.minHalfLifeMs) * index) / (limits.gridSize - 1);
    const candidate = score(observations, (elapsedMs) =>
      halfLifeProbability(elapsedMs, halfLifeMs)
    );
    if (candidate.logLoss < bestScore.logLoss) {
      best = halfLifeMs;
      bestScore = candidate;
    }
  }
  return {
    halfLifeMs: best,
    logLoss: bestScore.logLoss,
    brier: bestScore.brier,
    sampleCount: observations.length,
    conservativeBaseline: observations.length < 20
  };
}

export function compareForgettingCurves(
  observations: readonly HalfLifeObservation[],
  limits: HalfLifeLimits
) {
  const halfLife = fitHalfLifeGrid(observations, limits);
  let powerHalfLifeMs = limits.minHalfLifeMs;
  let powerScore = score(observations, (elapsedMs) =>
    powerLawProbability(elapsedMs, powerHalfLifeMs)
  );
  for (let index = 0; index < limits.gridSize; index++) {
    const candidate =
      limits.minHalfLifeMs +
      ((limits.maxHalfLifeMs - limits.minHalfLifeMs) * index) / (limits.gridSize - 1);
    const candidateScore = score(observations, (elapsedMs) =>
      powerLawProbability(elapsedMs, candidate)
    );
    if (candidateScore.logLoss < powerScore.logLoss) {
      powerHalfLifeMs = candidate;
      powerScore = candidateScore;
    }
  }
  const rate = observations.filter((row) => row.correct).length / observations.length;
  const constantScore = score(observations, () => rate);
  return {
    halfLife: { halfLifeMs: halfLife.halfLifeMs, logLoss: halfLife.logLoss, brier: halfLife.brier },
    powerLaw: { halfLifeMs: powerHalfLifeMs, logLoss: powerScore.logLoss, brier: powerScore.brier },
    constant: { probability: rate, logLoss: constantScore.logLoss, brier: constantScore.brier },
    conservativeBaseline: halfLife.conservativeBaseline
  };
}
