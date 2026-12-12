import { trainingPrefix70 } from "../src/training-prefix.ts";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { pairedRmseBootstrap } from "../src/research-audit.ts";
import { fetchStudy, parseDecayCsv } from "./validate-edgren.mjs";

const hash = "a18c12c2d4208e6d5aa43f0e7f32617bfe92efffdb3016b1cbfa3f091fb36808";
const rates = [0.1, 0.35, 0.65, 1];
const fixedRate = 0.35;

function forecasts(scores, weight) {
  let estimate = scores[0];
  return scores.map((score) => {
    const prediction = estimate;
    estimate += weight * (score - estimate);
    return prediction;
  });
}

// Select once per participant using only past one-step prediction errors.
// The subsequent holdout may update the state, but never the chosen weight.
export function comparePerson(scores) {
  if (scores.length < 10) return null;
  const holdoutFrom = trainingPrefix70(scores.length);
  const train = scores.slice(0, holdoutFrom);
  const losses = rates.map((weight) => {
    const predictions = forecasts(train, weight);
    const loss = train
      .slice(1)
      .reduce((sum, actual, i) => sum + (actual - predictions[i + 1]) ** 2, 0);
    return { weight, loss };
  });
  const chosen = losses.reduce((best, row) => (row.loss < best.loss ? row : best)).weight;
  const personalized = forecasts(scores, chosen);
  const fixed = forecasts(scores, fixedRate);
  const errors = { personalized: [], fixed: [], last: [], median: [], mean: [] };
  for (let i = holdoutFrom; i < scores.length; i++) {
    const history = scores.slice(0, i);
    const recent = history.slice(-5).sort((a, b) => a - b);
    const mid = Math.floor(recent.length / 2);
    errors.median.push(
      (recent.length % 2 ? recent[mid] : (recent[mid - 1] + recent[mid]) / 2) - scores[i]
    );
    errors.mean.push(history.reduce((sum, value) => sum + value, 0) / history.length - scores[i]);
    errors.last.push(history.at(-1) - scores[i]);
    errors.fixed.push(fixed[i] - scores[i]);
    errors.personalized.push(personalized[i] - scores[i]);
  }
  return { chosen, errors };
}

export function compareStudy(parsed) {
  const series = [];
  for (const { rows } of parsed.people.values()) {
    const ordered = [...rows].sort((a, b) => a.day - b.day);
    if (ordered.some((row, i) => row.day === ordered[i - 1]?.day)) throw new Error("DUPLICATE_DAY");
    const result = comparePerson(
      ordered.filter((row) => row.automaticity !== null).map((row) => row.automaticity)
    );
    if (result) series.push(result.errors);
  }
  const comparisons = {};
  for (const baseline of ["fixed", "last", "median", "mean"]) {
    comparisons[baseline] = pairedRmseBootstrap(
      series.map((row) => ({
        baseline: row[baseline],
        candidate: row.personalized
      }))
    );
  }
  return {
    source: "https://osf.io/sngu4/",
    sha256: hash,
    observed: parsed.observed,
    missing: parsed.missing,
    participants: series.length,
    heldOutRatings: series.reduce((sum, row) => sum + row.personalized.length, 0),
    scale: "0-100 SRBAI composite",
    endpoint: "next observed rating",
    comparisons
  };
}

async function main() {
  let csv;
  if (process.argv.includes("--stdin")) {
    const chunks = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += chunk.length;
      if (size > 1_000_000) throw new Error("FILE_TOO_LARGE");
      chunks.push(chunk);
    }
    const bytes = Buffer.concat(chunks);
    if (createHash("sha256").update(bytes).digest("hex") !== hash)
      throw new Error("DATA_SOURCE_CHANGED");
    csv = bytes.toString("utf8");
  } else csv = await fetchStudy();
  console.log(JSON.stringify(compareStudy(parseDecayCsv(csv)), null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
