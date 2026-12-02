import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as nativeProcess from "../src/server/native/native-process";
import { runNativeJsonLine } from "../src/server/native/native-process";

const binaryPath = process.execPath;
const binarySha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
const helper = resolve(import.meta.dirname, "native-process-child.mjs");
const requestText = JSON.stringify({
  protocolVersion: 1,
  requestId: 1,
  operation: "fit",
  request: { echo: "bounded" }
});

function options(mode: string, overrides: Record<string, unknown> = {}) {
  return {
    binaryPath,
    args: [helper, mode],
    expectedSha256: binarySha256,
    expectedEngineVersion: "test-engine-v1",
    protocolVersion: 1,
    schemaVersion: null,
    requestText,
    control: { timeoutMs: 2000, maxThreads: 1, memoryBudgetMb: 128 },
    ...overrides
  };
}

test("a pinned child returns one validated response and exact request/response hashes", async () => {
  const executed = await runNativeJsonLine(options("valid"));
  assert.deepEqual(executed.response.result, { echo: "bounded" });
  assert.equal(executed.trace.requestText, requestText);
  assert.equal(executed.trace.requestHash, createHash("sha256").update(requestText).digest("hex"));
  assert.equal(executed.trace.responseText.endsWith("\n"), false);
  assert.equal(
    executed.trace.responseHash,
    createHash("sha256").update(executed.trace.responseText).digest("hex")
  );
  assert.equal(executed.trace.engineSha256, binarySha256);
  assert.equal(executed.trace.engineVersion, "test-engine-v1");
  assert.equal(executed.trace.protocolVersion, 1);
  assert.equal(executed.trace.schemaVersion, null);
  assert.ok(Date.parse(executed.trace.finishedAt) >= Date.parse(executed.trace.startedAt));
});

test("one Windows CRLF frame terminator is accepted without changing the JSON hash input", async () => {
  const executed = await runNativeJsonLine(options("crlf"));
  assert.deepEqual(executed.response.result, { echo: "bounded" });
  assert.equal(executed.trace.responseText.includes("\r"), false);
  assert.equal(executed.trace.responseText.includes("\n"), false);
});

test("missing or changed binaries fail before a child is launched", async () => {
  await assert.rejects(
    runNativeJsonLine(options("valid", { binaryPath: resolve("missing-native-binary") })),
    (error: any) => error.code === "NATIVE_BINARY_UNAVAILABLE"
  );
  await assert.rejects(
    runNativeJsonLine(options("valid", { expectedSha256: "0".repeat(64) })),
    (error: any) => error.code === "NATIVE_BINARY_HASH_MISMATCH"
  );
});

test("corrupt, non-finite, invalid UTF-8 and multiple responses are rejected", async () => {
  for (const mode of ["corrupt", "nonfinite", "invalid-utf8", "multiple"]) {
    await assert.rejects(
      runNativeJsonLine(options(mode)),
      (error: any) => error.code === "NATIVE_INVALID_RESPONSE",
      mode
    );
  }
});

test("an incompatible engine version is not accepted", async () => {
  await assert.rejects(
    runNativeJsonLine(options("wrong-version")),
    (error: any) => error.code === "NATIVE_ENGINE_VERSION_MISMATCH"
  );
});

test("a child exit without one valid response is a traceable process failure", async () => {
  await assert.rejects(
    runNativeJsonLine(options("exit")),
    (error: any) => error.code === "NATIVE_PROCESS_EXIT"
  );
});

test("timeout terminates only the spawned child and returns a bounded error", async () => {
  const started = Date.now();
  await assert.rejects(
    runNativeJsonLine(options("hang", {
      control: { timeoutMs: 100, maxThreads: 1, memoryBudgetMb: 128 }
    })),
    (error: any) => {
      assert.equal(error.code, "NATIVE_TIMEOUT");
      assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
      return true;
    }
  );
  assert.ok(Date.now() - started < 1500);
});

