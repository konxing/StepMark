import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, platform, release, arch } from "node:os";
import { resolve } from "node:path";
import { fitHabitStateGrid } from "../src/habit-state-space.ts";
import { preparePersonalHabitFit } from "../src/personal-fitting.ts";
import { summarizeLatencies } from "./benchmark-stats.mjs";

const coreRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(coreRoot, "../..");
const DAY = 86_400_000;
const repeats = Number(process.argv.find((value) => value.startsWith("--repeats="))?.slice(10) ?? 30);
const warmup = Number(process.argv.find((value) => value.startsWith("--warmup="))?.slice(9) ?? 5);
if (!Number.isInteger(repeats) || repeats < 1 || repeats > 1000 ||
    !Number.isInteger(warmup) || warmup < 0 || warmup > 1000) {
  throw new Error("invalid repeats or warmup");
}
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
const output = outputArgument
  ? resolve(process.cwd(), outputArgument.slice(9))
  : resolve(repositoryRoot, "docs/validation/evidence/habit-fit-engine-comparison.json");
const engineVersion = "stepmark-habit-fit-c17-v1";
const binary = resolve(
  coreRoot,
  "native/bin",
  process.platform === "win32" ? `${engineVersion}.exe` : engineVersion
);
if (!existsSync(binary)) {
  throw new Error("run node packages/core/scripts/build-habit-fit-c.mjs --test first");
}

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

function requestText(requestId, observations, fineGrid, maxThreads = 1, parameterPrior = prior, incumbent = prior) {
  return JSON.stringify({
    protocolVersion: 1,
    requestId,
    operation: "fit",
    request: {
      observations: observations.map((row) => ({
        atMs: row.atMs,
        level: row.level ?? -1,
        transition: row.transition
      })),
      prior: parameterPrior,
      incumbent,
      fineGrid,
      maxThreads
    }
  });
}

function runNative(lines) {
  const run = spawnSync(binary, [], {
    input: `${lines.join("\n")}\n`,
    encoding: "utf8",
    shell: false,
    maxBuffer: 16 * 1024 * 1024
  });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(`native process failed: ${run.stderr || run.stdout}`);
  const responses = run.stdout.trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
  if (responses.length !== lines.length) {
    throw new Error(`native response count ${responses.length} != ${lines.length}`);
  }
  return responses;
}

function assertFiniteResult(response) {
  if (!response.ok || response.protocolVersion !== 1 || response.engineVersion !== engineVersion) {
    throw new Error(`native response envelope mismatch: ${JSON.stringify(response)}`);
  }
  const numbers = [
    ...Object.values(response.result.parameters),
    ...Object.values(response.result.posteriorSd),
    response.elapsedMs
  ].flat();
  if (numbers.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("native response contains a non-finite value");
  }
}

function compareResult(nativeResponse, golden, label) {
  assertFiniteResult(nativeResponse);
  const native = nativeResponse.result;
  if (native.fitted !== golden.fitted || native.reason !== golden.reason ||
      native.evidenceCount !== golden.evidenceCount || native.distinctDays !== golden.distinctDays) {
    throw new Error(`fit metadata mismatch at ${label}: ${JSON.stringify({ native, golden })}`);
  }
  if (native.fittedKeys.join(",") !== golden.fittedKeys.join(",")) {
    throw new Error(`fittedKeys mismatch at ${label}`);
  }
  let parameterDiff = 0;
  for (const key of ["alpha", "beta", "rho", "hMin", "hMax", "q", "discrimination"]) {
    parameterDiff = Math.max(parameterDiff, Math.abs(native.parameters[key] - golden.parameters[key]));
  }
  for (let index = 0; index < 4; index++) {
    parameterDiff = Math.max(
      parameterDiff,
      Math.abs(native.parameters.thresholds[index] - golden.parameters.thresholds[index])
    );
  }
  let sdDiff = 0;
  for (const key of golden.fittedKeys) {
    sdDiff = Math.max(sdDiff, Math.abs(native.posteriorSd[key] - golden.posteriorSd[key]));
  }
  if (parameterDiff > 1e-9 || sdDiff > 1e-9) {
    throw new Error(`numeric mismatch at ${label}: ${parameterDiff}/${sdDiff}`);
  }
  return { parameterDiff, sdDiff };
}

