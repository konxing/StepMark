/** Offline public diary replay. No user accounts, AI requests or database. */
import { pathToFileURL } from "node:url";
import { nextObservedForecast } from "@stepmark/core";
import { compareOnlineForecast } from "../src/server/research/online-comparison.ts";
import { forecastAdmissionRule } from "../src/server/research/forecast-admission.ts";
import { currentWeightedSelfRatings } from "../../../packages/core/scripts/compare-habitwalk.mjs";
import { loadForecastStudy } from "../../../packages/core/scripts/compare-online-forecast.mjs";
import { trainingPrefix70 } from "../../../packages/core/src/training-prefix.ts";

// Public SRBAI scores are continuous. Apply the same forward admission check
// as for a direct report, without converting the diary to five product levels.
export function reviewHistory(history) {
  if (history.length < 20) return [];
  if (history.some(({ day, score }, i) => !Number.isSafeInteger(day) ||
      (i && day <= history[i - 1].day) || !Number.isFinite(score) || score < 0 || score > 100))
    throw new Error("INVALID_DIARY");
  const firstTest = trainingPrefix70(history.length);
  const reviews = [];
  const window = forecastAdmissionRule.minimumHoldoutRecords;
  for (let i = firstTest; i < history.length; i++) {
    // The decision is made just after the previous report. Do not even use
    // the next report's date, let alone its score, to decide whether to show it.
    const known = history.slice(Math.max(0, i - 120), i);
    if (known.length < 16 + window || known.at(-1).day - known[0].day < 56) {
      reviews.push({ eligible: false, issued: false });
      continue;
    }
    const forecast = rows => nextObservedForecast(rows.map(row => row.score));
    const current = rows => Math.min(100, currentWeightedSelfRatings(rows));
    const check = known.slice(-window).map((row, j) => {
      const before = known.slice(0, known.length - window + j);
      return { forecast: forecast(before), currentModel: current(before), value: row.score };
    });
    const next = forecast(known);
    const decision = compareOnlineForecast(check, next);
    if (!decision) throw new Error("EXPECTED_MATCHED_CHECK");
    const actual = history[i].score;
    const errors = Object.fromEntries(Object.entries({ ...next, weighted12: current(known) })
      .map(([name, value]) => [name, value - actual]));
    reviews.push({ eligible: true, issued: decision.next !== null, errors });
  }
  return reviews;
}

const average = xs => xs.reduce((sum, x) => sum + x, 0) / xs.length;
const round = value => Number(value.toFixed(5));
export function auditGate(histories) {
  const cohorts = histories.map(reviewHistory).filter(rows => rows.length);
  const total = cohorts.flat().length;
  const summarize = key => {
    const people = cohorts.map(rows => rows.filter(row => row[key])).filter(rows => rows.length);
    const targets = people.flat().length;
    const metrics = !people.length ? null : Object.fromEntries(Object.keys(people[0][0].errors).map(name => {
      const personMean = fn => average(people.map(rows => average(rows.map(row => fn(row.errors[name])))));
      return [name, { mae: round(personMean(Math.abs)), rmse: round(Math.sqrt(personMean(x => x * x))) }];
    }));
    return { people: people.length, targets, metrics };
  };
  const eligible = summarize("eligible");
  const issued = summarize("issued");
  return { includedPeople: cohorts.length, heldOut: total, eligible, issued,
    coverageOfEligible: eligible.targets ? round(issued.targets / eligible.targets) : null,
    coverageOfAll: total ? round(issued.targets / total) : null, productionFormulaChanged: false };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = process.argv[2] ?? "simulation";
  const histories = await loadForecastStudy(source, process.argv.includes("--stdin"));
  console.log(JSON.stringify({ source, ...auditGate(histories) }, null, 2));
}