test("cancellation aborts an in-flight native request", async () => {
  const directory = mkdtempSync(join(tmpdir(), "stepmark-native-cancel-"));
  const marker = join(directory, "ready");
  const controller = new AbortController();
  const rejected = assert.rejects(
    runNativeJsonLine(options("hang", {
      args: [helper, "hang", marker],
      control: { timeoutMs: 2000, maxThreads: 1, memoryBudgetMb: 128, signal: controller.signal }
    })),
    (error: any) => {
      assert.equal(error.code, "NATIVE_CANCELLED");
      assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
      return true;
    }
  );
  try {
    const deadline = Date.now() + 2000;
    while (!existsSync(marker)) {
      if (Date.now() >= deadline) throw new Error("native child did not reach the hanging state");
      await new Promise((resolveWait) => setTimeout(resolveWait, 5));
    }
    controller.abort();
    await rejected;
  } finally {
    controller.abort();
    await rejected;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an owned child exceeding its RSS budget is stopped without blocking a healthy request", async () => {
  const started = Date.now();
  await assert.rejects(
    runNativeJsonLine(options("memory", {
      control: { timeoutMs: 2000, maxThreads: 1, memoryBudgetMb: 64 }
    })),
    (error: any) => {
      assert.equal(error.code, "NATIVE_MEMORY_BUDGET_EXCEEDED");
      assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
      return true;
    }
  );
  assert.ok(Date.now() - started < 1500);
  const healthy = await runNativeJsonLine(options("valid"));
  assert.deepEqual(healthy.response.result, { echo: "bounded" });
});

test("non-single-line and oversized requests are rejected before spawn", async () => {
  await assert.rejects(
    runNativeJsonLine(options("valid", { requestText: `${requestText}\n${requestText}` })),
    (error: any) => error.code === "NATIVE_INVALID_REQUEST"
  );
  await assert.rejects(
    runNativeJsonLine(options("valid", { requestText: " ".repeat(8 * 1024 * 1024 + 1) })),
    (error: any) => error.code === "NATIVE_INVALID_REQUEST"
  );
});

function sessionOptions(mode: string, overrides: Record<string, unknown> = {}) {
  const configured = options(mode, overrides);
  const { requestText: _requestText, control: _control, ...base } = configured;
  return { idleTimeoutMs: 5000, shutdownTimeoutMs: 250, ...base, ...overrides };
}

function sessionRequest(
  requestId: number | string,
  action = "echo",
  echo = String(requestId),
  delayMs?: number
) {
  return JSON.stringify({
    protocolVersion: 1,
    requestId,
    operation: "fit",
    request: { echo, action, ...(delayMs === undefined ? {} : { delayMs }) }
  });
}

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

test("a persistent session serializes concurrent calls on one real pid without mixing identities", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId;
  assert.ok(pid && pid > 0);
  assert.doesNotThrow(() => process.kill(pid!, 0));
  try {
    const slow = session.execute(sessionRequest(1, "delay", "first", 40), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    const fast = session.execute(sessionRequest("second", "echo", "second"), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    const [first, second] = await Promise.all([slow, fast]);
    assert.deepEqual(first.response.result, { echo: "first" });
    assert.deepEqual(second.response.result, { echo: "second" });
    assert.equal(JSON.parse(first.trace.responseText).requestId, 1);
    assert.equal(JSON.parse(second.trace.responseText).requestId, "second");
    assert.equal(session.processId, pid);
    assert.equal(session.reusable, true);
  } finally {
    await session.close();
  }
  await waitForProcessExit(pid!);
});

test("a mismatched session response is fatal and a replacement session is healthy", async () => {
  const broken = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const brokenPid = broken.processId!;
  try {
    await assert.rejects(
      broken.execute(sessionRequest(7, "wrong-id"), {
        timeoutMs: 1000,
        maxThreads: 1,
        memoryBudgetMb: 128
      }),
      (error: any) => {
        assert.equal(error.code, "NATIVE_INVALID_RESPONSE");
        assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
        return true;
      }
    );
    assert.equal(broken.reusable, false);
  } finally {
    await broken.close();
  }
  await waitForProcessExit(brokenPid);

  const healthy = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  try {
    const executed = await healthy.execute(sessionRequest(8), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    assert.deepEqual(executed.response.result, { echo: "8" });
    assert.notEqual(healthy.processId, brokenPid);
  } finally {
    await healthy.close();
  }
});

test("queued requests have independent timeout and cancellation without poisoning a healthy session", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId!;
  try {
    const first = session.execute(sessionRequest(1, "delay", "first", 60), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    const timedOut = session.execute(sessionRequest(2), {
      timeoutMs: 10,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    const timedOutAssertion = assert.rejects(
      timedOut,
      (error: any) => error.code === "NATIVE_TIMEOUT"
    );
    const controller = new AbortController();
    const cancelled = session.execute(sessionRequest(3), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128,
      signal: controller.signal
    });
    const cancelledAssertion = assert.rejects(
      cancelled,
      (error: any) => error.code === "NATIVE_CANCELLED"
    );
    controller.abort();
    await timedOutAssertion;
    await cancelledAssertion;
    assert.deepEqual((await first).response.result, { echo: "first" });
    const healthy = await session.execute(sessionRequest(4), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    });
    assert.deepEqual(healthy.response.result, { echo: "4" });
    assert.equal(session.processId, pid);
    assert.equal(session.reusable, true);
  } finally {
    await session.close();
  }
});

test("idle cleanup terminates the real child and concurrent close calls are idempotent", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(
    sessionOptions("session", { idleTimeoutMs: 25 })
  );
  const pid = session.processId!;
  await session.execute(sessionRequest(1), {
    timeoutMs: 1000,
    maxThreads: 1,
    memoryBudgetMb: 128
  });
  await waitForProcessExit(pid);
  assert.equal(session.reusable, false);
  await Promise.all([session.close(), session.close()]);
  await waitForProcessExit(pid);
});

test("closing an in-flight session cancels bounded work and leaves no child behind", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId!;
  const pending = session.execute(sessionRequest(1, "hang"), {
    timeoutMs: 2000,
    maxThreads: 1,
    memoryBudgetMb: 128
  });
  const rejected = assert.rejects(pending, (error: any) => {
    assert.equal(error.code, "NATIVE_CANCELLED");
    assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
    return true;
  });
  await session.close();
  await rejected;
  await session.close();
  await waitForProcessExit(pid);
});

test("session corrupt and oversized frames are fatal instead of being reused", async () => {
  for (const action of ["corrupt", "oversize"]) {
    const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
    const pid = session.processId!;
    try {
      await assert.rejects(
        session.execute(sessionRequest(1, action), {
          timeoutMs: 2000,
          maxThreads: 1,
          memoryBudgetMb: 128
        }),
        (error: any) => error.code === "NATIVE_INVALID_RESPONSE",
        action
      );
      assert.equal(session.reusable, false);
    } finally {
      await session.close();
    }
    await waitForProcessExit(pid);
  }
});

test("a session rejects an unsolicited second frame and never reuses that process", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId!;
  const executed = await session.execute(sessionRequest(1, "multiple"), {
    timeoutMs: 1000,
    maxThreads: 1,
    memoryBudgetMb: 128
  });
  assert.deepEqual(executed.response.result, { echo: "1" });
  await waitForProcessExit(pid);
  assert.equal(session.reusable, false);
  await assert.rejects(
    session.execute(sessionRequest(2), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128
    }),
    (error: any) => error.code === "NATIVE_SESSION_CLOSED" || error.code === "NATIVE_PROCESS_EXIT"
  );
  await session.close();
});