const workloads = [12, 50, 100, 500];
const rows = [];
let requestId = 1;
let maxAbsParameterDiff = 0;
let maxAbsSdDiff = 0;
let deterministicResponses = 0;
let threadEquivalentResponses = 0;

for (const count of workloads) {
  const observations = observationsFor(count);
  for (const fineGrid of [false, true]) {
    const label = `${fineGrid ? "fine" : "coarse"}@${count}`;
    const golden = fitHabitStateGrid(observations, prior, prior, { fineGrid });
    const lines = Array.from({ length: warmup + repeats }, () =>
      requestText(requestId++, observations, fineGrid)
    );
    const threadedId = requestId++;
    lines.push(requestText(threadedId, observations, fineGrid, 2));
    const responses = runNative(lines);
    const timed = responses.slice(0, warmup + repeats);
    for (const response of timed) compareResult(response, golden, label);
    const reference = JSON.stringify(timed[warmup].result);
    for (const response of timed.slice(warmup + 1)) {
      if (JSON.stringify(response.result) !== reference) throw new Error(`non-deterministic result at ${label}`);
      deterministicResponses++;
    }
    const threaded = responses.at(-1);
    compareResult(threaded, golden, `${label}/threads-2`);
    if (JSON.stringify(threaded.result) !== reference) throw new Error(`thread reduction mismatch at ${label}`);
    threadEquivalentResponses++;

    const tsSamples = [];
    for (let index = 0; index < warmup; index++) fitHabitStateGrid(observations, prior, prior, { fineGrid });
    for (let index = 0; index < repeats; index++) {
      const started = process.hrtime.bigint();
      fitHabitStateGrid(observations, prior, prior, { fineGrid });
      tsSamples.push(Number(process.hrtime.bigint() - started) / 1e6);
    }
    const nativeSamples = timed.slice(warmup).map((response) => response.elapsedMs);
    const difference = compareResult(timed[warmup], golden, label);
    maxAbsParameterDiff = Math.max(maxAbsParameterDiff, difference.parameterDiff);
    maxAbsSdDiff = Math.max(maxAbsSdDiff, difference.sdDiff);
    const ts = summarizeLatencies(tsSamples);
    const c = summarizeLatencies(nativeSamples);
    rows.push({
      observations: count,
      grid: fineGrid ? "fine" : "coarse",
      equivalence: {
        fitted: golden.fitted,
        keys: golden.fittedKeys,
        maxAbsParameterDiff: difference.parameterDiff,
        maxAbsSdDiff: difference.sdDiff,
        tolerance: 1e-9,
        threadEquivalent: true,
        deterministic: true
      },
      ts,
      c,
      p95Gain: 1 - c.p95Ms / ts.p95Ms
    });
  }
}

const customPrior = { ...prior, alpha: 0.09 };
const customIncumbent = { ...prior, alpha: 0.2, beta: 0.1, rho: 0.15 };
const customObservations = observationsFor(50);
customObservations.push({ ...customObservations[0] });
customObservations.push({ ...customObservations[1], level: customObservations[1].level === 4 ? 3 : 4 });
customObservations.reverse();
const customGolden = fitHabitStateGrid(customObservations, customPrior, customIncumbent, { fineGrid: true });
const customResponse = runNative([
  requestText(requestId++, customObservations, true, 2, customPrior, customIncumbent)
])[0];
const customDifference = compareResult(customResponse, customGolden, "custom-prior-incumbent-duplicates");
maxAbsParameterDiff = Math.max(maxAbsParameterDiff, customDifference.parameterDiff);
maxAbsSdDiff = Math.max(maxAbsSdDiff, customDifference.sdDiff);

const tiePrior = { ...prior, alpha: 0.0065 };
const tieIncumbent = { ...prior, alpha: 0.0165 };
const tieGolden = fitHabitStateGrid(observationsFor(50), tiePrior, tieIncumbent, { fineGrid: true });
const tieResponse = runNative([
  requestText(requestId++, observationsFor(50), true, 1, tiePrior, tieIncumbent)
])[0];
const tieDifference = compareResult(tieResponse, tieGolden, "decimal-tie-grid");
maxAbsParameterDiff = Math.max(maxAbsParameterDiff, tieDifference.parameterDiff);
maxAbsSdDiff = Math.max(maxAbsSdDiff, tieDifference.sdDiff);

