import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalJsonText } from "../../../apps/web/src/server/evidence-trace.ts";
import { CHabitFitAdapter } from "../../../apps/web/src/server/native/c-habit-fit-adapter.ts";
import { openNativeJsonLineSession } from "../../../apps/web/src/server/native/native-process.ts";
import { deriveHabitStateObservations } from "../../../apps/web/src/server/quant-habit-state.ts";

const DAY_MS = 86_400_000;
const ENGINE_VERSION = "stepmark-habit-fit-c17-v1";
const CONTROL = Object.freeze({ timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 });
const coreRoot = resolve(import.meta.dirname, "..");
const repositoryRoot = resolve(coreRoot, "../..");
const binaryPath = resolve(
  coreRoot,
  "native/bin",
  process.platform === "win32" ? `${ENGINE_VERSION}.exe` : ENGINE_VERSION
);
const manifestPath = `${binaryPath}.manifest.json`;

function monotonicMs() {
  return Number(process.hrtime.bigint()) / 1e6;
}

function nearestRank(sorted, percentile) {
  return sorted[Math.ceil((percentile / 100) * sorted.length) - 1];
}

export function summarizeLatenciesMs(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new Error("latency summary requires a non-empty array");
  }
  if (samples.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("latency samples must be finite");
  }
  if (samples.some((value) => value < 0)) throw new Error("latency samples must be non-negative");
  const sorted = [...samples].sort((left, right) => left - right);
  const totalMs = samples.reduce((sum, value) => sum + value, 0);
  return {
    sampleCount: samples.length,
    minMs: sorted[0],
    p50Ms: nearestRank(sorted, 50),
    p95Ms: samples.length >= 20 ? nearestRank(sorted, 95) : null,
    p99Ms: samples.length >= 100 ? nearestRank(sorted, 99) : null,
    maxMs: sorted.at(-1),
    meanMs: totalMs / samples.length,
    totalMs,
    throughputPerSecond: totalMs > 0 ? (samples.length * 1000) / totalMs : null
  };
}

export function measureSerializationCosts(traces, repeats = 20) {
  if (!Array.isArray(traces) || traces.length === 0)
    throw new Error("at least one trace is required");
  if (!Number.isInteger(repeats) || repeats < 1)
    throw new Error("serialization repeats must be a positive integer");
  const parsedRequests = traces.map((trace) => JSON.parse(trace.requestText));
  const canonicalRequestMatches = traces.every(
    (trace, index) => canonicalJsonText(parsedRequests[index]) === trace.requestText
  );
  if (!canonicalRequestMatches) throw new Error("captured request is not canonical JSON");
  const requestCanonicalization = [];
  const responseParsing = [];
  for (let index = 0; index < traces.length; index++) {
    for (let repeat = 0; repeat < repeats; repeat++) {
      let started = monotonicMs();
      const serialized = canonicalJsonText(parsedRequests[index]);
      requestCanonicalization.push(monotonicMs() - started);
      if (serialized !== traces[index].requestText)
        throw new Error("canonical request changed during benchmark");
      started = monotonicMs();
      const parsedResponse = JSON.parse(traces[index].responseText);
      responseParsing.push(monotonicMs() - started);
      if (!parsedResponse || typeof parsedResponse !== "object")
        throw new Error("invalid captured response");
    }
  }
  const requestBytes = traces.reduce((sum, trace) => sum + Buffer.byteLength(trace.requestText), 0);
  const responseBytes = traces.reduce(
    (sum, trace) => sum + Buffer.byteLength(trace.responseText),
    0
  );
  return {
    scope: "post-hoc benchmark-host timing on exact captured UTF-8 JSON payloads",
    sampleCount: traces.length,
    repeatsPerPayload: repeats,
    requestBytes,
    responseBytes,
    meanRequestBytes: requestBytes / traces.length,
    meanResponseBytes: responseBytes / traces.length,
    canonicalRequestMatches,
    requestCanonicalizationMs: summarizeLatenciesMs(requestCanonicalization),
    responseParsingMs: summarizeLatenciesMs(responseParsing),
    excluded:
      "C JSON parser/writer cost is not separately instrumented; timings are not attributed to production queue wall latency"
  };
}

