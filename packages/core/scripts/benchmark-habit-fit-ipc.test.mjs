import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createNativeEndToEndGate,
  createPerformanceReport,
  measureSerializationCosts,
  summarizeLatenciesMs,
  summarizeNativeResourceUsage
} from "./benchmark-habit-fit-ipc.mjs";

test("latency summaries use nearest rank and null unsupported tail percentiles", () => {
  assert.deepEqual(summarizeLatenciesMs([4, 1, 3, 2]), {
    sampleCount: 4,
    minMs: 1,
    p50Ms: 2,
    p95Ms: null,
    p99Ms: null,
    maxMs: 4,
    meanMs: 2.5,
    totalMs: 10,
    throughputPerSecond: 400
  });
  const twenty = summarizeLatenciesMs(Array.from({ length: 20 }, (_, index) => index + 1));
  assert.equal(twenty.p50Ms, 10);
  assert.equal(twenty.p95Ms, 19);
  assert.equal(twenty.p99Ms, null);
  const hundred = summarizeLatenciesMs(Array.from({ length: 100 }, (_, index) => index + 1));
  assert.equal(hundred.p95Ms, 95);
  assert.equal(hundred.p99Ms, 99);
});

test("latency summaries reject invalid samples instead of fabricating metrics", () => {
  assert.throws(() => summarizeLatenciesMs([]), /non-empty/);
  assert.throws(() => summarizeLatenciesMs([1, Number.NaN]), /finite/);
  assert.throws(() => summarizeLatenciesMs([1, -1]), /non-negative/);
});

test("serialization costs reuse exact canonical request and response payloads", () => {
  const trace = {
    requestText: '{"protocolVersion":1,"requestId":1}',
    responseText: '{"ok":true,"value":1.25}'
  };
  const report = measureSerializationCosts([trace], 3);
  assert.equal(report.sampleCount, 1);
  assert.equal(report.repeatsPerPayload, 3);
  assert.equal(report.requestBytes, Buffer.byteLength(trace.requestText));
  assert.equal(report.responseBytes, Buffer.byteLength(trace.responseText));
  assert.equal(report.canonicalRequestMatches, true);
  assert.equal(report.requestCanonicalizationMs.sampleCount, 3);
  assert.equal(report.responseParsingMs.sampleCount, 3);
  assert.throws(() => measureSerializationCosts([trace], 0), /positive integer/);
});

test("native resource summaries expose sampled coverage without inventing missing CPU", () => {
  const complete = summarizeNativeResourceUsage(
    [
      {
        resourceUsage: { peakRssBytes: 1048576, cpuTimeSeconds: 0.25, source: "windows-powershell" }
      },
      {
        resourceUsage: { peakRssBytes: 2097152, cpuTimeSeconds: 0.5, source: "windows-powershell" }
      }
    ],
    1000
  );
  assert.deepEqual(complete, {
    sampleCount: 2,
    rssSampleCount: 2,
    cpuSampleCount: 2,
    sources: ["windows-powershell"],
    maxObservedSampledRssMb: 2,
    meanSampledRssMb: 1.5,
    sampledCpuSecondsSum: 0.75,
    sampledCpuUtilizationRatio: 0.75,
    completeCpuCoverage: true,
    note: "existing adapter monitor samples child WorkingSet64; max observed sample is not an OS PeakWorkingSet or hard RSS limit"
  });
  const partial = summarizeNativeResourceUsage(
    [
      { resourceUsage: { peakRssBytes: null, cpuTimeSeconds: 0.25, source: "windows-powershell" } },
      {
        resourceUsage: { peakRssBytes: 2097152, cpuTimeSeconds: null, source: "windows-powershell" }
      }
    ],
    1000
  );
  assert.equal(partial.rssSampleCount, 1);
  assert.equal(partial.sampledCpuSecondsSum, 0.25);
  assert.equal(partial.sampledCpuUtilizationRatio, null);
  assert.equal(partial.completeCpuCoverage, false);
});

function workerGateFixture({ p95Ms, throughput, samples = 100, businessHash = "same" }) {
  return {
    wallLatencyMs: { sampleCount: samples, p95Ms },
    overallSequentialJobsPerSecond: throughput,
    businessResultSha256: businessHash
  };
}

test("native end-to-end gate passes a 25% P95 reduction even without a throughput gain", () => {
  const gate = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: 75, throughput: 10 }),
    workerGateFixture({ p95Ms: 100, throughput: 10 })
  );
  assert.equal(gate.status, "PASS");
  assert.equal(gate.p95.status, "PASS");
  assert.equal(gate.p95.reductionRatio, 0.25);
  assert.equal(gate.sequentialThroughput.status, "FAIL");
  assert.equal(gate.sequentialThroughput.gainRatio, 0);
});

test("native end-to-end gate passes a 25% sequential throughput gain even without a P95 gain", () => {
  const gate = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: 100, throughput: 12.5 }),
    workerGateFixture({ p95Ms: 100, throughput: 10 })
  );
  assert.equal(gate.status, "PASS");
  assert.equal(gate.p95.status, "FAIL");
  assert.equal(gate.p95.reductionRatio, 0);
  assert.equal(gate.sequentialThroughput.status, "PASS");
  assert.equal(gate.sequentialThroughput.gainRatio, 0.25);
});

