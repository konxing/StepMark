import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  fitHabitStateGrid,
  preparePersonalHabitFit,
  type HabitStateParameters
} from "@stepmark/core";
import {
  CHabitFitAdapter,
  type CHabitFitResult
} from "../src/server/native/c-habit-fit-adapter";

const coreRoot = resolve(import.meta.dirname, "../../../packages/core");
const engineVersion = "stepmark-habit-fit-c17-v1";
const binaryPath = resolve(
  coreRoot,
  "native/bin",
  process.platform === "win32" ? `${engineVersion}.exe` : engineVersion
);
const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8")) as {
  binarySha256: string;
};
const prior: HabitStateParameters = {
  alpha: 0.1,
  beta: 0.08,
  rho: 0.12,
  hMax: 4,
  hMin: 0,
  q: 0.02,
  discrimination: 1.2,
  thresholds: [-1.5, -0.5, 0.5, 1.5]
};
const observations = Array.from({ length: 12 }, (_, index) => ({
  atMs: index * 86_400_000,
  level: ([1, 3, 2, 4] as const)[index % 4],
  transition: (["reinforcement", "decline", "recovery", "none"] as const)[index % 4]
}));
const control = { timeoutMs: 10_000, maxThreads: 2, memoryBudgetMb: 128 };

function assertClose(actual: unknown, expected: unknown, path = "result") {
  if (typeof expected === "number") {
    assert.equal(typeof actual, "number", path);
    assert.ok(Math.abs((actual as number) - expected) <= 1e-9, `${path}: ${actual} != ${expected}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), path);
    assert.equal((actual as unknown[]).length, expected.length, path);
    expected.forEach((entry, index) => assertClose((actual as unknown[])[index], entry, `${path}[${index}]`));
    return;
  }
  if (expected && typeof expected === "object") {
    assert.ok(actual && typeof actual === "object" && !Array.isArray(actual), path);
    assert.deepEqual(Object.keys(actual).sort(), Object.keys(expected).sort(), path);
    for (const [key, value] of Object.entries(expected)) {
      assertClose((actual as Record<string, unknown>)[key], value, `${path}.${key}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, path);
}

function adapter(overrides: { binaryPath?: string; expectedSha256?: string } = {}) {
  return new CHabitFitAdapter({
    binaryPath,
    expectedSha256: manifest.binarySha256,
    ...overrides
  });
}

function assertFitResult(
  actual: CHabitFitResult,
  expected: ReturnType<typeof fitHabitStateGrid>
) {
  const { iterations, ...fit } = actual;
  assert.ok(Number.isSafeInteger(iterations) && iterations >= 0);
  assertClose(fit, expected);
}

test("real C17 describe advertises the pinned protocol and fit operation", async () => {
  const description = await adapter().describe();
  assert.equal(description.protocolVersion, 1);
  assert.equal(description.engineVersion, engineVersion);
  assert.deepEqual(description.result.operations, ["describe", "fit", "personal-fit"]);
  assert.equal(description.result.maxThreads >= 2, true);
});

test("real C17 fit matches TypeScript numerics and records exact execution trace", async () => {
  const request = { observations, prior, incumbent: prior, fineGrid: false, maxThreads: 2 };
  const expected = fitHabitStateGrid(observations, prior, prior);
  const executed = await adapter().run(request, control);
  assert.equal(executed.result.fitted, expected.fitted);
  assert.equal(executed.result.reason, expected.reason);
  assert.deepEqual(executed.result.fittedKeys, expected.fittedKeys);
  assert.equal(executed.result.evidenceCount, expected.evidenceCount);
  assert.equal(executed.result.distinctDays, expected.distinctDays);
  for (const key of ["alpha", "beta", "rho"] as const) {
    assert.ok(Math.abs(executed.result.parameters[key] - expected.parameters[key]) <= 1e-9);
    if (expected.posteriorSd[key] !== undefined) {
      assert.ok(Math.abs(executed.result.posteriorSd[key]! - expected.posteriorSd[key]!) <= 1e-9);
    }
  }
  const sent = JSON.parse(executed.trace.requestText);
  assert.equal(sent.operation, "fit");
  assert.equal(sent.request.maxThreads, 2);
  assert.equal(sent.request.observations[0].atMs, 0);
  assert.equal(executed.trace.engineSha256, manifest.binarySha256);
  assert.equal(executed.trace.requestHash.length, 64);
  assert.equal(executed.trace.responseHash.length, 64);
});

test("missing pinned C17 binary fails without a TypeScript fallback", async () => {
  const missing = adapter({ binaryPath: resolve(coreRoot, "native/bin/not-present.exe") });
  await assert.rejects(
    missing.run(
      { observations, prior, incumbent: prior, fineGrid: false, maxThreads: 1 },
      { ...control, maxThreads: 1 }
    ),
    (error: { code?: string }) => error.code === "NATIVE_BINARY_UNAVAILABLE"
  );
});

test("native domain errors and invalid local requests remain distinguishable", async () => {
  await assert.rejects(
    adapter().run(
      {
        observations,
        prior: { ...prior, discrimination: 0 },
        incumbent: prior,
        fineGrid: false,
        maxThreads: 1
      },
      { ...control, maxThreads: 1 }
    ),
    (error: { code?: string }) => error.code === "NATIVE_INVALID_ARGUMENT"
  );
  await assert.rejects(
    adapter().run(
      {
        observations: [{ ...observations[0]!, level: Number.NaN as 0 }],
        prior,
        incumbent: prior,
        fineGrid: false,
        maxThreads: 1
      },
      { ...control, maxThreads: 1 }
    ),
    (error: { code?: string }) => error.code === "NATIVE_INVALID_REQUEST"
  );
});

test("personal-fit prepares training and evaluates the complete batch through real C17", async () => {
  const rows = Array.from({ length: 40 }, (_, index) => ({
    atMs: (index + 1) * 86_400_000,
    level: ([4, 3, 1, 2, 3, 4] as const)[index % 6],
    transition: (["reinforcement", "decline", "recovery", "none"] as const)[index % 4]
  }));
  const options = { incumbent: prior, testedThrough: null, fitOptions: { fineGrid: false } };
  const expectedPrepared = preparePersonalHabitFit(rows, prior, options);
  const native = adapter();
  const nativePrepared = await native.prepare(rows, prior, options, {
    ...control,
    maxThreads: 1
  });
  try {
    assert.equal(nativePrepared.canPropose, expectedPrepared.canPropose);
    assertClose(nativePrepared.trainingSummary(), expectedPrepared.trainingSummary(), "trainingSummary");
    const [actual, expected] = await Promise.all([
      nativePrepared.evaluate(),
      Promise.resolve(expectedPrepared.evaluate())
    ]);
    assertClose(actual, expected);
    assert.equal(nativePrepared.nativeTraces().length, 2);
    for (const trace of nativePrepared.nativeTraces()) {
      assert.equal(JSON.parse(trace.requestText).operation, "personal-fit");
      assert.equal(JSON.parse(trace.requestText).request.testedThrough, null);
      assert.equal(trace.engineSha256, manifest.binarySha256);
    }
  } finally {
    await native.close();
  }
});

async function waitForProcessExit(pid: number) {
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() >= deadline) assert.fail(`native process ${pid} is still alive`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
}

const personalRows = Array.from({ length: 40 }, (_, index) => ({
  atMs: (index + 1) * 86_400_000,
  level: ([4, 3, 1, 2, 3, 4] as const)[index % 6],
  transition: (["reinforcement", "decline", "recovery", "none"] as const)[index % 4]
}));
const personalOptions = { incumbent: prior, testedThrough: null, fitOptions: { fineGrid: false } };

test("one real C17 pid serves prepare/evaluate and consecutive jobs, then close leaves no process", async () => {
  const native = adapter();
  const requestIds: Array<number | string> = [];
  let pid: number | null = null;
  try {
    for (let job = 0; job < 2; job++) {
      const prepared = await native.prepare(personalRows, prior, personalOptions, {
        ...control,
        maxThreads: 1
      });
      await prepared.evaluate();
      const diagnostics = await native.nativeProcessDiagnostics();
      assert.equal(diagnostics.processStarts, 1);
      assert.equal(diagnostics.reusable, true);
      assert.ok(diagnostics.processId && diagnostics.processId > 0);
      pid ??= diagnostics.processId;
      assert.equal(diagnostics.processId, pid);
      assert.doesNotThrow(() => process.kill(pid!, 0));
      for (const trace of prepared.nativeTraces()) {
        const request = JSON.parse(trace.requestText);
        const response = JSON.parse(trace.responseText);
        assert.equal(response.requestId, request.requestId);
        requestIds.push(request.requestId);
      }
    }
    assert.equal(new Set(requestIds).size, 4);
  } finally {
    await native.close();
  }
  assert.ok(pid);
  await waitForProcessExit(pid!);
  const closed = await native.nativeProcessDiagnostics();
  assert.equal(closed.processStarts, 1);
  assert.equal(closed.processId, null);
  assert.equal(closed.reusable, false);
});

test("concurrent real C17 calls retain request identity on one serialized process", async () => {
  const native = adapter();
  try {
    const longRows = personalRows;
    const shortRequest = { observations, prior, incumbent: prior, fineGrid: false, maxThreads: 1 };
    const longRequest = { observations: longRows, prior, incumbent: prior, fineGrid: false, maxThreads: 1 };
    const [short, long] = await Promise.all([
      native.run(shortRequest, { ...control, maxThreads: 1 }),
      native.run(longRequest, { ...control, maxThreads: 1 })
    ]);
    assertFitResult(short.result, fitHabitStateGrid(observations, prior, prior));
    assertFitResult(long.result, fitHabitStateGrid(longRows, prior, prior));
    for (const executed of [short, long]) {
      assert.equal(
        JSON.parse(executed.trace.responseText).requestId,
        JSON.parse(executed.trace.requestText).requestId
      );
    }
    assert.equal((await native.nativeProcessDiagnostics()).processStarts, 1);
  } finally {
    await native.close();
  }
});

test("a real C17 timeout poisons its pid and the next call uses a healthy new session", async () => {
  const native = adapter();
  const request = { observations, prior, incumbent: prior, fineGrid: false, maxThreads: 1 };
  const faultRequest = {
    ...request,
    observations: Array.from({ length: 500 }, (_, index) => ({
      atMs: (index + 1) * 86_400_000,
      level: ([4, 3, 1, 2, 3, 4] as const)[index % 6],
      transition: (["reinforcement", "decline", "recovery", "none"] as const)[index % 4]
    })),
    fineGrid: true
  };
  try {
    await assert.rejects(
      native.run(faultRequest, { ...control, maxThreads: 1, timeoutMs: 1 }),
      (error: { code?: string; stopLatencyMs?: number }) => {
        assert.equal(error.code, "NATIVE_TIMEOUT");
        assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs! >= 0);
        return true;
      }
    );
    const failed = await native.nativeProcessDiagnostics();
    assert.equal(failed.processStarts, 1);
    assert.equal(failed.reusable, false);
    assert.equal(failed.processId, null);
    assert.ok(failed.lastProcessId && failed.lastProcessId > 0);
    await waitForProcessExit(failed.lastProcessId!);

    const healthy = await native.run(request, { ...control, maxThreads: 1 });
    assertFitResult(healthy.result, fitHabitStateGrid(observations, prior, prior));
    const replacement = await native.nativeProcessDiagnostics();
    assert.equal(replacement.processStarts, 2);
    assert.equal(replacement.reusable, true);
    assert.ok(replacement.processId && replacement.processId !== failed.lastProcessId);
  } finally {
    await native.close();
  }
});
