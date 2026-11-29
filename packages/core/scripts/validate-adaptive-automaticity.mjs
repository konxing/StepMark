import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  filterAutomaticityDiary,
  fitAutomaticityFilter
} from "../src/research-automaticity-filter.ts";
import { pairedRmseBootstrap } from "../src/research-audit.ts";
import { parseDecayCsv } from "./validate-edgren.mjs";
import { EXPECTED as formationHash, MEMBER, parseRows } from "./validate-fiorella.mjs";
import { comparePerson } from "./compare-automaticity-forecasts.mjs";

const decayHash = "a18c12c2d4208e6d5aa43f0e7f32617bfe92efffdb3016b1cbfa3f091fb36808";
const fitEnd = (rows) => Math.floor(0.7 * rows.length);
const mean = (values) => values.reduce((sum, value) => sum + value, 0) / values.length;
const squaredMean = (errors) => mean(errors.map((error) => error ** 2));
const errors = (rows, predictions) =>
  rows.map((row, index) => predictions[index] - row.automaticity);

function fixedSmoothing(rows, weight) {
  let level = rows[0].automaticity;
  return rows.map(({ automaticity }) => {
    const forecast = level;
    level += weight * (automaticity - level);
    return forecast;
  });
}

function meanPersonMse(histories, forecast) {
  return mean(
    histories.map((rows) => squaredMean(errors(rows, forecast(rows)).slice(fitEnd(rows))))
  );
}

export function calibrate(histories) {
  if (!histories.length) throw new Error("NO_CALIBRATION_HISTORIES");
  const candidates = [];
  for (const processVariance of [0.05, 0.08, 0.12, 0.18, 0.27, 0.4]) {
    for (const gapWeight of [0, 0.25]) {
      for (const outlierCutoff of [1.5, 2.5, 4]) {
        const config = { processVariance, gapWeight, outlierCutoff };
        const loss = meanPersonMse(
          histories,
          (rows) => fitAutomaticityFilter(rows, fitEnd(rows), config).fittedPrediction
        );
        candidates.push({ config, loss });
      }
    }
  }
  const sorted = candidates.sort((a, b) => a.loss - b.loss);
  const fixedCandidates = [0.1, 0.2, 0.3, 0.35, 0.45, 0.55, 0.65, 0.8, 1]
    .map((weight) => ({
      weight,
      loss: meanPersonMse(histories, (rows) => fixedSmoothing(rows, weight))
    }))
    .sort((a, b) => a.loss - b.loss);
  return {
    config: sorted[0].config,
    fixedWeight: fixedCandidates[0].weight,
    candidateRmse: Math.sqrt(sorted[0].loss),
    tunedFixedRmse: Math.sqrt(fixedCandidates[0].loss)
  };
}

export function compareCohort(histories, calibrated) {
  const byPerson = histories.map((rows) => {
    const split = fitEnd(rows);
    const trained = fitAutomaticityFilter(rows, split, calibrated.config);
    const adaptive = errors(rows, trained.fittedPrediction);
    const fixed = errors(rows, fixedSmoothing(rows, 0.35));
    const tuned = errors(rows, fixedSmoothing(rows, calibrated.fixedWeight));
    const shared = errors(rows, filterAutomaticityDiary(rows, calibrated.config));
    const previous = comparePerson(rows.map((row) => row.automaticity)).errors;
    return {
      adaptive: adaptive.slice(split),
      trainingAdaptive: adaptive.slice(1, split),
      trainingFixed: fixed.slice(1, split),
      ...previous,
      fixed: fixed.slice(split),
      tuned: tuned.slice(split),
      shared: shared.slice(split)
    };
  });
  const comparisons = Object.fromEntries(
    ["fixed", "tuned", "shared", "personalized", "last", "median", "mean"].map((baseline) => [
      baseline,
      pairedRmseBootstrap(
        byPerson.map((series) => ({
          baseline: series[baseline],
          candidate: series.adaptive
        }))
      )
    ])
  );
  return {
    participants: histories.length,
    heldOutRatings: byPerson.reduce((sum, row) => sum + row.adaptive.length, 0),
    prefixFitRmse: {
      fixed: Math.sqrt(mean(byPerson.map((row) => squaredMean(row.trainingFixed)))),
      adaptive: Math.sqrt(mean(byPerson.map((row) => squaredMean(row.trainingAdaptive))))
    },
    comparisons
  };
}

function readPinned(path, maxBytes, expected) {
  if (statSync(path).size > maxBytes) throw new Error("PINNED_SOURCE_TOO_LARGE");
  const bytes = readFileSync(path);
  if (bytes.length > maxBytes || createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("PINNED_SOURCE_CHECK_FAILED");
  }
  return bytes;
}

function diaryHistories(byPerson) {
  return [...byPerson.values()]
    .map((rows) =>
      rows
        .filter((row) => row.automaticity !== null)
        .map(({ day, automaticity }) => ({ day, automaticity }))
        .sort((a, b) => a.day - b.day)
    )
    .filter((rows) => rows.length >= 10);
}

export function chooseEdgrenPartitions(people) {
  const calibration = new Map();
  const holdout = new Map();
  for (const [id, { rows }] of people) {
    const bucket = Number.parseInt(id.slice(2, 10), 16) % 10;
    (bucket < 7 ? calibration : holdout).set(id, rows);
  }
  return { calibration: diaryHistories(calibration), holdout: diaryHistories(holdout) };
}

function readFormation(path) {
  const bytes = readPinned(path, 32_000_000, formationHash);
  const csv = execFileSync(
    "python",
    [
      "-c",
      "import io, sys, zipfile; z = zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read())); sys.stdout.buffer.write(z.read(sys.argv[1]))",
      MEMBER
    ],
    { input: bytes, encoding: "utf8", maxBuffer: 12_000_000, timeout: 15_000 }
  );
  const byMeasure = parseRows(csv);
  return [...byMeasure.entries()].map(([measure, records]) => {
    const people = new Map();
    for (const row of records) {
      const rows = people.get(row.participantId) ?? [];
      rows.push(row);
      people.set(row.participantId, rows);
    }
    return { measure, histories: diaryHistories(people) };
  });
}

function run() {
  const [edgrenPath, fiorellaPath] = process.argv.slice(2);
  if (!edgrenPath || !fiorellaPath)
    throw new Error("Pass the pinned Edgren CSV and Fiorella ZIP paths.");
  const decay = parseDecayCsv(readPinned(edgrenPath, 1_000_000, decayHash).toString("utf8"));
  const { calibration, holdout } = chooseEdgrenPartitions(decay.people);
  const fitted = calibrate(calibration);
  const external = readFormation(fiorellaPath);
  const report = {
    model: "robust-local-level-shrunk-v1",
    endpoint: "next observed 0–100 self-report, scored before consuming its value",
    training: {
      edgrenSha256: decayHash,
      participants: calibration.length,
      split:
        "Pinned pseudonym digest prefix mod 10 below 7 is calibration; within person first 70% fits individual weights",
      ...fitted
    },
    edgrenHoldout: compareCohort(holdout, fitted),
    fiorella: {
      osfRevision: 3,
      archiveSha256: formationHash,
      groups: external.map(({ measure, histories }) => ({
        measure,
        ...compareCohort(histories, fitted)
      }))
    }
  };
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
