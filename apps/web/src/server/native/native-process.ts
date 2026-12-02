import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, dirname } from "node:path";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type {
  NativeExecutionControl,
  NativeExecutionTrace,
  NativeResourceUsage
} from "./native-compute-port";
import {
  startNativeResourceMonitor,
  type NativeResourceMonitor
} from "./native-resource-monitor";

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;
const SHA256 = /^[0-9a-f]{64}$/;

export type NativeJsonEnvelope = {
  ok: boolean;
  requestId: number | string;
  protocolVersion: number;
  engineVersion?: string;
  op?: string;
  result?: unknown;
  error?: { code?: unknown; message?: unknown };
  errorCode?: string;
};

export type NativeJsonLineInput = Readonly<{
  binaryPath: string;
  args?: readonly string[];
  expectedSha256: string;
  expectedEngineVersion: string;
  protocolVersion: number;
  schemaVersion?: number | null;
  requestText: string;
  control: NativeExecutionControl;
}>;

export type NativeJsonLineExecution = Readonly<{
  response: NativeJsonEnvelope;
  trace: NativeExecutionTrace;
}>;

export type NativeJsonLineSessionOptions = Omit<
  NativeJsonLineInput,
  "requestText" | "control"
> & Readonly<{
  idleTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}>;

export type NativeJsonLineSession = Readonly<{
  processId: number | null;
  reusable: boolean;
  execute: (
    requestText: string,
    control: NativeExecutionControl,
    validateResponse?: (response: NativeJsonEnvelope) => void
  ) => Promise<NativeJsonLineExecution>;
  close: () => Promise<void>;
}>;

function nativeError(code: string): Error & { code: string; stopLatencyMs?: number } {
  const error = new Error(code) as Error & { code: string; stopLatencyMs?: number };
  error.code = code;
  return error;
}

function validControl(control: NativeExecutionControl) {
  return Number.isSafeInteger(control.timeoutMs) && control.timeoutMs >= 1 && control.timeoutMs <= 600_000 &&
    Number.isSafeInteger(control.maxThreads) && control.maxThreads >= 1 && control.maxThreads <= 8 &&
    Number.isSafeInteger(control.memoryBudgetMb) && control.memoryBudgetMb >= 16 &&
    control.memoryBudgetMb <= 65_536;
}

async function verifyBinary(binaryPath: string, expectedSha256: string) {
  if (!isAbsolute(binaryPath) || !SHA256.test(expectedSha256)) {
    throw nativeError("NATIVE_BINARY_UNAVAILABLE");
  }
  let metadata;
  try {
    metadata = await stat(binaryPath);
  } catch {
    throw nativeError("NATIVE_BINARY_UNAVAILABLE");
  }
  if (!metadata.isFile() || metadata.size <= 0 || metadata.size > 256 * 1024 * 1024) {
    throw nativeError("NATIVE_BINARY_UNAVAILABLE");
  }
  const bytes = await readFile(binaryPath);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (digest !== expectedSha256) throw nativeError("NATIVE_BINARY_HASH_MISMATCH");
  return digest;
}

function parseRequest(input: NativeJsonLineInput) {
  if (
    input.requestText.length === 0 ||
    Buffer.byteLength(input.requestText, "utf8") > MAX_FRAME_BYTES ||
    /[\r\n]/.test(input.requestText) ||
    !Number.isSafeInteger(input.protocolVersion) || input.protocolVersion < 1 ||
    !input.expectedEngineVersion || input.expectedEngineVersion.length > 80 ||
    !validControl(input.control) ||
    !(input.args ?? []).every((argument) => argument.length <= 512 && !argument.includes("\0"))
  ) {
    throw nativeError("NATIVE_INVALID_REQUEST");
  }
  if ((input.args?.length ?? 0) > 16) throw nativeError("NATIVE_INVALID_REQUEST");
  try {
    const parsed = JSON.parse(input.requestText) as Record<string, unknown>;
    canonicalJsonText(parsed);
    if (
      !parsed || Array.isArray(parsed) ||
      !(
        (Number.isSafeInteger(parsed.requestId) && (parsed.requestId as number) >= 1) ||
        (typeof parsed.requestId === "string" && parsed.requestId.length >= 1 && parsed.requestId.length <= 128)
      ) ||
      parsed.protocolVersion !== input.protocolVersion
    ) {
      throw new Error("invalid envelope");
    }
    return parsed.requestId as number | string;
  } catch {
    throw nativeError("NATIVE_INVALID_REQUEST");
  }
}