export function summarizeNativeResourceUsage(traces, wallMs) {
  if (!Array.isArray(traces) || traces.length === 0)
    throw new Error("native resource summary requires traces");
  const usages = traces.map((trace) => trace.resourceUsage);
  const rssSamples = usages
    .map((usage) => usage?.peakRssBytes)
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const cpuSamples = usages
    .map((usage) => usage?.cpuTimeSeconds)
    .filter((value) => typeof value === "number" && Number.isFinite(value) && value >= 0);
  const completeCpuCoverage = cpuSamples.length === traces.length;
  const sampledCpuSecondsSum = cpuSamples.length
    ? cpuSamples.reduce((sum, value) => sum + value, 0)
    : null;
  return {
    sampleCount: traces.length,
    rssSampleCount: rssSamples.length,
    cpuSampleCount: cpuSamples.length,
    sources: [...new Set(usages.map((usage) => usage?.source ?? "unavailable"))].sort(),
    maxObservedSampledRssMb: rssSamples.length ? Math.max(...rssSamples) / 1048576 : null,
    meanSampledRssMb: rssSamples.length
      ? rssSamples.reduce((sum, value) => sum + value, 0) / rssSamples.length / 1048576
      : null,
    sampledCpuSecondsSum,
    sampledCpuUtilizationRatio:
      completeCpuCoverage && wallMs > 0 ? (sampledCpuSecondsSum * 1000) / wallMs : null,
    completeCpuCoverage,
    note: "existing adapter monitor samples child WorkingSet64; max observed sample is not an OS PeakWorkingSet or hard RSS limit"
  };
}

export function createBenchmarkWorkload() {
  const levels = [4, 3, 1, 2, 3, 4];
  const startAtMs = Date.parse("2026-10-01T12:00:00Z");
  const ratings = Array.from({ length: 40 }, (_, index) => ({
    atMs: startAtMs + index * DAY_MS,
    level: levels[index % levels.length]
  }));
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
  return {
    ratings,
    observations: deriveHabitStateObservations(ratings),
    prior,
    request: {
      observations: deriveHabitStateObservations(ratings),
      prior,
      incumbent: prior,
      fineGrid: false,
      maxThreads: CONTROL.maxThreads,
      testedThrough: null
    }
  };
}

function personalFitRequestText(workload, requestId) {
  return canonicalJsonText({
    protocolVersion: 1,
    requestId,
    operation: "personal-fit",
    request: workload.request
  });
}

function nativeManifest() {
  if (!existsSync(binaryPath) || !existsSync(manifestPath))
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (
    manifest.engineVersion !== ENGINE_VERSION ||
    manifest.protocolVersion !== 1 ||
    typeof manifest.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/.test(manifest.binarySha256)
  ) {
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  }
  const digest = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  if (digest !== manifest.binarySha256) throw new Error("NATIVE_BINARY_HASH_MISMATCH");
  return manifest;
}

export function nodeResources(before, after, wallMs) {
  const userCpuSeconds = (after.userCPUTime - before.userCPUTime) / 1e6;
  const systemCpuSeconds = (after.systemCPUTime - before.systemCPUTime) / 1e6;
  const totalCpuSeconds = userCpuSeconds + systemCpuSeconds;
  return {
    scope: "benchmark Node.js process; excludes child processes and PostgreSQL",
    userCpuSeconds,
    systemCpuSeconds,
    totalCpuSeconds,
    cpuUtilizationRatio: wallMs > 0 ? (totalCpuSeconds * 1000) / wallMs : null,
    lifetimeMaxRssMb: after.maxRSS / 1024,
    note: "maxRSS is the Node process lifetime high-water mark, not a per-layer peak or an OS-enforced cap"
  };
}