const missingObservations = observationsFor(12);
missingObservations[3] = { ...missingObservations[3], level: undefined };
const missingGolden = fitHabitStateGrid(missingObservations, prior, prior);
const missingResponse = runNative([requestText(requestId++, missingObservations, false)])[0];
compareResult(missingResponse, missingGolden, "missing-level-fallback");
if (missingResponse.result.fitted !== false) throw new Error("missing level must fail closed");

const extreme = {
  ...prior,
  discrimination: Number.MAX_VALUE,
  thresholds: [-Number.MAX_VALUE, -1, 0, 1]
};
assert.throws(() => fitHabitStateGrid(observationsFor(12), extreme, extreme), /invalid sigmoid input/);
const extremeResponse = runNative([
  requestText(requestId++, observationsFor(12), false, 1, extreme, extreme)
])[0];
if (extremeResponse.ok !== false || extremeResponse.error?.code !== "INVALID_REQUEST") {
  throw new Error(`extreme finite parameters were not fail-closed: ${JSON.stringify(extremeResponse)}`);
}

const beyondDate = observationsFor(12);
beyondDate[0] = { ...beyondDate[0], atMs: 8_640_000_000_000_001 };
assert.throws(() => fitHabitStateGrid(beyondDate, prior, prior), RangeError);

function personalRequestText(id, observations, options = {}) {
  const request = {
    observations: observations.map((row) => ({
      atMs: row.atMs,
      level: row.level ?? -1,
      transition: row.transition
    })),
    prior: options.prior ?? prior,
    incumbent: options.incumbent ?? options.prior ?? prior,
    fineGrid: options.fineGrid ?? false,
    maxThreads: options.maxThreads ?? 1,
    testedThrough: options.testedThrough ?? null
  };
  if (options.proposal !== undefined) request.proposal = options.proposal;
  return JSON.stringify({ protocolVersion: 1, requestId: id, operation: "personal-fit", request });
}

let maxAbsPersonalDiff = 0;
let personalCases = 0;
let deterministicPersonalResponses = 0;

function comparePersonalJson(native, golden, path) {
  if (golden === null || typeof golden !== "object") {
    if (typeof golden === "number") {
      assert.equal(typeof native, "number", `${path} must be numeric`);
      assert.ok(Number.isFinite(native) && Number.isFinite(golden), `${path} must be finite`);
      const difference = Math.abs(native - golden);
      maxAbsPersonalDiff = Math.max(maxAbsPersonalDiff, difference);
      assert.ok(difference <= 1e-9, `${path} numeric mismatch ${native} != ${golden}`);
    } else {
      assert.equal(native, golden, `${path} mismatch`);
    }
    return;
  }
  assert.ok(native !== null && typeof native === "object", `${path} object is missing`);
  if (Array.isArray(golden)) {
    assert.ok(Array.isArray(native), `${path} must be an array`);
    assert.equal(native.length, golden.length, `${path} array length mismatch`);
    for (let index = 0; index < golden.length; index++) {
      comparePersonalJson(native[index], golden[index], `${path}[${index}]`);
    }
    return;
  }
  assert.ok(!Array.isArray(native), `${path} must be an object`);
  assert.deepEqual(
    Object.keys(native).sort(),
    Object.keys(golden).sort(),
    `${path} fields differ (including optional-field presence)`
  );
  for (const key of Object.keys(golden)) {
    comparePersonalJson(native[key], golden[key], `${path}.${key}`);
  }
}