function decodeResponse(
  bytes: Buffer,
  input: NativeJsonLineInput,
  requestId: number | string
): { response: NativeJsonEnvelope; responseText: string } {
  try {
    if (bytes.length === 0 || bytes.length > MAX_FRAME_BYTES + 1 || bytes[bytes.length - 1] !== 10) {
      throw new Error("invalid frame");
    }
    let content = bytes.subarray(0, bytes.length - 1);
    if (content.length > 0 && content[content.length - 1] === 13) {
      content = content.subarray(0, content.length - 1);
    }
    if (content.length === 0 || content.includes(10) || content.includes(13)) {
      throw new Error("multiple frames");
    }
    const responseText = new TextDecoder("utf-8", { fatal: true }).decode(content);
    const response = JSON.parse(responseText) as NativeJsonEnvelope;
    canonicalJsonText(response);
    if (
      !response || Array.isArray(response) || typeof response.ok !== "boolean" ||
      response.requestId !== requestId || response.protocolVersion !== input.protocolVersion
    ) {
      throw new Error("invalid response envelope");
    }
    const result = response.result;
    const resultEngineVersion =
      result && typeof result === "object" && !Array.isArray(result)
        ? (result as Record<string, unknown>).engineVersion
        : undefined;
    const engineVersion = response.engineVersion ?? resultEngineVersion;
    if (response.ok && engineVersion !== input.expectedEngineVersion) {
      throw nativeError("NATIVE_ENGINE_VERSION_MISMATCH");
    }
    return { response, responseText };
  } catch (error) {
    if ((error as { code?: string })?.code === "NATIVE_ENGINE_VERSION_MISMATCH") throw error;
    throw nativeError("NATIVE_INVALID_RESPONSE");
  }
}