function windowsProcessResources(pid) {
  if (process.platform !== "win32" || !pid) return null;
  const command = [
    "$p = Get-Process -Id " + pid + " -ErrorAction Stop;",
    "[pscustomobject]@{",
    "totalCpuSeconds = [double]$p.TotalProcessorTime.TotalSeconds;",
    "peakRssBytes = [int64]$p.PeakWorkingSet64;",
    "rssBytes = [int64]$p.WorkingSet64",
    "} | ConvertTo-Json -Compress"
  ].join(" ");
  try {
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        encoding: "utf8",
        timeout: 10_000,
        windowsHide: true
      }
    );
    return JSON.parse(output);
  } catch {
    return null;
  }
}

function childResourceDelta(before, after, wallMs) {
  if (!before || !after) {
    return {
      available: false,
      totalCpuSeconds: null,
      cpuUtilizationRatio: null,
      peakRssMb: null,
      currentRssMb: null,
      note: "live child process metrics were unavailable on this platform or at collection time"
    };
  }
  const totalCpuSeconds = after.totalCpuSeconds - before.totalCpuSeconds;
  return {
    available: true,
    scope:
      "persistent native C17 child; CPU delta excludes warmup, peak RSS includes process lifetime",
    totalCpuSeconds,
    cpuUtilizationRatio: wallMs > 0 ? (totalCpuSeconds * 1000) / wallMs : null,
    peakRssMb: after.peakRssBytes / 1048576,
    currentRssMb: after.rssBytes / 1048576,
    note: "Windows Get-Process TotalProcessorTime and PeakWorkingSet64; no memoryBudgetMb-based RSS claim"
  };
}

function validatePersonalResponse(response) {
  if (
    !response ||
    response.ok !== true ||
    response.protocolVersion !== 1 ||
    response.engineVersion !== ENGINE_VERSION ||
    !response.result ||
    typeof response.elapsedMs !== "number" ||
    !Number.isFinite(response.elapsedMs) ||
    response.elapsedMs < 0
  ) {
    throw Object.assign(new Error("invalid native benchmark response"), {
      code: "NATIVE_INVALID_RESPONSE"
    });
  }
  return response;
}

export async function measurePureC(options = {}) {
  const repeats = options.repeats ?? 100;
  const warmup = options.warmup ?? 3;
  const serializationRepeats = options.serializationRepeats ?? 20;
  const workload = createBenchmarkWorkload();
  const manifest = nativeManifest();
  const session = await openNativeJsonLineSession({
    binaryPath,
    expectedSha256: manifest.binarySha256,
    expectedEngineVersion: ENGINE_VERSION,
    protocolVersion: 1,
    idleTimeoutMs: 30_000,
    shutdownTimeoutMs: 5_000
  });
  const samples = [];
  const traces = [];
  let expectedResult = null;
  let requestId = 1;
  let nodeBefore;
  let childBefore;
  let overallStarted;
  let overallWallMs = 0;
  try {
    for (let iteration = 0; iteration < warmup + repeats; iteration++) {
      if (iteration === warmup) {
        childBefore = windowsProcessResources(session.processId);
        nodeBefore = process.resourceUsage();
        overallStarted = monotonicMs();
      }
      let elapsedMs = 0;
      for (let call = 0; call < 2; call++) {
        const requestText = personalFitRequestText(workload, requestId++);
        const executed = await session.execute(requestText, CONTROL, validatePersonalResponse);
        const response = executed.response;
        elapsedMs += response.elapsedMs;
        const resultText = canonicalJsonText(response.result);
        expectedResult ??= resultText;
        if (resultText !== expectedResult) throw new Error("non-deterministic pure C17 result");
        if (iteration >= warmup) traces.push(executed.trace);
      }
      if (iteration >= warmup) samples.push(elapsedMs);
    }
    overallWallMs = monotonicMs() - overallStarted;
    var nodeAfter = process.resourceUsage();
    var childAfter = windowsProcessResources(session.processId);
  } finally {
    await session.close();
  }
  return {
    measurement:
      "two C17 personal-fit elapsedMs values summed per job in one persistent process; excludes spawn and JSON protocol handling",
    wallLatencyMs: summarizeLatenciesMs(samples),
    overallWallMs,
    overallSequentialJobsPerSecond: (repeats * 1000) / overallWallMs,
    completedNativeCalls: repeats * 2,
    deterministic: true,
    cpu: {
      nativeChild: childResourceDelta(childBefore, childAfter, overallWallMs),
      benchmarkNode: nodeResources(nodeBefore, nodeAfter, overallWallMs)
    },
    serialization: measureSerializationCosts(traces, serializationRepeats),
    resultSha256: createHash("sha256").update(expectedResult).digest("hex"),
    requestBody: workload.request
  };
}