test("the persistent session memory monitor stops only its owned child", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId!;
  try {
    await assert.rejects(
      session.execute(sessionRequest(1, "memory"), {
        timeoutMs: 2000,
        maxThreads: 1,
        memoryBudgetMb: 64
      }),
      (error: any) => {
        assert.equal(error.code, "NATIVE_MEMORY_BUDGET_EXCEEDED");
        assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
        return true;
      }
    );
    assert.equal(session.reusable, false);
  } finally {
    await session.close();
  }
  await waitForProcessExit(pid);

  const healthy = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  try {
    const executed = await healthy.execute(sessionRequest(2), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 64
    });
    assert.deepEqual(executed.response.result, { echo: "2" });
  } finally {
    await healthy.close();
  }
});

test("business response validation failure poisons the session and stops its child", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const pid = session.processId!;
  try {
    await assert.rejects(
      session.execute(sessionRequest(1), {
        timeoutMs: 1000,
        maxThreads: 1,
        memoryBudgetMb: 128
      }, () => {
        throw Object.assign(new Error("invalid business payload"), { code: "NATIVE_INVALID_RESPONSE" });
      }),
      (error: any) => {
        assert.equal(error.code, "NATIVE_INVALID_RESPONSE");
        assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
        return true;
      }
    );
    assert.equal(session.reusable, false);
  } finally {
    await session.close();
  }
  await waitForProcessExit(pid);
});