test("native end-to-end gate fails when neither same-precision Worker+DB metric reaches 25%", () => {
  const gate = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: 90, throughput: 11 }),
    workerGateFixture({ p95Ms: 100, throughput: 10 })
  );
  assert.equal(gate.status, "FAIL");
  assert.equal(gate.p95.reductionRatio, 0.09999999999999998);
  assert.equal(gate.sequentialThroughput.gainRatio, 0.10000000000000009);
  assert.equal(gate.native.p95Ms, 90);
  assert.equal(gate.ts.p95Ms, 100);
});

test("native end-to-end gate is unable to verify insufficient samples or a missing TS control", () => {
  const insufficient = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: null, throughput: 20, samples: 19 }),
    workerGateFixture({ p95Ms: null, throughput: 10, samples: 19 })
  );
  assert.equal(insufficient.status, "UNABLE_TO_VERIFY");
  assert.equal(insufficient.p95.reductionRatio, null);
  assert.equal(insufficient.native.sampleCount, 19);
  assert.equal(insufficient.ts.sampleCount, 19);
  const missing = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: 75, throughput: 10 }),
    undefined
  );
  assert.equal(missing.status, "UNABLE_TO_VERIFY");
  assert.equal(missing.performed, false);
});

test("native end-to-end gate fails rather than certifying different business results", () => {
  const gate = createNativeEndToEndGate(
    workerGateFixture({ p95Ms: 50, throughput: 20, businessHash: "native" }),
    workerGateFixture({ p95Ms: 100, throughput: 10, businessHash: "ts" })
  );
  assert.equal(gate.status, "FAIL");
  assert.equal(gate.businessResultsEquivalent, false);
});

test("performance report exposes the same-precision TS comparison and raw gate metrics", () => {
  const requestBody = { observations: 40, fineGrid: false };
  const native = {
    ...workerGateFixture({ p95Ms: 75, throughput: 12.5 }),
    requestBody,
    deterministic: true
  };
  const ts = {
    ...workerGateFixture({ p95Ms: 100, throughput: 10 }),
    requestBody,
    deterministic: true
  };
  const report = createPerformanceReport(
    { workerDb: native, tsWorkerDb: ts },
    { repeats: 100, warmup: 3, serializationRepeats: 1 },
    ["benchmark"]
  );
  assert.equal(report.tsComparison.performed, true);
  assert.equal(report.tsComparison.businessResultsEquivalent, true);
  assert.equal(report.nativeEndToEndGate.status, "PASS");
  assert.equal(report.nativeEndToEndGate.p95.reductionRatio, 0.25);
  assert.equal(report.nativeEndToEndGate.sequentialThroughput.gainRatio, 0.25);
  assert.deepEqual(report.measurementOrder, ["workerDb", "tsWorkerDb"]);
  assert.equal(report.layers.workerDb.requestBody, undefined);
  assert.equal(report.layers.workerDb.businessResultSha256, "same");
});

test("performance report cannot claim an end-to-end result without a TS control", () => {
  const report = createPerformanceReport({}, { repeats: 1, warmup: 0 }, ["benchmark"]);
  assert.equal(report.tsComparison.performed, false);
  assert.equal(report.nativeEndToEndGate.status, "UNABLE_TO_VERIFY");
  assert.equal(report.nativeEndToEndGate.performed, false);
});

test("the IPC CLI observes one reused real C17 process across prepare/evaluate and jobs", () => {
  const directory = mkdtempSync(join(tmpdir(), "stepmark-habit-ipc-session-test-"));
  try {
    const output = join(directory, "report.json");
    const script = resolve(import.meta.dirname, "benchmark-habit-fit-ipc.mjs");
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        script,
        "--layers=ipc",
        "--repeats=2",
        "--warmup=1",
        "--serialization-repeats=1",
        `--output=${output}`
      ],
      {
        cwd: resolve(import.meta.dirname, "../../.."),
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true
      }
    );
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.layers.jsonIpc.completedNativeCalls, 4);
    assert.equal(report.layers.jsonIpc.spawnedNativeProcesses, 1);
    assert.equal(report.layers.jsonIpc.nativeProcessIds.length, 1);
    assert.equal(Number.isInteger(report.layers.jsonIpc.nativeProcessIds[0]), true);
    assert.equal(report.layers.jsonIpc.deterministic, true);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the minimal CLI measures two real C17 personal-fit calls per job", () => {
  const directory = mkdtempSync(join(tmpdir(), "stepmark-habit-ipc-test-"));
  try {
    const output = join(directory, "report.json");
    const script = resolve(import.meta.dirname, "benchmark-habit-fit-ipc.mjs");
    const run = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        script,
        "--layers=pure",
        "--repeats=1",
        "--warmup=0",
        "--serialization-repeats=1",
        `--output=${output}`
      ],
      {
        cwd: resolve(import.meta.dirname, "../../.."),
        encoding: "utf8",
        timeout: 30_000,
        windowsHide: true
      }
    );
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    const report = JSON.parse(readFileSync(output, "utf8"));
    assert.equal(report.synthetic, true);
    assert.equal(report.workload.nativeCallsPerJob, 2);
    assert.equal(report.workload.precision.fineGrid, false);
    assert.equal(report.layers.pureC.wallLatencyMs.sampleCount, 1);
    assert.equal(report.layers.pureC.wallLatencyMs.p50Ms !== null, true);
    assert.equal(report.layers.pureC.wallLatencyMs.p95Ms, null);
    assert.equal(report.layers.pureC.wallLatencyMs.p99Ms, null);
    assert.equal(report.layers.pureC.completedNativeCalls, 2);
    assert.equal(report.layers.jsonIpc, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
