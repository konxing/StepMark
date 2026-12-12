import { nextObservedForecast, onlineForecastPolicy } from "@stepmark/core";
import type { ForecastCheck } from "@stepmark/contracts";
import { assessForecastAdmission, forecastAdmissionRule } from "./forecast-admission";

type Forecast = NonNullable<ReturnType<typeof nextObservedForecast>>;
export type OnlineTarget = { value: number; forecast: Forecast; currentModel: number };

/** A separate one-step prediction. Neither the candidate nor its error changes
 * an observed score, a training label or any model's active parameters. */
export function compareOnlineForecast(test: readonly OnlineTarget[], next: Forecast | null,
  additional: Record<string, number[]> = {}): ForecastCheck | null {
  if (test.length !== forecastAdmissionRule.minimumHoldoutRecords || !next) return null;
  const errors = (field: keyof Forecast) => test.map(row => row.forecast[field] - row.value);
  const trial = assessForecastAdmission(errors("combined"), {
    ...additional,
    last: errors("last"), median: errors("median"), slow: errors("slow"),
    standard: errors("standard"), fast: errors("fast"),
    currentModel: test.map(row => row.currentModel - row.value)
  });
  const scores = trial.comparisons;
  return {
    version: onlineForecastPolicy.version, count: trial.holdoutCount, supported: trial.supported,
    combinedMae: errors("combined").reduce((sum, value) => sum + Math.abs(value), 0) / test.length,
    lastMae: scores.last!.baseline.mae, medianMae: scores.median!.baseline.mae,
    bestSmoothingMae: Math.min(scores.slow!.baseline.mae, scores.standard!.baseline.mae, scores.fast!.baseline.mae),
    currentMae: scores.currentModel!.baseline.mae,
    next: trial.supported ? next.combined : null
  };
}
