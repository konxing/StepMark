import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResearchPayload } from "@stepmark/core/ai-native";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";
import { exactResearchLock } from "../src/server/native/exact-research-lock";
import { sha256Text } from "../src/server/evidence-trace";

const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const configured = process.env.RESEARCH_NATIVE_BINARY;
const testBinaryPath = configured ?? binaryPath;
const binarySha256 = configured
  ? process.env.RESEARCH_NATIVE_SHA256!
  : createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const control = { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 };

function adapter(overrides: { binaryPath?: string; expectedSha256?: string } = {}) {
  return new RustResearchAdapter({ binaryPath: testBinaryPath, expectedSha256: binarySha256, ...overrides });
}

function payload(name: string): ResearchPayload {
  const fixture = JSON.parse(
    readFileSync(resolve(coreRoot, `src/ai-native-research/fixtures/${name}.json`), "utf8")
  );
  return fixture.payload;
}

test("real Rust describe returns executable research capabilities only", async () => {
  const result = await adapter().describe();
  assert.equal(result.engineLanguage, "rust");
  assert.equal(result.protocolVersion, 1);
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.adoptionAllowed, false);
  const reference = JSON.parse(readFileSync(
    resolve(coreRoot, "src/ai-native-research/fixtures/expected/describe.response.json"), "utf8"
  ));
  assert.deepEqual(result.models, reference.result.models);
});

test("real Rust run validates identity, output and exact request/response trace", async () => {
  const request = payload("volatility-select");
  const executed = await adapter().run(request, control);
  assert.equal(executed.result.jobKey, request.jobKey);
  assert.equal(executed.result.modelCode, request.modelCode);
  assert.equal(executed.result.mode, request.mode);
  assert.equal(executed.result.stage, request.stage);
  assert.equal(executed.result.inputRevision, request.inputRevision);
  assert.equal(executed.result.adoptionAllowed, false);
  assert.equal(executed.trace.protocolVersion, 1);
  assert.equal(executed.trace.schemaVersion, 2);
  assert.equal(executed.trace.engineSha256, binarySha256);
  const sent = JSON.parse(executed.trace.requestText);
  assert.equal(sent.op, "run");
  assert.equal(sent.payload.jobKey, request.jobKey);
  assert.equal(sent.payload.budget.maxThreads, 1);
  assert.equal(JSON.parse(executed.trace.responseText).requestId, sent.requestId);
});

test("Rust request budgets cannot exceed the execution control", async () => {
  const request = payload("volatility-select");
  request.budget.maxThreads = 2;
  await assert.rejects(
    adapter().run(request, control),
    (error: { code?: string }) => error.code === "NATIVE_INVALID_REQUEST"
  );
});

test("missing or changed Rust binaries fail closed", async () => {
  await assert.rejects(
    adapter({ binaryPath: resolve(coreRoot, "native-research/target/release/not-present.exe") }).run(
      payload("volatility-select"),
      control
    ),
    (error: { code?: string }) => error.code === "NATIVE_BINARY_UNAVAILABLE"
  );
  await assert.rejects(
    adapter({ expectedSha256: "0".repeat(64) }).run(payload("volatility-select"), control),
    (error: { code?: string }) => error.code === "NATIVE_BINARY_HASH_MISMATCH"
  );
});

test("the exact B03 lock rejects a changed trace, lock or engine identity before IPC", () => {
  const responseText = readFileSync(resolve(
    coreRoot, "src/ai-native-research/fixtures/expected/hier-select.response.json"
  ), "utf8");
  const response = JSON.parse(responseText);
  const select = response.result;
  const trusted = { version: select.engineVersion, sha256: binarySha256 };
  const trace = {
    requestText: "", requestHash: sha256Text(""), responseText, responseHash: sha256Text(responseText),
    engineVersion: trusted.version, engineSha256: trusted.sha256, protocolVersion: 1, schemaVersion: 2,
    startedAt: "", finishedAt: "",
    resourceUsage: { peakRssBytes: null, cpuTimeSeconds: null, source: "unavailable" }
  } as const;
  const request: ResearchPayload = {
    ...payload("hier-predict"), jobKey: select.jobKey, inputRevision: select.inputRevision,
    input: { locked: select.output.locked }
  };
  const code = /NATIVE_LOCK_TRACE_MISMATCH/u;
  assert.throws(() => exactResearchLock(request, { ...trace, responseHash: "0".repeat(64) }, trusted), code);
  assert.throws(() => exactResearchLock(request, trace, { ...trusted, sha256: "0".repeat(64) }), code);
  assert.throws(() => exactResearchLock({
    ...request, input: { locked: { ...select.output.locked, hMax: 3 } }
  }, trace, trusted), code);
});
