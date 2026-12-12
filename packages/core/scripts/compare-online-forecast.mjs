import { trainingPrefix70 } from "../src/training-prefix.ts";
/** Public research and simulation only. Write aggregate results, never diaries. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { nextObservedForecast, onlineForecastPolicy } from "../src/online-forecast.ts";
import { pairedRmseBootstrap } from "../src/research-audit.ts";
import { simulateOrdinalStateSpace } from "../src/research-ordinal-state-space.ts";
import { currentWeightedSelfRatings, parseHabitWalk } from "./compare-habitwalk.mjs";
import { fetchStudy, parseDecayCsv } from "./validate-edgren.mjs";

const average = values => values.reduce((a, b) => a + b) / values.length;
const round = value => Number(value.toFixed(5));
const candidates = ["last", "median", "slow", "standard", "fast", "weighted12", "combined"];

export function scoreDiary(history) {
  if (history.length < 20) return null;
  if (history.some(({ day, score }, i) => !Number.isSafeInteger(day) || (i && history[i - 1].day >= day) ||
      !Number.isFinite(score) || score < 0 || score > 100)) throw new Error("INVALID_DIARY");
  const split = trainingPrefix70(history.length);
  const errors = Object.fromEntries(candidates.map(name => [name, []]));
  for (let i = split; i < history.length; i++) {
    const prior = history.slice(0, i);
    // Floating point summation can take a weighted mean of all 100s a few
    // ulps outside its input range. Preserve the strict paired error audit.
    const forecasts = { ...nextObservedForecast(prior.map(row => row.score)),
      weighted12: Math.min(100, currentWeightedSelfRatings(prior)) };
    for (const name of candidates) errors[name].push(forecasts[name] - history[i].score);
  }
  return errors;
}

function describe(errors) {
  return {
    mae: round(average(errors.map(rows => average(rows.map(Math.abs))))),
    bias: round(average(errors.map(average))),
    rmse: round(Math.sqrt(average(errors.map(rows => average(rows.map(x => x * x))))))
  };
}

export function compareDiaries(histories) {
  const accepted = histories.map(scoreDiary).filter(Boolean);
  if (!accepted.length) throw new Error("NO_ELIGIBLE_HISTORIES");
  const metrics = Object.fromEntries(candidates.map(name => {
    const errors = accepted.map(person => person[name]);
    return [name, { ...describe(errors),
      earlyRmse: describe(errors.map(series => series.slice(0, Math.floor(series.length / 2)))).rmse,
      lateRmse: describe(errors.map(series => series.slice(Math.floor(series.length / 2)))).rmse }];
  }));
  const comparisons = Object.fromEntries(candidates.filter(name => name !== "combined").map(name => {
    const paired = pairedRmseBootstrap(accepted.map(row => ({ baseline: row[name], candidate: row.combined })));
    const win = accepted.length >= 20 && paired.ci95?.low > 0 && metrics.combined.mae < metrics[name].mae &&
      metrics.combined.earlyRmse < metrics[name].earlyRmse && metrics.combined.lateRmse < metrics[name].lateRmse;
    return [name, { improvement: paired.improvement, ci95: paired.ci95, win }];
  }));
  return { participants: histories.length, eligible: accepted.length,
    targets: accepted.reduce((n, row) => n + row.last.length, 0), metrics, comparisons,
    stableWin: Object.values(comparisons).every(c => c.win), productionFormulaChanged: false };
}

export async function loadForecastStudy(source, fromStdin) {
  if (fromStdin && source !== "habitwalk") throw new Error("STDIN_ONLY_FOR_PINNED_HABITWALK_FILE");
  if (source === "habitwalk") {
    const protocol = JSON.parse(await readFile(new URL("../../../docs/validation/scoring-accuracy-round1/habitwalk-protocol.json", import.meta.url), "utf8"));
    const response = fromStdin ? null : await fetch(protocol.source.download, { signal: AbortSignal.timeout(45000) });
    if (response && !response.ok) throw new Error("HABITWALK_HTTP_" + response.status);
    const chunks = [];
    let size = 0;
    for await (const chunk of response ? response.body : process.stdin) {
      size += chunk.length;
      if (size > protocol.source.bytes) throw new Error("HABITWALK_SOURCE_CHANGED");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (bytes.length !== protocol.source.bytes || createHash("sha256").update(bytes).digest("hex") !== protocol.source.sha256)
      throw new Error("HABITWALK_SOURCE_CHANGED");
    return parseHabitWalk(bytes.toString("utf8")).histories;
  }
  if (source === "edgren") {
    const study = parseDecayCsv(await fetchStudy());
    return [...study.people.values()].map(person => person.rows.filter(row => row.automaticity !== null)
      .map(row => ({ day: row.day, score: row.automaticity })).sort((a, b) => a.day - b.day));
  }
  if (source !== "simulation") throw new Error("EXPECTED_simulation_habitwalk_OR_edgren");
  const rows = simulateOrdinalStateSpace({ persons: 100, days: 60, seed: 20261212, q: 0.05,
    discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] });
  const people = new Map();
  for (const row of rows) {
    if (row.level === null) continue;
    const history = people.get(row.personId) ?? [];
    history.push({ day: row.atMs / 86400000, score: 25 * row.level });
    people.set(row.personId, history);
  }
  return [...people.values()];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = process.argv[2] ?? "simulation";
  const histories = await loadForecastStudy(source, process.argv.includes("--stdin"));
  console.log(JSON.stringify({ source, policy: onlineForecastPolicy, ...compareDiaries(histories) }, null, 2));
}
