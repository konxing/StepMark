import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ResearchPayload } from "@stepmark/core/ai-native";
import { RustResearchAdapter } from "../src/server/native/rust-research-adapter";

const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const binaryPath = resolve(
  coreRoot,
  "native-research/target/release",
  process.platform === "win32" ? "stepmark-research-engine.exe" : "stepmark-research-engine"
);
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const control = { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 256 };

function adapter(overrides: { binaryPath?: string; expectedSha256?: string } = {}) {
  return new RustResearchAdapter({ binaryPath, expectedSha256: binarySha256, ...overrides });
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
  assert.equal(result.models.length, 5);
  assert.equal(
    result.models.some((model) =>
      ["habit-hier-map-v1", "ability-context-v1", "learning-dual-v1", "intervention-rule-v1"].includes(
        model.modelCode
      )
    ),
    false
  );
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