export async function measureJsonIpc(options = {}) {
  const repeats = options.repeats ?? 100;
  const warmup = options.warmup ?? 3;
  const serializationRepeats = options.serializationRepeats ?? 20;
  const workload = createBenchmarkWorkload();
  const manifest = nativeManifest();
  const adapter = new CHabitFitAdapter({ binaryPath, expectedSha256: manifest.binarySha256 });
  const wallSamples = [];
  const nativeSamples = [];
  const overheadSamples = [];
  const traces = [];
  const nativeProcessIds = new Set();
  let expectedResult = null;
  let nodeBefore;
  let overallStarted;
  try {
    for (let iteration = 0; iteration < warmup + repeats; iteration++) {
      if (iteration === warmup) {
        nodeBefore = process.resourceUsage();
        overallStarted = monotonicMs();
      }
      const started = monotonicMs();
      const prepared = await adapter.prepare(
        workload.observations,
        workload.prior,
        { incumbent: workload.prior, testedThrough: null },
        CONTROL
      );
      if (!prepared.canPropose) throw new Error("synthetic benchmark unexpectedly cannot propose");
      const evaluated = await prepared.evaluate();
      const elapsedMs = monotonicMs() - started;
      const processId = adapter.nativeProcessDiagnostics().processId;
      if (processId !== null) nativeProcessIds.add(processId);
      const nativeTraces = prepared.nativeTraces();
      if (nativeTraces.length !== 2)
        throw new Error(`expected two native traces, received ${nativeTraces.length}`);
      let nativeElapsedMs = 0;
      for (const trace of nativeTraces) {
        const request = JSON.parse(trace.requestText);
        assert.deepEqual(request.request, workload.request);
        const response = validatePersonalResponse(JSON.parse(trace.responseText));
        nativeElapsedMs += response.elapsedMs;
        if (iteration >= warmup) traces.push(trace);
      }
      const resultText = canonicalJsonText(evaluated);
      expectedResult ??= resultText;
      if (resultText !== expectedResult) throw new Error("non-deterministic adapter result");
      if (iteration >= warmup) {
        wallSamples.push(elapsedMs);
        nativeSamples.push(nativeElapsedMs);
        overheadSamples.push(elapsedMs - nativeElapsedMs);
      }
    }
    const overallWallMs = monotonicMs() - overallStarted;
    const nodeAfter = process.resourceUsage();
    const nativeResources = summarizeNativeResourceUsage(traces, overallWallMs);
    const processDiagnostics = adapter.nativeProcessDiagnostics();
    return {
      measurement:
        "real CHabitFitAdapter prepare + evaluate wall time on a bounded serial reusable C17 JSON Lines session",
      wallLatencyMs: summarizeLatenciesMs(wallSamples),
      nativeInternalLatencyMs: summarizeLatenciesMs(nativeSamples),
      sessionSerializationAndValidationOverheadMs: summarizeLatenciesMs(overheadSamples),
      overallWallMs,
      overallSequentialJobsPerSecond: (repeats * 1000) / overallWallMs,
      completedNativeCalls: repeats * 2,
      spawnedNativeProcesses: processDiagnostics.processStarts,
      nativeProcessIds: [...nativeProcessIds],
      processCountScope: "observed adapter lifetime, including warmup and measured calls",
      nativeProcessReusedAcrossPrepareEvaluateAndJobs:
        processDiagnostics.processStarts === 1 && nativeProcessIds.size === 1,
      deterministic: true,
      cpu: {
        benchmarkNode: nodeResources(nodeBefore, nodeAfter, overallWallMs),
        nativeChildren: nativeResources
      },
      memory: {
        nativeChildMaxObservedSampledRssMb: nativeResources.maxObservedSampledRssMb,
        note: "one persistent adapter monitor is partitioned at request boundaries; WorkingSet64 sampling can miss short peaks and is not an OS-enforced cap"
      },
      serialization: measureSerializationCosts(traces, serializationRepeats),
      resultSha256: createHash("sha256").update(expectedResult).digest("hex"),
      requestBody: workload.request
    };
  } finally {
    await adapter.close();
  }
}

