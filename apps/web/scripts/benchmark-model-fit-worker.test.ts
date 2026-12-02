import test from "node:test";
import assert from "node:assert/strict";
import {
  assertIsolatedBenchmarkDatabase,
  canonicalWorkerBusinessResult
} from "./benchmark-model-fit-worker.ts";
import * as workerBenchmark from "./benchmark-model-fit-worker.ts";

test("worker benchmark accepts only the wrapper-marked loopback database", () => {
  assert.equal(
    assertIsolatedBenchmarkDatabase({
      DATABASE_URL: "postgresql://stepmark@127.0.0.1:55432/postgres",
      STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
    }),
    true
  );
});

test("worker business comparison removes only native execution observation fields", () => {
  const tsResult = {
    source: "candidate",
    aiStatus: "no_change",
    decision: "adopt",
    reason: "validated",
    scoredDays: 9,
    applied: true,
    changedKeys: ["alpha"]
  };
  assert.equal(
    canonicalWorkerBusinessResult({ ...tsResult, nativeTraceCount: 2 }),
    '{"aiStatus":"no_change","applied":true,"changedKeys":["alpha"],"decision":"adopt","reason":"validated","scoredDays":9,"source":"candidate"}'
  );
  assert.equal(
    canonicalWorkerBusinessResult({ ...tsResult, nativeTraceCount: 2 }),
    canonicalWorkerBusinessResult(tsResult)
  );
});

test("worker business comparison does not hide a native and TS decision mismatch", () => {
  const nativeResult = {
    source: "candidate",
    aiStatus: "no_change",
    decision: "adopt",
    reason: "validated",
    scoredDays: 9,
    applied: true,
    changedKeys: ["alpha"],
    nativeTraceCount: 2
  };
  assert.notEqual(
    canonicalWorkerBusinessResult(nativeResult),
    canonicalWorkerBusinessResult({ ...nativeResult, decision: "keep", applied: false })
  );
});

test("worker benchmark rejects an unmarked or non-loopback database", () => {
  assert.throws(
    () =>
      assertIsolatedBenchmarkDatabase({
        DATABASE_URL: "postgresql://stepmark@127.0.0.1:55432/postgres"
      }),
    /isolated PostgreSQL wrapper/
  );
  assert.throws(
    () =>
      assertIsolatedBenchmarkDatabase({
        DATABASE_URL: "postgresql://stepmark@database.example:5432/postgres",
        STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
      }),
    /loopback/
  );
  assert.throws(
    () =>
      assertIsolatedBenchmarkDatabase({
        STEPMARK_ISOLATED_SCRATCH_ROOT: "C:\\Temp\\stepmark-v32-pg-test"
      }),
    /DATABASE_URL/
  );
});

test("the new report preserves the exact pre-session FAIL gate and metrics", () => {
  const reference = workerBenchmark.createPreSessionEvidenceReference({
    generatedAt: "2026-12-01T09:49:43.878Z",
    nativeEndToEndGate: {
      status: "FAIL",
      reason: "neither same-precision Worker+DB metric reaches the 25% target",
      native: { p95Ms: 122.95059990882874, sequentialJobsPerSecond: 9.553139207711764 },
      ts: { p95Ms: 85.99559998512268, sequentialJobsPerSecond: 13.367783715919044 }
    }
  });
  assert.deepEqual(reference, {
    evidencePath: "docs/validation/evidence/habit-fit-ipc-performance.pre-session.json",
    generatedAt: "2026-12-01T09:49:43.878Z",
    gateStatus: "FAIL",
    reason: "neither same-precision Worker+DB metric reaches the 25% target",
    nativeWorkerDb: { p95Ms: 122.95059990882874, sequentialJobsPerSecond: 9.553139207711764 },
    tsWorkerDb: { p95Ms: 85.99559998512268, sequentialJobsPerSecond: 13.367783715919044 }
  });
});
