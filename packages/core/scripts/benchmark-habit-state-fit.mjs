import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { cpus, platform, release, arch } from "node:os";
import { assimilateHabitRating, fitHabitStateGrid } from "../src/habit-state-space.ts";
import { summarizeLatencies } from "./benchmark-stats.mjs";

function argument(name, fallback = null) {
  const prefix = `--${name}=`;
  return (
    process.argv
      .slice(2)
      .find((value) => value.startsWith(prefix))
      ?.slice(prefix.length) ?? fallback
  );
}

const repeats = Number(argument("repeats", "30"));
const warmup = Number(argument("warmup", "5"));
// Evidence lives at the repo root regardless of npm workspace cwd.
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const output = resolve(
  repoRoot,
  argument("output", "docs/validation/evidence/habit-state-fit-benchmark.json")
);
if (!Number.isInteger(repeats) || repeats < 5 || repeats > 1000) {
  throw new Error("invalid --repeats (expect 5..1000)");
}
if (!Number.isInteger(warmup) || warmup < 0 || warmup > 1000) {
  throw new Error("invalid --warmup (expect 0..1000)");
}

// Synthetic only: a fixed workload curve for engine budgeting, not user validation.
const workloads = [12, 50, 100, 500];
const levels = [1, 3, 2, 4, 2, 3, 4, 1];
const transitions = ["reinforcement", "decline", "recovery", "none", "reinforcement", "none"];
const DAY = 86_400_000;
const prior = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5]
};

function observationsFor(count) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    rows.push({
      atMs: index * DAY,
      level: levels[index % levels.length],
      transition: transitions[index % transitions.length]
    });
  }
  return rows;
}

function nextObservationCount(count) {
  return Math.min(500, count);
}

function timeMs(start) {
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function runFit(observations, fineGrid) {
  const start = process.hrtime.bigint();
  const fit = fitHabitStateGrid(observations, prior, prior, { fineGrid });
  return { fit, elapsedMs: timeMs(start) };
}

function runAssimilation(observations) {
  let state = { mean: 1, variance: 0.5, lastEvidenceAtMs: null };
  const samples = [];
  for (const row of observations) {
    const start = process.hrtime.bigint();
    state = assimilateHabitRating(state, prior, row).state;
    samples.push(timeMs(start));
  }
  return samples;
}

const results = [];
for (const requested of workloads) {
  const observations = observationsFor(nextObservationCount(requested));
  const distinctDays = new Set(observations.map((row) => Math.floor(row.atMs / DAY))).size;
  for (const fineGrid of [false, true]) {
    for (let index = 0; index < warmup; index++) runFit(observations, fineGrid);
    const samples = [];
    let firstFitted = null;
    let lastFitted = null;
    for (let index = 0; index < repeats; index++) {
      const { fit, elapsedMs } = runFit(observations, fineGrid);
      const snapshot = JSON.stringify({ parameters: fit.parameters, fittedKeys: fit.fittedKeys });
      if (index === 0) firstFitted = snapshot;
      lastFitted = snapshot;
      samples.push(elapsedMs);
    }
    results.push({
      observations: observations.length,
      distinctDays,
      grid: fineGrid ? "fine" : "coarse",
      deterministic: firstFitted !== null && firstFitted === lastFitted,
      fit: summarizeLatencies(samples)
    });
  }

  for (let index = 0; index < warmup; index++) runAssimilation(observations);
  const assimilationSamples = [];
  for (let index = 0; index < repeats; index++) {
    assimilationSamples.push(...runAssimilation(observations));
  }
  results.push({
    observations: observations.length,
    distinctDays,
    grid: "assimilate-single-observation",
    deterministic: true,
    fit: summarizeLatencies(assimilationSamples)
  });
}

const report = {
  synthetic: true,
  note: "Synthetic latency curve for engine budgeting only; not user validation and not a native-vs-TS comparison.",
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? null
  },
  repeats,
  warmup,
  prior,
  workloads,
  results,
  thresholds: {
    singleStateUpdateP95Ms: 10,
    nativeMigrationP95GainRatio: 0.25,
    nativeComparisonPerformed: false
  }
};

mkdirSync(dirname(output), { recursive: true });
writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
console.log(JSON.stringify({ output, results }, null, 2));