export function createNativeEndToEndGate(nativeWorkerDb, tsWorkerDb) {
  const targetRatio = 0.25;
  const minimumSampleCount = 20;
  const finiteNumber = (value) =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const sampleCount = (layer) => {
    const value = layer?.wallLatencyMs?.sampleCount;
    return Number.isInteger(value) && value >= 0 ? value : null;
  };
  const nativeSampleCount = sampleCount(nativeWorkerDb);
  const tsSampleCount = sampleCount(tsWorkerDb);
  const nativeP95Ms = finiteNumber(nativeWorkerDb?.wallLatencyMs?.p95Ms);
  const tsP95Ms = finiteNumber(tsWorkerDb?.wallLatencyMs?.p95Ms);
  const nativeThroughput = finiteNumber(nativeWorkerDb?.overallSequentialJobsPerSecond);
  const tsThroughput = finiteNumber(tsWorkerDb?.overallSequentialJobsPerSecond);
  const nativeBusinessHash = nativeWorkerDb?.businessResultSha256;
  const tsBusinessHash = tsWorkerDb?.businessResultSha256;
  const businessResultsEquivalent =
    typeof nativeBusinessHash === "string" && typeof tsBusinessHash === "string"
      ? nativeBusinessHash === tsBusinessHash
      : null;
  const performed = Boolean(nativeWorkerDb && tsWorkerDb);
  const sufficientSamples =
    nativeSampleCount !== null &&
    tsSampleCount !== null &&
    nativeSampleCount >= minimumSampleCount &&
    tsSampleCount >= minimumSampleCount;
  const p95Available =
    sufficientSamples &&
    nativeP95Ms !== null &&
    nativeP95Ms >= 0 &&
    tsP95Ms !== null &&
    tsP95Ms > 0;
  const throughputAvailable =
    sufficientSamples &&
    nativeThroughput !== null &&
    nativeThroughput > 0 &&
    tsThroughput !== null &&
    tsThroughput > 0;
  const p95ReductionRatio = p95Available ? 1 - nativeP95Ms / tsP95Ms : null;
  const throughputGainRatio = throughputAvailable ? nativeThroughput / tsThroughput - 1 : null;
  let status = "UNABLE_TO_VERIFY";
  let reason =
    "same-precision native and TS Worker+DB layers require at least 20 samples, finite positive TS P95/throughput, non-negative native P95, positive native throughput and canonical business results";
  if (performed && p95Available && throughputAvailable && businessResultsEquivalent !== null) {
    if (businessResultsEquivalent === false) {
      status = "FAIL";
      reason = "native and TS Worker+DB canonical business results differ";
    } else {
      const p95Passes = p95ReductionRatio >= targetRatio;
      const throughputPasses = throughputGainRatio >= targetRatio;
      status = p95Passes || throughputPasses ? "PASS" : "FAIL";
      reason =
        p95Passes || throughputPasses
          ? "at least one same-precision Worker+DB metric reaches the 25% target"
          : "neither same-precision Worker+DB metric reaches the 25% target";
    }
  }
  return {
    performed,
    status,
    reason,
    baselineLayer: "tsWorkerDb",
    candidateLayer: "workerDb",
    target: {
      minimumP95ReductionRatio: targetRatio,
      minimumSequentialThroughputGainRatio: targetRatio,
      combinator: "OR"
    },
    businessResultsEquivalent,
    native: {
      sampleCount: nativeSampleCount,
      p95Ms: nativeP95Ms,
      sequentialJobsPerSecond: nativeThroughput
    },
    ts: {
      sampleCount: tsSampleCount,
      p95Ms: tsP95Ms,
      sequentialJobsPerSecond: tsThroughput
    },
    p95: {
      minimumSampleCountPerLayer: minimumSampleCount,
      reductionRatio: p95ReductionRatio,
      status:
        p95ReductionRatio === null
          ? "UNABLE_TO_VERIFY"
          : p95ReductionRatio >= targetRatio
            ? "PASS"
            : "FAIL"
    },
    sequentialThroughput: {
      minimumSampleCountPerLayer: minimumSampleCount,
      gainRatio: throughputGainRatio,
      status:
        throughputGainRatio === null
          ? "UNABLE_TO_VERIFY"
          : throughputGainRatio >= targetRatio
            ? "PASS"
            : "FAIL"
    },
    scope:
      "real enqueueHabitFitCheck + processModelFitJobs on the same isolated PostgreSQL; pure C/IPC improvements are not end-to-end evidence"
  };
}

