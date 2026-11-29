/** Research forecast for continuous diary scores converted to 0–100. */
export type AutomaticityDiaryRow = { day: number; automaticity: number };
export type AutomaticityFilterConfig = {
  processVariance: number;
  gapWeight: number;
  outlierCutoff: number;
};

export type AutomaticityForecast = {
  fittedPrediction: number[];
  weights: number[];
};

function validateDiary(rows: readonly AutomaticityDiaryRow[]): void {
  if (rows.length < 1 || rows.length > 500) throw new RangeError("invalid diary length");
  for (const [index, row] of rows.entries()) {
    if (
      !Number.isSafeInteger(row.day) ||
      row.day < 0 ||
      (index > 0 && row.day <= rows[index - 1]!.day) ||
      !Number.isFinite(row.automaticity) ||
      row.automaticity < 0 ||
      row.automaticity > 100
    )
      throw new RangeError("invalid or unordered diary observation");
  }
}

function validateConfig(config: AutomaticityFilterConfig): void {
  if (
    !(config.processVariance > 0 && config.processVariance <= 4) ||
    !(config.gapWeight >= 0 && config.gapWeight <= 1) ||
    !(config.outlierCutoff >= 1 && config.outlierCutoff <= 10)
  )
    throw new RangeError("invalid automaticity filter parameters");
}

/** Driftless local level with a Huber-weighted observation update. */
export function filterAutomaticityDiary(
  rows: readonly AutomaticityDiaryRow[],
  config: AutomaticityFilterConfig
): number[] {
  validateDiary(rows);
  validateConfig(config);
  let level = rows[0]!.automaticity;
  let stateVariance = 0.08;
  let innovationVariance = 200;
  const forecasts = [level];
  for (let index = 1; index < rows.length; index++) {
    const row = rows[index]!;
    const gap = row.day - rows[index - 1]!.day;
    // Gaps add uncertainty. They are not evidence of a change in level.
    stateVariance += config.processVariance * (1 + config.gapWeight * (Math.min(gap, 14) - 1));
    forecasts.push(level);
    const error = row.automaticity - level;
    const limit = config.outlierCutoff * Math.sqrt(innovationVariance);
    const weight = Math.min(1, limit / Math.max(limit, Math.abs(error)));
    const gain = stateVariance / (stateVariance + 1 / weight);
    level += gain * error;
    stateVariance *= 1 - gain;
    innovationVariance = Math.max(16, 0.95 * innovationVariance + 0.05 * error ** 2);
  }
  return forecasts;
}

/**
 * Partially pooled rate mixture. Training errors weight three nearby process
 * variances. Person weights stay frozen after the training prefix, while the
 * states continue updating after each later observation has been scored.
 */
export function fitAutomaticityFilter(
  rows: readonly AutomaticityDiaryRow[],
  trainingCount: number,
  population: AutomaticityFilterConfig
): AutomaticityForecast {
  if (!Number.isSafeInteger(trainingCount) || trainingCount < 1 || trainingCount >= rows.length) {
    throw new RangeError("invalid automaticity training prefix");
  }
  validateConfig(population);
  const alternatives = [0.5, 1, 2].map((factor) =>
    filterAutomaticityDiary(rows, {
      ...population,
      processVariance: Math.min(4, population.processVariance * factor)
    })
  );
  const trainingRows = rows.slice(1, trainingCount);
  const squaredErrors = alternatives.map((predictions) =>
    trainingRows.reduce(
      (sum, row, index) => sum + (row.automaticity - predictions[index + 1]!) ** 2,
      0
    )
  );
  const trainingSize = trainingRows.length;
  const variance = Math.max(16, squaredErrors[1]! / Math.max(1, trainingSize));
  const learningWeight = trainingSize / (trainingSize + 40);
  const prior = [0.2, 0.6, 0.2];
  const logs = prior.map(
    (weight, index) => Math.log(weight) - (learningWeight * squaredErrors[index]!) / (2 * variance)
  );
  const peak = Math.max(...logs);
  const masses = logs.map((value) => Math.exp(value - peak));
  const normalizer = masses.reduce((a, b) => a + b, 0);
  const weights = masses.map((mass) => mass / normalizer);
  return {
    weights,
    fittedPrediction: rows.map((_, index) =>
      alternatives.reduce((sum, prediction, model) => sum + prediction[index]! * weights[model]!, 0)
    )
  };
}
