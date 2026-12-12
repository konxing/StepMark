/** Public aggregate experiments only. Never print a person's diary. */
import { pathToFileURL } from "node:url";
import { scoreDiary, loadForecastStudy } from "./compare-online-forecast.mjs";
import { pairedRmseBootstrap } from "../src/research-audit.ts";
import { replayDiaryLevel, levelReplayPolicy } from "../src/research-robust-level.ts";
import { trainingPrefix70 } from "../src/training-prefix.ts";

const avg = xs => xs.reduce((a, b) => a + b, 0) / xs.length;
const round = value => Number(value.toFixed(5));

export function matchedErrors(history) {
  const baseline = scoreDiary(history);
  if (!baseline) return null;
  const replay = replayDiaryLevel(history);
  const start = trainingPrefix70(history.length);
  const errors = name => history.slice(start).map(({ score }, j) => replay[start + j - 1][name] - score);
  return { ...baseline, kalman: errors("kalman"), wolf: errors("wolf") };
}

export function benchmarkLevel(histories) {
  const all = histories.map(matchedErrors).filter(Boolean);
  if (!all.length) throw new Error("NO_ELIGIBLE_HISTORIES");
  const names = Object.keys(all[0]);
  const summarize = name => {
    const people = all.map(row => row[name]);
    const rmse = slice => Math.sqrt(avg(people.map(errors => avg(slice(errors).map(x => x * x)))));
    return {
      mae: avg(people.map(errors => avg(errors.map(Math.abs)))),
      rmse: rmse(xs => xs),
      early: rmse(xs => xs.slice(0, Math.floor(xs.length / 2))),
      late: rmse(xs => xs.slice(Math.floor(xs.length / 2)))
    };
  };
  const metrics = Object.fromEntries(names.map(name => [name, summarize(name)]));
  const comparisons = {};
  for (const name of names.filter(name => name !== "wolf")) {
    const { improvement, ci95 } = pairedRmseBootstrap(all.map(row => ({ baseline: row[name], candidate: row.wolf })));
    const win = all.length >= 20 && ci95?.low > 0 &&
      ["mae", "early", "late"].every(k => metrics.wolf[k] < metrics[name][k]);
    comparisons[name] = { improvement, ci95, win };
  }
  const targets = all.reduce((n, row) => n + row.wolf.length, 0);
  const possible = histories.filter(h => h.length >= 20).reduce((n, h) => n + h.length - trainingPrefix70(h.length), 0);
  return { participants: histories.length, included: all.length, targets, possible,
    metrics: Object.fromEntries(names.map(name => [name,
      Object.fromEntries(Object.entries(metrics[name]).map(([k, v]) => [k, round(v)]))])),
    comparisons, stableWin: Object.values(comparisons).every(x => x.win),
    productionFormulaChanged: false };
}

// Same first surprise. One sequence returns to 25 and the other stays at 75.
// Score each next prediction just after the latest known report.
export function stressTest() {
  const before = Array(28).fill(25);
  const run = tail => {
    const history = [...before, ...tail].map((score, day) => ({ day, score }));
    const start = trainingPrefix70(history.length);
    if (start !== before.length) throw new Error("CHANGE_MUST_START_AT_HOLDOUT");
    return Object.fromEntries(Object.entries(matchedErrors(history))
      .map(([name, errors]) => [name, errors.map((err, i) => err + tail[i])]));
  };
  const spike = run([75, ...Array(11).fill(25)]);
  const shift = run(Array(12).fill(75));
  return Object.fromEntries(Object.keys(spike).map(name => {
    const half = shift[name].findIndex(x => x >= 50);
    return [name, { afterOneReport: round(spike[name][1]),
      postSpikeMae: round(avg(spike[name].slice(1).map(x => Math.abs(x - 25)))),
      observationsToHalfShift: half < 0 ? null : half,
      shiftMae: round(avg(shift[name].map(x => Math.abs(x - 75)))) }];
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const source = process.argv[2] ?? "simulation";
  const histories = await loadForecastStudy(source, process.argv.includes("--stdin"));
  console.log(JSON.stringify({ source, policy: levelReplayPolicy, ...benchmarkLevel(histories),
    ...(source === "simulation" ? { stress: stressTest() } : {}) }, null, 2));
}