export async function runNativeJsonLine(input: NativeJsonLineInput): Promise<NativeJsonLineExecution> {
  const requestId = parseRequest(input);
  if (process.platform !== "win32" && process.platform !== "linux") {
    throw nativeError("NATIVE_RESOURCE_MONITOR_UNAVAILABLE");
  }
  if (input.control.signal?.aborted) throw nativeError("NATIVE_CANCELLED");
  const engineSha256 = await verifyBinary(input.binaryPath, input.expectedSha256);
  if (input.control.signal?.aborted) throw nativeError("NATIVE_CANCELLED");
  const startedAt = new Date().toISOString();

  return new Promise((resolvePromise, rejectPromise) => {
    const environment: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? "production" };
    for (const key of ["PATH", "SystemRoot", "SystemDrive", "windir"]) {
      const value = process.env[key];
      if (value !== undefined) environment[key] = value;
    }
    const child = spawn(input.binaryPath, [...(input.args ?? [])], {
      shell: false,
      windowsHide: true,
      cwd: dirname(input.binaryPath),
      env: environment,
      stdio: ["pipe", "pipe", "pipe"]
    });
    const stdout: Buffer[] = [];
    let stdoutLength = 0;
    let stderrLength = 0;
    let terminalError: (Error & { code: string; stopLatencyMs?: number }) | null = null;
    let terminationStarted: bigint | null = null;
    let spawnError = false;
    let resourceUsage: NativeResourceUsage = {
      peakRssBytes: null,
      cpuTimeSeconds: null,
      source: "unavailable"
    };
    const terminate = (error: Error & { code: string; stopLatencyMs?: number }) => {
      if (terminalError) return;
      terminalError = error;
      terminationStarted = process.hrtime.bigint();
      child.kill();
    };
    const resourceMonitor = child.pid === undefined ? null : startNativeResourceMonitor(
      child.pid,
      input.control.memoryBudgetMb,
      () => terminate(nativeError("NATIVE_MEMORY_BUDGET_EXCEEDED"))
    );
    resourceMonitor?.onUnavailable(() => {
      terminate(nativeError("NATIVE_RESOURCE_MONITOR_UNAVAILABLE"));
    });
    const timeout = setTimeout(() => {
      terminate(nativeError("NATIVE_TIMEOUT"));
    }, input.control.timeoutMs);
    const onAbort = () => terminate(nativeError("NATIVE_CANCELLED"));
    if (input.control.signal?.aborted) onAbort();
    else input.control.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutLength += chunk.length;
      if (stdoutLength > MAX_FRAME_BYTES + 1) {
        terminate(nativeError("NATIVE_INVALID_RESPONSE"));
        return;
      }
      stdout.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrLength += chunk.length;
      if (stderrLength > MAX_STDERR_BYTES) {
        terminate(nativeError("NATIVE_PROCESS_EXIT"));
      }
    });
    child.on("error", () => {
      spawnError = true;
    });
    child.stdin.on("error", () => {});
    child.stdin.end(`${input.requestText}\n`, "utf8");
    child.on("close", async (code) => {
      clearTimeout(timeout);
      resourceUsage = resourceMonitor?.stop() ?? resourceUsage;
      await resourceMonitor?.wait();
      input.control.signal?.removeEventListener("abort", onAbort);
      if (terminalError) {
        if (terminationStarted !== null) {
          terminalError.stopLatencyMs = Number(process.hrtime.bigint() - terminationStarted) / 1e6;
        }
        rejectPromise(terminalError);
        return;
      }
      if (spawnError) {
        rejectPromise(nativeError("NATIVE_BINARY_UNAVAILABLE"));
        return;
      }
      if (code !== 0) {
        rejectPromise(nativeError("NATIVE_PROCESS_EXIT"));
        return;
      }
      try {
        const decoded = decodeResponse(Buffer.concat(stdout), input, requestId);
        const finishedAt = new Date().toISOString();
        resolvePromise({
          response: decoded.response,
          trace: {
            requestText: input.requestText,
            requestHash: sha256Text(input.requestText),
            responseText: decoded.responseText,
            responseHash: sha256Text(decoded.responseText),
            engineVersion: input.expectedEngineVersion,
            engineSha256,
            protocolVersion: input.protocolVersion,
            schemaVersion: input.schemaVersion ?? null,
            startedAt,
            finishedAt,
            resourceUsage
          }
        });
      } catch (error) {
        rejectPromise(error);
      }
    });
  });
}

type NativeProcessError = ReturnType<typeof nativeError>;
type PendingNativeRequest = {
  requestText: string;
  requestId: number | string;
  control: NativeExecutionControl;
  validateResponse: ((response: NativeJsonEnvelope) => void) | undefined;
  state: "queued" | "active" | "settled";
  timeout: NodeJS.Timeout | null;
  onAbort: (() => void) | null;
  startedAt: string | null;
  terminalError: NativeProcessError | null;
  terminationStarted: bigint | null;
  resolve: (executed: NativeJsonLineExecution) => void;
  reject: (error: Error) => void;
};

class PersistentNativeJsonLineSession implements NativeJsonLineSession {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly resourceMonitor: NativeResourceMonitor | null;
  private readonly queue: PendingNativeRequest[] = [];
  private active: PendingNativeRequest | null = null;
  private stdout: Buffer = Buffer.alloc(0);
  private stderrLength = 0;
  private spawnError = false;
  private failed = false;
  private closed = false;
  private closing = false;
  private childClosed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private shutdownTimer: NodeJS.Timeout | null = null;
  private closePromise: Promise<void> | null = null;
  private closeResolve: (() => void) | null = null;
  private pumpScheduled = false;
  private lastMemoryBudgetMb = 65_536;

