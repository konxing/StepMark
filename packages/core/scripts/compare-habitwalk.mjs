import { trainingPrefix70 } from "../src/training-prefix.ts";
/** Public offline research only; no StepMark DB, AI, account, or production policy writes. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { pairedRmseBootstrap } from "../src/research-audit.ts";

const protocolUrl = new URL("../../../docs/validation/scoring-accuracy-round1/habitwalk-protocol.json", import.meta.url);
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const rounded = (value) => Number(value.toFixed(6));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : mean([sorted[middle - 1], sorted[middle]]);
};

function csvRows(text) {
  const rows = [], row = [];
  let cell = "", quoted = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (char === '"') {
      if (quoted && text[index + 1] === '"') { cell += '"'; index++; }
      else quoted = !quoted;
    } else if (!quoted && (char === "," || char === "\n")) {
      row.push(cell.replace(/\r$/, "")); cell = "";
      if (char === "\n") { if (row.some((value) => value !== "")) rows.push([...row]); row.length = 0; }
    } else cell += char;
  }
  if (quoted) throw new Error("CSV_QUOTE_UNCLOSED");
  if (cell || row.length) { row.push(cell.replace(/\r$/, "")); rows.push(row); }
  return rows;
}

export function parseHabitWalk(text) {
  const [header, ...rows] = csvRows(text);
  const columns = ["id", "int_day", "ema.srbai.tot"].map((name) => header.indexOf(name));
  if (columns.some((index) => index < 0)) throw new Error("HABITWALK_SCHEMA_MISMATCH");
  const people = new Map();
  let missingRows = 0;
  for (const row of rows) {
    if (row.length !== header.length) throw new Error("HABITWALK_ROW_SHAPE");
    const [id, rawDay, rawScore] = columns.map((index) => row[index]);
    const day = Number(rawDay);
    if (!id || !Number.isSafeInteger(day) || day < 1) throw new Error("HABITWALK_ID_OR_DAY");
    const missing = rawScore === "" || rawScore === "NA";
    const score = missing ? null : Number(rawScore);
    if (score !== null && (!Number.isFinite(score) || score < 1 || score > 5)) throw new Error("HABITWALK_SCORE_RANGE");
    if (missing) missingRows++;
    const days = people.get(id) ?? new Map();
    const values = days.get(day) ?? [];
    values.push(score === null ? null : (score - 1) * 25);
    days.set(day, values); people.set(id, days);
  }
  let duplicateDayRows = 0, conflictingDays = 0, missingDays = 0;
  const histories = [];
  for (const days of people.values()) {
    const history = [];
    for (const [day, scores] of days) {
      duplicateDayRows += scores.length - 1;
      const unique = [...new Set(scores.filter((value) => value !== null))];
      if (unique.length > 1) { conflictingDays++; continue; }
      if (!unique.length) { missingDays++; continue; }
      history.push({ day, score: unique[0] });
    }
    histories.push(history.sort((a, b) => a.day - b.day));
  }
  return { histories, quality: { rows: rows.length, participants: people.size, missingRows,
    duplicateDayRows, conflictingDays, missingDays,
    observedDistinctDays: histories.reduce((sum, history) => sum + history.length, 0) } };
}

/** Same 12-day window / 35-day half-life as current automaticitySignal; continuous research adaptation. */
export function currentWeightedSelfRatings(history) {
  const prior = history.slice(-12);
  const latest = prior.at(-1).day;
  const weights = prior.map(({ day }) => 0.5 ** ((latest - day) / 35));
  return prior.reduce((sum, row, index) => sum + row.score * weights[index], 0) /
    weights.reduce((sum, weight) => sum + weight, 0);
}