export function createPerformanceReport(layers, options = {}, command = process.argv) {
  const manifest = nativeManifest();
  const entries = Object.entries(layers);
  const referenceRequest = entries.length ? canonicalJsonText(entries[0][1].requestBody) : null;
  const cleanLayers = Object.fromEntries(
    entries.map(([name, layer]) => {
      const { requestBody, ...metrics } = layer;
      return [name, metrics];
    })
  );
  const cpu = cpus();
  const nativeEndToEndGate = createNativeEndToEndGate(layers.workerDb, layers.tsWorkerDb);
  return {
    schemaVersion: 1,
    synthetic: true,
    generatedAt: new Date().toISOString(),
    command,
    environment: {
      node: process.version,
      platform: platform(),
      release: release(),
      arch: arch(),
      cpuCount: cpu.length,
      cpuModel: cpu[0]?.model ?? null,
      totalMemMb: totalmem() / 1048576,
      gcc: manifest.gcc ?? null
    },
    engine: {
      engineVersion: ENGINE_VERSION,
      protocolVersion: 1,
      schemaVersion: 1,
      binarySha256: manifest.binarySha256
    },
    workload: {
      unit: "one fresh math-only habit-fit job: prepare plus evaluate",
      nativeCallsPerJob: 2,
      observations: 40,
      ratingPattern: [4, 3, 1, 2, 3, 4],
      firstObservedAt: "2026-10-01T12:00:00.000Z",
      observationSpacingDays: 1,
      repeats: options.repeats ?? 100,
      warmupPerLayer: options.warmup ?? 3,
      serializationRepeatsPerPayload: options.serializationRepeats ?? 20,
      precision: {
        engine: "C17",
        fineGrid: false,
        maxThreads: CONTROL.maxThreads,
        testedThrough: null,
        proposal: null,
        memoryBudgetMb: CONTROL.memoryBudgetMb
      },
      memoryBudgetMeaning:
        "adapter/Worker/pure-C production-session sampled-monitor termination threshold only; it is not an OS-enforced RSS hard limit",
      syntheticLimitations: [
        "Deterministic synthetic ratings do not represent production workload or outcome distributions.",
        "Sequential single-client measurements do not estimate concurrent throughput or saturation.",
        "Each Worker+DB repeat uses a fresh user and habit so prior, incumbent and evidence stay identical."
      ]
    },
    percentilePolicy: {
      method: "nearest-rank on per-job samples",
      minimumSamples: { p50: 1, p95: 20, p99: 100 },
      insufficientSamples: null
    },
    verification: {
      sameNativeRequestAcrossLayers: entries.every(
        ([, layer]) => canonicalJsonText(layer.requestBody) === referenceRequest
      ),
      deterministicNativeResults: entries.every(([, layer]) => layer.deterministic !== false),
      nativeCallsPerJob: 2
    },
    tsComparison: {
      performed: nativeEndToEndGate.performed,
      baselineLayer: nativeEndToEndGate.performed ? "tsWorkerDb" : null,
      candidateLayer: nativeEndToEndGate.performed ? "workerDb" : null,
      businessResultsEquivalent: nativeEndToEndGate.businessResultsEquivalent,
      reason: nativeEndToEndGate.performed
        ? "Real default TS preparePersonalHabitFit and C17 runtime paths are measured through the same Worker+DB queue and precision."
        : "No end-to-end TS speed claim is made without a real TS Worker+DB control."
    },
    nativeEndToEndGate,
    measurementOrder: entries.map(([name]) => name),
    resourceSamplingLimitations: [
      "Layers run sequentially in the recorded order without randomization or interleaving; cache, thermal and database-size drift remain possible.",
      "Node maxRSS is a process-lifetime high-water mark and does not isolate one layer's peak.",
      "Native child WorkingSet64 sampling can miss short-lived peaks and is not an OS-enforced memory limit.",
      "PostgreSQL CPU/RSS deltas cover only postmaster descendants alive at both snapshots; exited backends and a simultaneous multi-process peak are unavailable."
    ],
    layers: cleanLayers
  };
}

