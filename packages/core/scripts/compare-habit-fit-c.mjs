import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, cpus, platform, release, arch } from "node:os";
import { join, resolve } from "node:path";
import { fitHabitStateGrid } from "../src/habit-state-space.ts";
import { summarizeLatencies } from "./benchmark-stats.mjs";

const DAY = 86_400_000;
const repeats = Number(process.argv.find((v) => v.startsWith("--repeats="))?.slice(10) ?? 30);
const warmup = Number(process.argv.find((v) => v.startsWith("--warmup="))?.slice(9) ?? 5);
const output = resolve(
  process.cwd(),
  process.argv.find((v) => v.startsWith("--output="))?.slice(9) ??
    "docs/validation/evidence/habit-fit-engine-comparison.json"
);
const sourcePath = resolve("packages/core/native/habit_state_fit.c");

const levels = [1, 3, 2, 4, 2, 3, 4, 1];
const transitions = ["reinforcement", "decline", "recovery", "none", "reinforcement", "none"];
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
  return Array.from({ length: count }, (_, index) => ({
    atMs: index * DAY,
    level: levels[index % levels.length],
    transition: transitions[index % transitions.length]
  }));
}

function fixtureText(rows) {
  return [
    String(rows.length),
    ...rows.map((row) => `${row.atMs} ${row.level} ${row.transition}`)
  ].join("\n");
}

function parseNativeJson(stdout) {
  const trimmed = stdout.trim();
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start < 0 || end < start)
    throw new Error(`native output is not JSON: ${trimmed.slice(0, 200)}`);
  return JSON.parse(trimmed.slice(start, end + 1));
}

const toolchain = spawnSync("gcc", ["--version"], { encoding: "utf8" });
if (toolchain.status !== 0) {
  console.error("gcc is required for the native comparison; record the environment block instead.");
  process.exit(2);
}

const workdir = mkdtempSync(join(tmpdir(), "stepmark-fit-c-"));
const binary = join(workdir, process.platform === "win32" ? "habit_fit.exe" : "habit_fit");
const compileArgs = [
  "-std=c11",
  "-O2",
  "-Wall",
  "-Wextra",
  "-fstack-protector-strong",
  sourcePath,
  "-o",
  binary,
  "-lm"
];
const compiled = spawnSync("gcc", compileArgs, { encoding: "utf8" });
if (compiled.status !== 0) {
  console.error(compiled.stderr || compiled.stdout);
  rmSync(workdir, { recursive: true, force: true });
  process.exit(3);
}
const sanitizer = spawnSync(
  "gcc",
  ["-std=c11", "-O1", "-fsanitize=undefined", sourcePath, "-o", join(workdir, "ubsan"), "-lm"],
  { encoding: "utf8" }
);
let sanitizerRun = { status: "unavailable", detail: null };
if (sanitizer.status === 0) {
  const fixturePath = join(workdir, "fixture-500.txt");
  writeFileSync(fixturePath, fixtureText(observationsFor(500)));
  const run = spawnSync(join(workdir, "ubsan"), [fixturePath, "1", "1", "0"], {
    encoding: "utf8"
  });
  sanitizerRun = {
    status: run.status === 0 ? "passed" : "failed",
    detail: run.status === 0 ? null : (run.stderr || "").slice(0, 2000)
  };
}

const workloads = [12, 50, 100, 500];
const rows = [];
let maxAbsParameterDiff = 0;
let maxAbsSdDiff = 0;