function runPersonalCase(label, observations, options = {}) {
  const prepared = preparePersonalHabitFit(observations, options.prior ?? prior, {
    incumbent: options.incumbent,
    testedThrough: options.testedThrough ?? null,
    fitOptions: { fineGrid: options.fineGrid ?? false }
  });
  const evaluation = prepared.evaluate(options.proposal);
  if (options.expectedReason !== undefined) {
    assert.equal(evaluation.validation.reason, options.expectedReason, `${label} TS fixture reason`);
  }
  const lines = [
    personalRequestText(requestId++, observations, options),
    personalRequestText(requestId++, observations, options)
  ];
  const responses = runNative(lines);
  for (const response of responses) {
    if (!response.ok || response.protocolVersion !== 1 || response.engineVersion !== engineVersion) {
      throw new Error(`personal-fit envelope mismatch at ${label}: ${JSON.stringify(response)}`);
    }
    compareResult(
      { ...response, result: response.result.fit },
      evaluation.fit,
      `personal-${label}`
    );
    assert.equal(response.result.canPropose, prepared.canPropose, `${label} canPropose`);
    comparePersonalJson(response.result.trainingSummary, prepared.trainingSummary(), `${label}.trainingSummary`);
    const { fit, ...evaluationWithoutFit } = evaluation;
    comparePersonalJson(response.result.evaluation, evaluationWithoutFit, `${label}.evaluation`);
  }
  assert.equal(
    JSON.stringify(responses[1].result),
    JSON.stringify(responses[0].result),
    `${label} personal-fit must be deterministic`
  );
  deterministicPersonalResponses++;
  personalCases++;
  return evaluation;
}

for (const fineGrid of [false, true]) {
  const label = fineGrid ? "fine" : "coarse";
  const rows = observationsFor(50);
  const withoutProposal = runPersonalCase(`standard-${label}-without-proposal`, rows, { fineGrid });
  const proposal = {};
  for (const key of [...withoutProposal.fit.fittedKeys].reverse().slice(0, 2)) {
    proposal[key] = Math.min(0.35, withoutProposal.fit.parameters[key] + 0.01);
  }
  assert.ok(Object.keys(proposal).length > 0);
  runPersonalCase(`standard-${label}-with-proposal`, rows, { fineGrid, maxThreads: 2, proposal });
}

runPersonalCase("missing-level", missingObservations, {
  expectedReason: "insufficient_or_unidentifiable_evidence"
});
runPersonalCase("no-holdout", observationsFor(50), {
  testedThrough: 49 * DAY,
  expectedReason: "no_unused_holdout"
});

const noChangeRows = Array.from({ length: 40 }, (_, index) => ({
  atMs: (index + 1) * DAY,
  level: index < 10 ? 1 : index < 20 ? 2 : index < 30 ? 3 : 4,
  transition: index < 10 ? "decline" : index < 20 ? "recovery" : "reinforcement"
}));
const noChangeBase = preparePersonalHabitFit(noChangeRows, prior).evaluate();
runPersonalCase("no-material-change", noChangeRows, {
  incumbent: noChangeBase.parameters,
  expectedReason: "no_material_parameter_change"
});

const multiplePerDay = observationsFor(50);
for (let hour = 1; hour < 12; hour++) {
  multiplePerDay.push({ atMs: 49 * DAY + hour * 3_600_000, level: 0, transition: "none" });
}
runPersonalCase("multiple-per-day", multiplePerDay, { maxThreads: 2 });
runPersonalCase("custom-prior-incumbent", customObservations, {
  prior: customPrior,
  incumbent: customIncumbent,
  fineGrid: true,
  maxThreads: 2
});

const unsupportedLater = Array.from({ length: 40 }, (_, index) => ({
  atMs: (index + 1) * DAY,
  level: index % 5,
  transition: index < 25 && index % 3 === 0 ? "reinforcement" : "none"
}));
runPersonalCase("unsupported-later-transition", unsupportedLater, {
  incumbent: { ...prior, rho: 0.45 },
  expectedReason: "missing_later_holdout_for_fitted_transition"
});

const invalidPrepared = preparePersonalHabitFit(observationsFor(50), prior);
assert.throws(() => invalidPrepared.evaluate({ alpha: 0.5 }), /invalid AI habit rate proposal/);

