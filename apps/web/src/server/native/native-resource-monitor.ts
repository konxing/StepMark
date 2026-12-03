import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolveRuntimePaths, resolveWindowsResourceHost } from "@stepmark/core/node/runtime-paths";
import type { NativeResourceUsage } from "./native-compute-port";

export type NativeResourceMonitor = Readonly<{
  stop: () => NativeResourceUsage;
  ready: () => Promise<void>;
  onUnavailable: (handler: () => void) => void;
  setActive: (active: boolean) => void;
  beginRequest: (memoryBudgetMb: number) => void;
  finishRequest: () => NativeResourceUsage;
}>;

type MemoryBudget = number | (() => number);
const UNAVAILABLE = "NATIVE_RESOURCE_MONITOR_UNAVAILABLE";
const COMMIT_BYTES_PER_MIB = 1024 * 1024;
const WINDOWS_ERRORS: Readonly<Record<number, string>> = {
  10: "NATIVE_MEMORY_BUDGET_EXCEEDED",
  11: "NATIVE_PROCESS_LIMIT_EXCEEDED",
  12: "NATIVE_PROCESS_EXIT",
  13: UNAVAILABLE,
  14: "NATIVE_PROCESS_EXIT"
};

export function launchWindowsNativeProcess(
  binaryPath: string,
  args: readonly string[],
  budgetMb: number,
  oneShot: boolean,
  environment: NodeJS.ProcessEnv
) {
  let binary;
  try {
    binary = resolveWindowsResourceHost(resolveRuntimePaths());
    const metadata = statSync(binary.binaryPath);
    if (!metadata.isFile() || metadata.size <= 0 || metadata.size > 16 * COMMIT_BYTES_PER_MIB ||
      createHash("sha256").update(readFileSync(binary.binaryPath)).digest("hex") !== binary.expectedSha256) {
      throw new Error();
    }
  } catch {
    throw Object.assign(new Error(UNAVAILABLE), { code: UNAVAILABLE });
  }
  const child = spawn(binary.binaryPath, [
    "--native", String(process.pid), String(budgetMb * COMMIT_BYTES_PER_MIB),
    oneShot ? "once" : "session", binaryPath, ...args
  ], {
    shell: false,
    windowsHide: true,
    env: environment,
    stdio: ["pipe", "pipe", "pipe"]
  });
  let processId: number | null = null;
  let peakJobCommitBytes: number | null = null;
  let cpuTimeSeconds: number | null = null;
  let requestCpuBaseline: number | null = null;
  let resourceFault: { code: number; observedAt: bigint } | undefined;
  let pending = "";
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const unavailable = () => rejectReady(new Error(UNAVAILABLE));
  child.once("error", unavailable);
  child.once("close", unavailable);
  child.stderr.on("data", (chunk: Buffer) => {
    pending += chunk.toString("ascii");
    const lines = pending.split(/\r?\n/u);
    pending = lines.pop() ?? "";
    if (pending.length > 128) {
      unavailable();
      child.kill();
      return;
    }
    for (const line of lines) {
      const launched = /^ready ([1-9]\d{0,9})$/u.exec(line);
      if (launched) {
        processId = Number(launched[1]);
        resolveReady();
        continue;
      }
      const fault = /^fault (10|11)$/u.exec(line);
      if (fault) {
        resourceFault = { code: Number(fault[1]), observedAt: process.hrtime.bigint() };
        continue;
      }
      const sample = /^(\d{1,13}) (\d{1,18})$/u.exec(line);
      if (!sample) continue;
      peakJobCommitBytes = Number(sample[1]);
      cpuTimeSeconds = Number(sample[2]) / 10_000_000;
    }
  });
  const usage = (): NativeResourceUsage => ({
    peakRssBytes: null,
    peakJobCommitBytes,
    cpuTimeSeconds: cpuTimeSeconds === null ? null : Math.max(0, cpuTimeSeconds - (requestCpuBaseline ?? 0)),
    source: "windows-job-object"
  });
  const monitor: NativeResourceMonitor = {
    ready: () => ready,
    stop: usage,
    finishRequest: usage,
    beginRequest: () => { requestCpuBaseline = cpuTimeSeconds; },
    onUnavailable: () => {},
    setActive: () => {}
  };
  return {
    child,
    monitor,
    get processId() { return processId; },
    exitError: (code: number | null) => (code === null ? undefined : WINDOWS_ERRORS[code]) ??
      (processId === null || code === null ? UNAVAILABLE : "NATIVE_PROCESS_EXIT"),
    stopLatencyMs: (code: number | null) =>
      resourceFault && resourceFault.code === code
        ? Number(process.hrtime.bigint() - resourceFault.observedAt) / 1e6
        : undefined,
    sendRequest(request: string, memoryBudgetMb: number) {
      // The host installs the exact cap before forwarding any bytes to the engine.
      const header = Buffer.alloc(8);
      header.writeUInt32LE(memoryBudgetMb);
      header.writeUInt32LE(Buffer.byteLength(request), 4);
      child.stdin.cork();
      try {
        child.stdin.write(header);
        child.stdin.write(request, "utf8");
      } finally {
        child.stdin.uncork();
      }
    }
  };
}

export function startLinuxResourceMonitor(
  pid: number,
  memoryBudgetMb: MemoryBudget,
  onExceeded: (peakRssBytes: number) => void
): NativeResourceMonitor {
  let peakRssBytes: number | null = null;
  let reading = false;
  let exceeded = false;
  let stopped = false;
  let unavailableHandler: (() => void) | null = null;
  const budgetMb = () => typeof memoryBudgetMb === "function" ? memoryBudgetMb() : memoryBudgetMb;
  const sample = async () => {
    if (reading) return;
    reading = true;
    try {
      const status = await readFile(`/proc/${pid}/status`, "utf8");
      const match = /^VmRSS:\s+(\d+) kB$/m.exec(status);
      if (match) {
        const rss = Number(match[1]) * 1024;
        peakRssBytes = peakRssBytes === null ? rss : Math.max(peakRssBytes, rss);
        if (!exceeded && rss > budgetMb() * 1024 * 1024) {
          exceeded = true;
          onExceeded(rss);
        }
      }
    } catch {
      clearInterval(timer);
      if (!stopped) {
        try {
          process.kill(pid, 0);
          unavailableHandler?.();
        } catch {
          // procfs disappearing with the process is normal shutdown.
        }
      }
    } finally {
      reading = false;
    }
  };
  const timer = setInterval(() => void sample(), 25);
  void sample();
  const usage = (): NativeResourceUsage => ({
    peakRssBytes,
    cpuTimeSeconds: null,
    source: "linux-procfs"
  });
  return {
    stop: () => {
      stopped = true;
      clearInterval(timer);
      return usage();
    },
    ready: async () => {},
    onUnavailable: (handler) => {
      unavailableHandler = handler;
    },
    setActive: (active) => {
      if (active) timer.ref();
      else timer.unref();
    },
    beginRequest: () => {
      peakRssBytes = null;
      exceeded = false;
    },
    finishRequest: usage
  };
}