test("an unused session with a pre-aborted request still idles out", async () => {
  const session = await nativeProcess.openNativeJsonLineSession(
    sessionOptions("session", { idleTimeoutMs: 25 })
  );
  const pid = session.processId!;
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    session.execute(sessionRequest(1), {
      timeoutMs: 1000,
      maxThreads: 1,
      memoryBudgetMb: 128,
      signal: controller.signal
    }),
    (error: any) => error.code === "NATIVE_CANCELLED"
  );
  await waitForProcessExit(pid);
  assert.equal(session.reusable, false);
  await session.close();
});

function windowsMonitorPid(nativePid: number): number {
  const command = `
    Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" |
      Where-Object { $_.ParentProcessId -eq ${process.pid} -and $_.CommandLine -like '*Get-Process -Id ${nativePid} *' } |
      Select-Object -First 1 -ExpandProperty ProcessId
  `;
  const output = execFileSync(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", command],
    { encoding: "utf8", timeout: 5000, windowsHide: true }
  );
  const pid = Number(output.trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `monitor for native pid ${nativePid} not found`);
  return pid;
}

test("an unexpected monitor exit fails the active session and close reaps both processes", {
  skip: process.platform !== "win32"
}, async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const nativePid = session.processId!;
  const pending = session.execute(sessionRequest(1, "hang"), {
    timeoutMs: 2000,
    maxThreads: 1,
    memoryBudgetMb: 128
  });
  const rejected = assert.rejects(pending, (error: any) => {
    assert.equal(error.code, "NATIVE_RESOURCE_MONITOR_UNAVAILABLE");
    assert.ok(Number.isFinite(error.stopLatencyMs) && error.stopLatencyMs >= 0);
    return true;
  });
  try {
    const monitorPid = windowsMonitorPid(nativePid);
    process.kill(monitorPid, "SIGKILL");
    await rejected;
    assert.equal(session.reusable, false);
    await session.close();
    await waitForProcessExit(nativePid);
    assert.throws(() => process.kill(monitorPid, 0));
  } finally {
    await session.close();
    await rejected;
  }
});

test("session close resolves only after its monitor has exited", {
  skip: process.platform !== "win32"
}, async () => {
  const session = await nativeProcess.openNativeJsonLineSession(sessionOptions("session"));
  const nativePid = session.processId!;
  const monitorPid = windowsMonitorPid(nativePid);
  await session.close();
  await waitForProcessExit(nativePid);
  assert.throws(() => process.kill(monitorPid, 0));
});