export function habitWalkPersonForecasts(history) {
  if (history.length < 20) return null;
  const holdoutFrom = trainingPrefix70(history.length);
  const errors = { lastSelfRating: [], recentThreeMedian: [], currentWeightingAdaptation: [] };
  const predictions = [];
  for (let index = holdoutFrom; index < history.length; index++) {
    const prior = history.slice(0, index);
    const values = { lastSelfRating: prior.at(-1).score,
      recentThreeMedian: median(prior.slice(-3).map(({ score }) => score)),
      currentWeightingAdaptation: currentWeightedSelfRatings(prior) };
    predictions.push(values);
    for (const [name, prediction] of Object.entries(values)) errors[name].push(prediction - history[index].score);
  }
  return { holdoutFrom, predictions, errors };
}

function errorSummary(series) {
  return { mae: rounded(mean(series.map((errors) => mean(errors.map(Math.abs))))),
    rmse: rounded(Math.sqrt(mean(series.map((errors) => mean(errors.map((error) => error ** 2)))))),
    bias: rounded(mean(series.map(mean))) };
}

export function compareHabitWalk(parsed) {
  const series = parsed.histories.map(habitWalkPersonForecasts).filter(Boolean);
  if (!series.length) throw new Error("HABITWALK_NO_ELIGIBLE_SERIES");
  const names = ["lastSelfRating", "recentThreeMedian", "currentWeightingAdaptation"];
  const metrics = Object.fromEntries(names.map((name) => [name, errorSummary(series.map(({ errors }) => errors[name]))]));
  const comparisons = Object.fromEntries(names.slice(0, 2).map((name) => {
    const paired = pairedRmseBootstrap(series.map(({ errors }) => ({ baseline: errors[name], candidate: errors.currentWeightingAdaptation })));
    const halves = [0, 1].map((half) => {
      const cut = (errors) => { const middle = Math.floor(errors.length / 2); return half === 0 ? errors.slice(0, middle) : errors.slice(middle); };
      return { half: half === 0 ? "early" : "late",
        baseline: errorSummary(series.map(({ errors }) => cut(errors[name]))),
        weighted: errorSummary(series.map(({ errors }) => cut(errors.currentWeightingAdaptation))) };
    });
    return [name, { paired, halves, stableWin: series.length >= 20 && paired.ci95?.low > 0 &&
      halves.every(({ baseline, weighted }) => weighted.rmse < baseline.rmse) }];
  }));
  return { material: "real_public_offline_habitwalk", quality: parsed.quality,
    evaluatedParticipants: series.length, excludedParticipants: parsed.histories.length - series.length,
    matchedHoldoutRecords: series.reduce((sum, { errors }) => sum + errors.lastSelfRating.length, 0),
    metrics, comparisons, stableAgainstBothSimpleMethods: Object.values(comparisons).every(({ stableWin }) => stableWin),
    productionFormulaChanged: false,
    interpretation: "Descriptive continuous-SRBAI recency comparison, not StepMark one-item calibration, causal habit formation, or an ability-improvement threshold." };
}

async function main() {
  const protocolBytes = await readFile(protocolUrl);
  const protocol = JSON.parse(protocolBytes.toString("utf8"));
  const protocolSha256 = createHash("sha256").update(protocolBytes).digest("hex");
  const protocolReadBeforeDownloadAt = new Date().toISOString();
  const input = process.argv.indexOf("--input");
  let bytes;
  if (input >= 0) bytes = await readFile(process.argv[input + 1]);
  else {
    const response = await fetch(protocol.source.download, { signal: AbortSignal.timeout(60000) });
    if (!response.ok) throw new Error(`HABITWALK_HTTP_${response.status}`);
    bytes = Buffer.from(await response.arrayBuffer());
  }
  const actualSha256 = createHash("sha256").update(bytes).digest("hex");
  if (actualSha256 !== protocol.source.sha256 || bytes.length !== protocol.source.bytes) throw new Error("HABITWALK_SOURCE_CHANGED");
  const result = { protocolVersion: protocol.version, protocolSha256, protocolReadBeforeDownloadAt,
    source: protocol.source, ...compareHabitWalk(parseHabitWalk(bytes.toString("utf8"))) };
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => { process.stderr.write(error.message + "\n"); process.exitCode = 1; });
}