function positiveInteger(value, name, maximum = 1000) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum)
    throw new Error(`invalid ${name}`);
  return parsed;
}

function parseCli(args) {
  const options = { repeats: 100, warmup: 3, serializationRepeats: 20, layers: ["pure", "ipc"] };
  let output = resolve(
    repositoryRoot,
    "docs/validation/evidence/habit-fit-ipc-performance.core.json"
  );
  for (const argument of args) {
    if (argument.startsWith("--repeats="))
      options.repeats = positiveInteger(argument.slice(10), "repeats");
    else if (argument.startsWith("--warmup=")) {
      options.warmup = Number(argument.slice(9));
      if (!Number.isInteger(options.warmup) || options.warmup < 0 || options.warmup > 100)
        throw new Error("invalid warmup");
    } else if (argument.startsWith("--serialization-repeats=")) {
      options.serializationRepeats = positiveInteger(argument.slice(24), "serialization repeats");
    } else if (argument.startsWith("--layers=")) {
      options.layers = argument.slice(9).split(",");
      if (
        options.layers.length === 0 ||
        options.layers.some((layer) => !["pure", "ipc"].includes(layer))
      ) {
        throw new Error("invalid layers");
      }
    } else if (argument.startsWith("--output=")) output = resolve(process.cwd(), argument.slice(9));
    else throw new Error(`unknown argument: ${argument}`);
  }
  return { options, output };
}

async function main() {
  const { options, output } = parseCli(process.argv.slice(2));
  const layers = {};
  if (options.layers.includes("pure")) layers.pureC = await measurePureC(options);
  if (options.layers.includes("ipc")) layers.jsonIpc = await measureJsonIpc(options);
  const report = createPerformanceReport(layers, options);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(
    JSON.stringify(
      {
        output,
        verification: report.verification,
        layers: Object.fromEntries(
          Object.entries(report.layers).map(([name, layer]) => [name, layer.wallLatencyMs])
        )
      },
      null,
      2
    )
  );
}

const invokedAsMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
