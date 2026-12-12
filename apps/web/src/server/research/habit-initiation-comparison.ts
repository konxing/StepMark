import { initiationForecastHistory, nextObservedForecast, type InitiationEvidence } from "@stepmark/core";
import { forecastAdmissionRule } from "./forecast-admission";
import { compareOnlineForecast, type OnlineTarget } from "./online-comparison";

const dayMs = 86_400_000;

// Predict the next reported initiation rating, never completion or a
// probability of habit formation. Missing days are not outcomes.
export function compareHabitInitiation(rows: readonly InitiationEvidence[], nowMs: number) {
  if (rows.length < 24) return null;
  const { series } = initiationForecastHistory(rows, nowMs + 1);
  const last = series.at(-1);
  if (!last || series.length < 24 || nowMs - last.atMs > 45 * dayMs ||
      Date.parse(last.day) - Date.parse(series[0]!.day) < 56 * dayMs) return null;
  const test: OnlineTarget[] = [];
  for (const target of series.slice(-forecastAdmissionRule.minimumHoldoutRecords)) {
    // Strictly before the earliest start of that local date (UTC+14).
    const cutoff = Date.parse(target.day) - 14 * 3_600_000;
    const prior = initiationForecastHistory(rows.filter(row => !row.localDate || row.localDate < target.day), cutoff);
    if (prior.series.length < 16 || prior.current === null) return null;
    const forecast = nextObservedForecast(prior.series.map(row => row.value));
    if (!forecast) return null;
    test.push({ forecast, value: target.value, currentModel: prior.current });
  }
  return compareOnlineForecast(test, nextObservedForecast(series.map(row => row.value)));
}