  constructor(
    private readonly options: NativeJsonLineSessionOptions,
    private readonly engineSha256: string,
    private readonly idleTimeoutMs: number,
    private readonly shutdownTimeoutMs: number
  ) {
    const environment: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? "production" };
    for (const key of ["PATH", "SystemRoot", "SystemDrive", "windir"]) {
      const value = process.env[key];
      if (value !== undefined) environment[key] = value;
    }
    this.child = spawn(options.binaryPath, [...(options.args ?? [])], {
      shell: false,
      windowsHide: true,
      cwd: dirname(options.binaryPath),
      env: environment,
      stdio: ["pipe", "pipe", "pipe"]
    });
    this.resourceMonitor = this.child.pid === undefined ? null : startNativeResourceMonitor(
      this.child.pid,
      () => this.active?.control.memoryBudgetMb ?? this.lastMemoryBudgetMb,
      () => this.terminate(nativeError("NATIVE_MEMORY_BUDGET_EXCEEDED"))
    );
    this.resourceMonitor?.onUnavailable(() => {
      this.terminate(nativeError("NATIVE_RESOURCE_MONITOR_UNAVAILABLE"));
    });
    this.child.stdout.on("data", (chunk: Buffer) => this.consumeStdout(chunk));
    this.child.stderr.on("data", (chunk: Buffer) => {
      this.stderrLength += chunk.length;
      if (this.stderrLength > MAX_STDERR_BYTES) {
        this.terminate(nativeError("NATIVE_PROCESS_EXIT"));
      }
    });
    this.child.stdin.on("error", () => {
      if (!this.closing) this.terminate(nativeError("NATIVE_PROCESS_EXIT"));
    });
    this.child.on("error", () => {
      this.spawnError = true;
      this.terminate(nativeError("NATIVE_BINARY_UNAVAILABLE"));
    });
    this.child.on("close", (code) => this.onChildClose(code));
    this.setActive(false);
    this.scheduleIdle();
  }

  get processId(): number | null {
    return this.child.pid ?? null;
  }

  get reusable(): boolean {
    return !this.failed && !this.closed && !this.closing && !this.spawnError &&
      this.child.exitCode === null && this.child.signalCode === null;
  }

  execute(
    requestText: string,
    control: NativeExecutionControl,
    validateResponse?: (response: NativeJsonEnvelope) => void
  ): Promise<NativeJsonLineExecution> {
    if (!this.reusable) return Promise.reject(nativeError("NATIVE_SESSION_CLOSED"));
    if (control.signal?.aborted) return Promise.reject(nativeError("NATIVE_CANCELLED"));
    let requestId: number | string;
    try {
      requestId = parseRequest({ ...this.options, requestText, control });
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const pending: PendingNativeRequest = {
        requestText,
        requestId,
        control,
        validateResponse,
        state: "queued",
        timeout: null,
        onAbort: null,
        startedAt: null,
        terminalError: null,
        terminationStarted: null,
        resolve,
        reject
      };
      pending.timeout = setTimeout(() => this.onRequestTimeout(pending), control.timeoutMs);
      pending.onAbort = () => {
        if (pending.state === "queued") {
          this.removeQueued(pending);
          this.rejectPending(pending, nativeError("NATIVE_CANCELLED"));
        } else if (this.active === pending) {
          this.terminate(nativeError("NATIVE_CANCELLED"));
        }
      };
      if (control.signal?.aborted) {
        pending.onAbort();
        return;
      }
      control.signal?.addEventListener("abort", pending.onAbort, { once: true });
      this.queue.push(pending);
      this.pump();
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.clearIdle();
    for (const pending of [...this.queue]) this.rejectPending(pending, nativeError("NATIVE_CANCELLED"));
    this.queue.length = 0;
    this.closePromise = new Promise((resolve) => {
      this.closeResolve = resolve;
      if (this.childClosed) {
        this.closed = true;
        if (this.resourceMonitor) {
          void this.resourceMonitor.wait().then(resolve, resolve);
        } else {
          resolve();
        }
        return;
      }
      this.setActive(true);
      if (this.active) {
        if (!this.active.terminalError) {
          this.active.terminalError = nativeError("NATIVE_CANCELLED");
          this.active.terminationStarted = process.hrtime.bigint();
        }
        this.failed = true;
        this.child.kill();
      } else {
        this.child.stdin.end();
      }
      this.shutdownTimer = setTimeout(() => {
        if (!this.childClosed) this.child.kill();
      }, this.shutdownTimeoutMs);
    });
    return this.closePromise;
  }

  private onRequestTimeout(pending: PendingNativeRequest) {
    if (pending.state === "queued") {
      this.removeQueued(pending);
      this.rejectPending(pending, nativeError("NATIVE_TIMEOUT"));
    } else if (this.active === pending) {
      this.terminate(nativeError("NATIVE_TIMEOUT"));
    }
  }

  private removeQueued(pending: PendingNativeRequest) {
    const index = this.queue.indexOf(pending);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private clearPending(pending: PendingNativeRequest) {
    if (pending.timeout) clearTimeout(pending.timeout);
    pending.timeout = null;
    if (pending.onAbort) pending.control.signal?.removeEventListener("abort", pending.onAbort);
    pending.onAbort = null;
  }

  private rejectPending(pending: PendingNativeRequest, error: NativeProcessError) {
    if (pending.state === "settled") return;
    this.clearPending(pending);
    pending.state = "settled";
    pending.reject(error);
  }

  private rejectQueued(code: string) {
    for (const pending of this.queue) this.rejectPending(pending, nativeError(code));
    this.queue.length = 0;
  }

  private pump() {
    if (this.active || this.failed || this.closed || this.closing) return;
    while (this.queue.length > 0) {
      const pending = this.queue.shift()!;
      if (pending.state !== "queued") continue;
      this.clearIdle();
      this.active = pending;
      pending.state = "active";
      pending.startedAt = new Date().toISOString();
      this.lastMemoryBudgetMb = pending.control.memoryBudgetMb;
      this.setActive(true);
      this.resourceMonitor?.beginRequest(pending.control.memoryBudgetMb);
      if (this.failed) return;
      try {
        this.child.stdin.write(`${pending.requestText}\n`, "utf8");
      } catch {
        this.terminate(nativeError("NATIVE_PROCESS_EXIT"));
      }
      return;
    }
    this.setActive(false);
    this.scheduleIdle();
  }

  private schedulePump() {
    if (this.pumpScheduled) return;
    this.pumpScheduled = true;
    queueMicrotask(() => {
      this.pumpScheduled = false;
      this.pump();
    });
  }

  private consumeStdout(chunk: Buffer) {
    if (this.closed || this.failed) return;
    this.stdout = this.stdout.length === 0 ? chunk : Buffer.concat([this.stdout, chunk]);
    for (;;) {
      const newline = this.stdout.indexOf(10);
      if (newline < 0) {
        if (this.stdout.length > MAX_FRAME_BYTES + 1) {
          this.terminate(nativeError("NATIVE_INVALID_RESPONSE"));
        }
        break;
      }
      const frame = this.stdout.subarray(0, newline + 1);
      this.stdout = this.stdout.subarray(newline + 1);
      if (frame.length > MAX_FRAME_BYTES + 1) {
        this.terminate(nativeError("NATIVE_INVALID_RESPONSE"));
        return;
      }
      this.handleFrame(frame);
      if (this.failed) return;
    }
    if (!this.active) this.schedulePump();
  }

  private handleFrame(frame: Buffer) {
    const pending = this.active;
    if (!pending) {
      this.terminate(nativeError("NATIVE_INVALID_RESPONSE"));
      return;
    }
    let decoded: { response: NativeJsonEnvelope; responseText: string };
    try {
      decoded = decodeResponse(
        frame,
        { ...this.options, requestText: pending.requestText, control: pending.control },
        pending.requestId
      );
    } catch (error) {
      this.terminate(error as NativeProcessError);
      return;
    }
    try {
      pending.validateResponse?.(decoded.response);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      this.terminate(nativeError(typeof code === "string" ? code : "NATIVE_INVALID_RESPONSE"));
      return;
    }
    const resourceUsage = this.resourceMonitor?.finishRequest() ?? {
      peakRssBytes: null,
      cpuTimeSeconds: null,
      source: "unavailable" as const
    };
    this.clearPending(pending);
    pending.state = "settled";
    this.active = null;
    this.setActive(false);
    const finishedAt = new Date().toISOString();
    pending.resolve({
      response: decoded.response,
      trace: {
        requestText: pending.requestText,
        requestHash: sha256Text(pending.requestText),
        responseText: decoded.responseText,
        responseHash: sha256Text(decoded.responseText),
        engineVersion: this.options.expectedEngineVersion,
        engineSha256: this.engineSha256,
        protocolVersion: this.options.protocolVersion,
        schemaVersion: this.options.schemaVersion ?? null,
        startedAt: pending.startedAt!,
        finishedAt,
        resourceUsage
      }
    });
  }

  private terminate(error: NativeProcessError) {
    if (this.failed || this.closed) return;
    this.failed = true;
    this.clearIdle();
    if (this.active && !this.active.terminalError) {
      this.active.terminalError = error;
      this.active.terminationStarted = process.hrtime.bigint();
    }
    this.rejectQueued("NATIVE_PROCESS_EXIT");
    this.setActive(true);
    this.child.kill();
  }

  private onChildClose(code: number | null) {
    if (this.childClosed) return;
    this.childClosed = true;
    this.closed = true;
    this.clearIdle();
    if (this.shutdownTimer) clearTimeout(this.shutdownTimer);
    this.shutdownTimer = null;
    this.resourceMonitor?.stop();
    const pending = this.active;
    this.active = null;
    if (pending) {
      const error = pending.terminalError ?? nativeError(
        this.spawnError ? "NATIVE_BINARY_UNAVAILABLE" : "NATIVE_PROCESS_EXIT"
      );
      if (pending.terminationStarted !== null) {
        error.stopLatencyMs = Number(process.hrtime.bigint() - pending.terminationStarted) / 1e6;
      }
      this.rejectPending(pending, error);
    }
    this.rejectQueued(this.closing ? "NATIVE_CANCELLED" : "NATIVE_PROCESS_EXIT");
    this.setActive(false);
    const closeResolve = this.closeResolve;
    this.closeResolve = null;
    if (closeResolve) {
      if (this.resourceMonitor) {
        void this.resourceMonitor.wait().then(closeResolve, closeResolve);
      } else {
        closeResolve();
      }
    }
    void code;
  }

  private scheduleIdle() {
    this.clearIdle();
    if (!this.reusable || this.active || this.queue.length > 0) return;
    this.idleTimer = setTimeout(() => {
      if (!this.active && this.queue.length === 0 && this.reusable) void this.close();
    }, this.idleTimeoutMs);
    this.idleTimer.unref();
  }

  private clearIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  private setStreamActive(stream: unknown, active: boolean) {
    const referenceable = stream as { ref: () => void; unref: () => void };
    if (active) referenceable.ref();
    else referenceable.unref();
  }

  private setActive(active: boolean) {
    if (active) this.child.ref();
    else this.child.unref();
    this.setStreamActive(this.child.stdin, active);
    this.setStreamActive(this.child.stdout, active);
    this.setStreamActive(this.child.stderr, active);
    this.resourceMonitor?.setActive(active);
  }
}

export async function openNativeJsonLineSession(
  options: NativeJsonLineSessionOptions
): Promise<NativeJsonLineSession> {
  if (process.platform !== "win32" && process.platform !== "linux") {
    throw nativeError("NATIVE_RESOURCE_MONITOR_UNAVAILABLE");
  }
  const idleTimeoutMs = options.idleTimeoutMs ?? 30_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 1000;
  if (
    !Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs < 1 || idleTimeoutMs > 600_000 ||
    !Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1 || shutdownTimeoutMs > 30_000
  ) {
    throw nativeError("NATIVE_INVALID_REQUEST");
  }
  const engineSha256 = await verifyBinary(options.binaryPath, options.expectedSha256);
  return new PersistentNativeJsonLineSession(
    options,
    engineSha256,
    idleTimeoutMs,
    shutdownTimeoutMs
  );
}