for (const count of workloads) {
  const observations = observationsFor(count);
  const inputPath = join(workdir, `fixture-${count}.txt`);
  writeFileSync(inputPath, fixtureText(observations));
  for (const fineGrid of [false, true]) {
    const label = fineGrid ? "fine" : "coarse";
    const golden = fitHabitStateGrid(observations, prior, prior, { fineGrid });
    const nativeRun = spawnSync(
      binary,
      [inputPath, fineGrid ? "1" : "0", String(repeats), String(warmup)],
      { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }
    );
    if (nativeRun.status !== 0) throw new Error(`native run failed: ${nativeRun.stderr}`);
    const native = parseNativeJson(nativeRun.stdout);

    const keys = ["alpha", "beta", "rho"];
    let rowParameterDiff = 0;
    let rowSdDiff = 0;
    for (const key of keys) {
      rowParameterDiff = Math.max(rowParameterDiff, Math.abs(native[key] - golden.parameters[key]));
      if (golden.posteriorSd[key] !== undefined) {
        rowSdDiff = Math.max(rowSdDiff, Math.abs(native[`sd_${key}`] - golden.posteriorSd[key]));
      }
    }
    maxAbsParameterDiff = Math.max(maxAbsParameterDiff, rowParameterDiff);
    maxAbsSdDiff = Math.max(maxAbsSdDiff, rowSdDiff);
    if (rowParameterDiff > 1e-9 || rowSdDiff > 1e-9) {
      throw new Error(`numeric mismatch at ${label}@${count}: ${rowParameterDiff}/${rowSdDiff}`);
    }
    if (native.fitted !== (golden.fitted ? 1 : 0)) {
      throw new Error(`fitted mismatch at ${label}@${count}`);
    }
    if (native.fitted_keys !== golden.fittedKeys.join(",")) {
      throw new Error(`fittedKeys mismatch at ${label}@${count}: ${native.fitted_keys}`);
    }

    const tsSamples = [];
    for (let index = 0; index < warmup; index++)
      fitHabitStateGrid(observations, prior, prior, { fineGrid });
    for (let index = 0; index < repeats; index++) {
      const started = process.hrtime.bigint();
      fitHabitStateGrid(observations, prior, prior, { fineGrid });
      tsSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    const nativeSamples = native.times_ms;
    if (!Array.isArray(nativeSamples) || nativeSamples.length !== repeats) {
      throw new Error(`native timing sample count mismatch at ${label}@${count}`);
    }
    rows.push({
      observations: count,
      grid: label,
      equivalence: {
        fitted: true,
        keys: golden.fittedKeys,
        maxAbsParameterDiff: rowParameterDiff,
        maxAbsSdDiff: rowSdDiff,
        tolerance: 1e-9
      },
      ts: summarizeLatencies(tsSamples),
      c: summarizeLatencies(nativeSamples),
      p95Gain: 1 - summarizeLatencies(nativeSamples).p95Ms / summarizeLatencies(tsSamples).p95Ms
    });
  }
}

const equivalencePassed = maxAbsParameterDiff <= 1e-9 && maxAbsSdDiff <= 1e-9;
const summary = {
  synthetic: false,
  note: "Same-input, same-grid TS vs C comparison on a synthetic workload curve; not user validation. Linux/Windows reproducibility and Worker integration remain unverified.",
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? null,
    gcc: (toolchain.stdout || "").split("\n")[0] ?? null,
    compileArgs,
    undefinedBehaviorSanitizer: sanitizerRun.status
  },
  repeats,
  warmup,
  prior,
  equivalence: {
    passed: equivalencePassed,
    tolerance: 1e-9,
    maxAbsParameterDiff,
    maxAbsSdDiff
  },
  migrationGate: {
    p95GainRatio: 0.25,
    passesPerformanceGate: rows.every((row) => row.p95Gain >= 0.25),
    safetyGate: sanitizerRun.status,
    decision: "pending_build_and_worker_integration"
  },
  rows
};

writeFileSync(output, `${JSON.stringify(summary, null, 2)}\n`);
rmSync(workdir, { recursive: true, force: true });
console.log(
  JSON.stringify(
    {
      equivalence: summary.equivalence,
      rows: rows.map((row) => ({
        w: `${row.grid}@${row.observations}`,
        tsP95: row.ts.p95Ms,
        cP95: row.c.p95Ms,
        gain: Number(row.p95Gain.toFixed(3))
      }))
    },
    null,
    2
  )
);
if (!equivalencePassed) process.exit(4);