const invalidLines = [
  "{\"protocolVersion\":1,\"requestId\":1,\"operation\":\"unknown\"}",
  "{\"protocolVersion\":2,\"requestId\":1,\"operation\":\"describe\"}",
  "{\"protocolVersion\":1,\"protocolVersion\":1,\"requestId\":1,\"operation\":\"describe\"}",
  "{\"protocolVersion\":1,\"requestId\":1,\"operation\":\"describe\",\"unknown\":0}",
  requestText(requestId++, observationsFor(12), false).replace("\"alpha\":0.1", "\"alpha\":1e999"),
  requestText(requestId++, observationsFor(12), false).replace("\"atMs\":0", "\"atMs\":0.5"),
  requestText(requestId++, observationsFor(12), false).replace("\"atMs\":0", "\"atMs\":8640000000000001"),
  requestText(requestId++, observationsFor(12), false).replace("\"level\":1", "\"level\":\"1\""),
  requestText(requestId++, observationsFor(501), false),
  requestText(requestId++, observationsFor(12), false).replace("\"maxThreads\":1", "\"maxThreads\":0"),
  `${requestText(requestId++, observationsFor(12), false)}{}`,
  personalRequestText(requestId++, observationsFor(50), { proposal: { alpha: 0.5 } }),
  personalRequestText(requestId++, observationsFor(12), { proposal: { gamma: 0.1 } }),
  personalRequestText(requestId++, observationsFor(12), { proposal: { alpha: 0.1 } })
    .replace("\"alpha\":0.1}", "\"alpha\":0.1,\"alpha\":0.1}"),
  personalRequestText(requestId++, observationsFor(12), { proposal: { alpha: 0.1 } })
    .replace("\"alpha\":0.1}", "\"alpha\":1e999}"),
  personalRequestText(requestId++, observationsFor(12)).replace("\"testedThrough\":null", "\"testedThrough\":0.5"),
  personalRequestText(requestId++, observationsFor(12)).replace(",\"testedThrough\":null", ""),
  personalRequestText(requestId++, observationsFor(12), { proposal: null }),
  requestText(requestId++, observationsFor(12), false)
    .replace("\"maxThreads\":1}", "\"maxThreads\":1,\"testedThrough\":null}")
];
const invalidResponses = runNative(invalidLines);
for (const [index, response] of invalidResponses.entries()) {
  if (response.ok !== false || response.error?.code !== "INVALID_REQUEST") {
    throw new Error(`invalid protocol case ${index} was accepted: ${JSON.stringify(response)}`);
  }
}

const binarySha256 = createHash("sha256").update(readFileSync(binary)).digest("hex");
const summary = {
  synthetic: true,
  note: "Same-input TS reference vs split C17 JSON Lines CLI. Numerical and in-process timings only; IPC/Worker/database validation remains separate.",
  generatedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: platform(),
    release: release(),
    arch: arch(),
    cpuCount: cpus().length,
    cpuModel: cpus()[0]?.model ?? null,
    gcc: JSON.parse(readFileSync(`${binary}.manifest.json`, "utf8")).gcc
  },
  engine: { engineVersion, protocolVersion: 1, binarySha256 },
  repeats,
  warmup,
  prior,
  equivalence: {
    passed: maxAbsParameterDiff <= 1e-9 && maxAbsSdDiff <= 1e-9 &&
      maxAbsPersonalDiff <= 1e-9 && personalCases > 0,
    tolerance: 1e-9,
    maxAbsParameterDiff,
    maxAbsSdDiff,
    maxAbsPersonalDiff,
    personalFitCases: personalCases,
    deterministicPersonalResponses,
    deterministicResponses,
    threadEquivalentResponses,
    customPriorIncumbent: true,
    decimalTieGrid: true,
    extremeFiniteRejected: true,
    dateUpperBound: 8_640_000_000_000_000,
    missingLevelFallback: true,
    invalidProtocolCases: invalidResponses.length
  },
  migrationGate: {
    p95GainRatio: 0.25,
    passesPureComputePerformanceGate: rows.every((row) => row.p95Gain >= 0.25),
    decision: "pending_ipc_worker_and_resource_integration"
  },
  rows
};
writeFileSync(output, `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify({ engine: summary.engine, equivalence: summary.equivalence, rows: rows.map((row) => ({
  workload: `${row.grid}@${row.observations}`,
  tsP95: row.ts.p95Ms,
  cP95: row.c.p95Ms,
  p95Gain: row.p95Gain
})) }, null, 2));
