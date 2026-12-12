/** Frozen before evaluation; these are forecast-selection rules, never a growth-change threshold. */
export const forecastAdmissionRule = Object.freeze({
  version: "simple-baselines-forward-v1",
  minimumHoldoutRecords: 8,
  chronologicalBlocks: 2,
  minimumMaeImprovement: 0.05,
  requireNoWorseRmseAndAbsoluteBias: true,
  requireImprovementInEveryBlock: true
} as const);

export function forecastErrorMetrics(errors: readonly number[]) {
  const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return { mae: average(errors.map(Math.abs)), rmse: Math.sqrt(average(errors.map((error) => error ** 2))), bias: average(errors) };
}

/** Every baseline uses the exact same targets, in chronological order. */
export function assessForecastAdmission(candidate: readonly number[], baselines: Readonly<Record<string, readonly number[]>>) {
  const entries = Object.entries(baselines);
  if (!candidate.length || !entries.length || entries.some(([, errors]) => errors.length !== candidate.length)) {
    throw new Error("MATCHED_FORECAST_TARGETS_REQUIRED");
  }
  if (![candidate, ...entries.map(([, errors]) => errors)].every(errors => errors.every(Number.isFinite))) {
    throw new Error("FINITE_FORECAST_ERRORS_REQUIRED");
  }
  const eligible = candidate.length >= forecastAdmissionRule.minimumHoldoutRecords;
  const midpoint = Math.floor(candidate.length / forecastAdmissionRule.chronologicalBlocks);
  const selected = forecastErrorMetrics(candidate);
  const comparisons = Object.fromEntries(entries.map(([name, errors]) => {
    const baseline = forecastErrorMetrics(errors);
    const blocks = [0, midpoint].map((from, index) => {
      const through = index === 0 ? midpoint : candidate.length;
      const difference = forecastErrorMetrics(errors.slice(from, through)).mae -
        forecastErrorMetrics(candidate.slice(from, through)).mae;
      return { from, through, maeImprovement: difference };
    });
    return [name, { baseline, maeImprovement: baseline.mae - selected.mae, blocks,
      supported: eligible && baseline.mae - selected.mae >= forecastAdmissionRule.minimumMaeImprovement &&
        selected.rmse <= baseline.rmse && Math.abs(selected.bias) <= Math.abs(baseline.bias) &&
        blocks.every(({ maeImprovement }) => maeImprovement > 0) }];
  }));
  return { rule: forecastAdmissionRule, holdoutCount: candidate.length, comparisons,
    supported: eligible && Object.values(comparisons).every(({ supported }) => supported),
    productionFormulaChanged: false, predictionErrorIsGrowthThreshold: false } as const;
}
