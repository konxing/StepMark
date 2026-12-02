import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { runNativeJsonLine } from "../src/server/native/native-process";

const repositoryRoot = resolve(import.meta.dirname, "../../..");
const helper = resolve(import.meta.dirname, "../test/native-process-child.mjs");
const binaryPath = process.execPath;
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const outputArgument = process.argv.find((value) => value.startsWith("--output="));
const output = outputArgument
  ? resolve(process.cwd(), outputArgument.slice(9))
  : resolve(repositoryRoot, "docs/validation/v3.2/native-faults.json");
const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  status: "FAIL",
  synthetic: true,
  platform: process.platform,
  node: process.version,
  binarySha256,
  cases: [],
  healthyAfterFaults: null,
  limitations: [
    "The fixture child is Node.js; C17/Rust numerical results are covered by their own real-engine suites.",
    "stopLatencyMs measures the native adapter's kill/abort callback to the child close event; pre-spawn failures have no stop latency.",
    "Windows WorkingSet sampling is polling-based and not an OS-enforced address-space cap."
  ],
  error: null
};
let requestId = 0;

function options(mode, control = {}, args = [helper, mode]) {
  return {
    binaryPath,
    args,
    expectedSha256: binarySha256,
    expectedEngineVersion: "test-engine-v1",
    protocolVersion: 1,
    schemaVersion: null,
    requestText: JSON.stringify({
      protocolVersion: 1,
      requestId: ++requestId,
      operation: "fit",
      request: { echo: "bounded-synthetic-request" }
    }),
    control: { timeoutMs: 2000, maxThreads: 1, memoryBudgetMb: 128, ...control }
  };
}

async function expectFault(name, mode, expectedError, control = {}, requireStopLatency = false) {
  const started = performance.now();
  let observedError = null;
  let stopLatencyMs = null;
  try {
    await runNativeJsonLine(options(mode, control));
  } catch (error) {
    observedError = error?.code ?? error?.message ?? "UNKNOWN";
    stopLatencyMs = typeof error?.stopLatencyMs === "number" ? error.stopLatencyMs : null;
  }
  const wallMs = performance.now() - started;
  assert.equal(observedError, expectedError, name);
  if (requireStopLatency) {
    assert.ok(Number.isFinite(stopLatencyMs) && stopLatencyMs >= 0, `${name}: stop latency missing`);
  }
  report.cases.push({ name, expectedError, observedError, stopLatencyMs, wallMs });
}

async function cancellation() {
  const directory = mkdtempSync(join(tmpdir(), "stepmark-native-acceptance-"));
  const marker = join(directory, "ready");
  const controller = new AbortController();
  const started = performance.now();
  const pending = runNativeJsonLine(options(
    "hang",
    { timeoutMs: 5000, signal: controller.signal },
    [helper, "hang", marker]
  ));
  try {
    const deadline = Date.now() + 3000;
    while (!existsSync(marker)) {
      if (Date.now() >= deadline) throw new Error("cancellation child did not become ready");
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    controller.abort();
    let error;
    try { await pending; } catch (caught) { error = caught; }
    assert.equal(error?.code, "NATIVE_CANCELLED");
    assert.ok(Number.isFinite(error?.stopLatencyMs) && error.stopLatencyMs >= 0);
    report.cases.push({
      name: "in_flight_cancellation",
      expectedError: "NATIVE_CANCELLED",
      observedError: error.code,
      stopLatencyMs: error.stopLatencyMs,
      wallMs: performance.now() - started
    });
  } finally {
    controller.abort();
    await pending.catch(() => {});
    rmSync(directory, { recursive: true, force: true });
  }
}

try {
  await expectFault("child_exit", "exit", "NATIVE_PROCESS_EXIT");
  await expectFault("corrupt_output", "corrupt", "NATIVE_INVALID_RESPONSE");
  await expectFault("wrong_engine_version", "wrong-version", "NATIVE_ENGINE_VERSION_MISMATCH");
  await expectFault("timeout", "hang", "NATIVE_TIMEOUT", { timeoutMs: 120 }, true);
  await expectFault(
    "rss_budget",
    "memory",
    "NATIVE_MEMORY_BUDGET_EXCEEDED",
    { timeoutMs: 5000, memoryBudgetMb: 64 },
    true
  );
  await cancellation();
  const healthy = await runNativeJsonLine(options("valid"));
  assert.deepEqual(healthy.response.result, { echo: "bounded-synthetic-request" });
  report.healthyAfterFaults = {
    ok: healthy.response.ok,
    requestHash: healthy.trace.requestHash,
    responseHash: healthy.trace.responseHash,
    engineSha256: healthy.trace.engineSha256
  };
  report.status = "PASS";
} catch (error) {
  report.error = error instanceof Error ? error.message.slice(0, 200) : "NATIVE_ACCEPTANCE_FAILED";
  process.exitCode = 1;
} finally {
  report.generatedAt = new Date().toISOString();
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ status: report.status, output, cases: report.cases.length, error: report.error }));
}
