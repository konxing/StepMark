import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";

export type NativeResourceUsage = Readonly<{
  peakRssBytes: number | null;
  cpuTimeSeconds: number | null;
  source: "windows-powershell" | "linux-procfs" | "unavailable";
}>;

export type NativeResourceMonitor = Readonly<{
  stop: () => NativeResourceUsage;
  wait: () => Promise<void>;
  onUnavailable: (handler: () => void) => void;
  setActive: (active: boolean) => void;
  beginRequest: (memoryBudgetMb: number) => void;
  finishRequest: () => NativeResourceUsage;
}>;

type MemoryBudget = number | (() => number);

function setStreamActive(stream: unknown, active: boolean) {
  const referenceable = stream as { ref: () => void; unref: () => void };
  if (active) referenceable.ref();
  else referenceable.unref();
}

export function startNativeResourceMonitor(
  pid: number,
  memoryBudgetMb: MemoryBudget,
  onExceeded: (peakRssBytes: number) => void
): NativeResourceMonitor {
  if (process.platform === "win32") return windowsMonitor(pid, memoryBudgetMb, onExceeded);
  if (process.platform === "linux") return linuxMonitor(pid, memoryBudgetMb, onExceeded);
  return {
    stop: () => ({ peakRssBytes: null, cpuTimeSeconds: null, source: "unavailable" }),
    wait: async () => {},
    onUnavailable: () => {},
    setActive: () => {},
    beginRequest: () => {},
    finishRequest: () => ({ peakRssBytes: null, cpuTimeSeconds: null, source: "unavailable" })
  };
}

function windowsMonitor(
  pid: number,
  memoryBudgetMb: MemoryBudget,
  onExceeded: (peakRssBytes: number) => void
): NativeResourceMonitor {
  let peakRssBytes: number | null = null;
  let lastRssBytes: number | null = null;
  let cpuTimeSeconds: number | null = null;
  let requestCpuBaseline: number | null = null;
  let exceeded = false;
  let stopped = false;
  let pending = "";
  let unavailableHandler: (() => void) | null = null;
  const script = [
    "while ($true) {",
    `$p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue;`,
    "if ($null -eq $p) { exit 0 };",
    "[Console]::Out.WriteLine([string]$p.WorkingSet64 + ' ' + [string][int64]($p.CPU * 10000000));",
    "Start-Sleep -Milliseconds 50",
    "}"
  ].join(" ");
  const environment: NodeJS.ProcessEnv = { NODE_ENV: process.env.NODE_ENV ?? "production" };
  for (const key of ["PATH", "SystemRoot", "SystemDrive", "windir"]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  const monitor = spawn(
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", script],
    {
      shell: false,
      windowsHide: true,
      env: environment,
      stdio: ["ignore", "pipe", "ignore"] as ["ignore", "pipe", "ignore"]
    }
  );
  const budgetMb = () => typeof memoryBudgetMb === "function" ? memoryBudgetMb() : memoryBudgetMb;
  const checkBudget = (rss: number) => {
    if (!exceeded && rss > budgetMb() * 1024 * 1024) {
      exceeded = true;
      onExceeded(rss);
    }
  };
  const usage = (): NativeResourceUsage => ({
    peakRssBytes,
    cpuTimeSeconds: cpuTimeSeconds === null
      ? null
      : Math.max(0, cpuTimeSeconds - (requestCpuBaseline ?? 0)),
    source: "windows-powershell"
  });
  const consume = (chunk: Buffer) => {
    pending += chunk.toString("utf8");
    const lines = pending.split(/\r?\n/);
    pending = lines.pop() ?? "";
    for (const line of lines) {
      const match = /^(\d+) (\d+)$/.exec(line);
      if (!match) continue;
      const rss = Number(match[1]);
      lastRssBytes = rss;
      peakRssBytes = peakRssBytes === null ? rss : Math.max(peakRssBytes, rss);
      cpuTimeSeconds = Number(match[2]) / 10_000_000;
      checkBudget(rss);
    }
  };
  let reaped = false;
  let resolveReaped!: () => void;
  const reapedPromise = new Promise<void>((resolve) => {
    resolveReaped = resolve;
  });
  const markReaped = () => {
    if (reaped) return;
    reaped = true;
    resolveReaped();
  };
  monitor.stdout.on("data", consume);
  monitor.once("error", () => {
    markReaped();
    if (!stopped) unavailableHandler?.();
  });
  monitor.once("close", () => {
    markReaped();
    if (!stopped) {
      try {
        process.kill(pid, 0);
        unavailableHandler?.();
      } catch {
        // The monitored native process no longer exists.
      }
    }
  });
  return {
    stop: () => {
      if (!stopped) {
        stopped = true;
        monitor.kill();
      }
      return usage();
    },
    wait: () => reapedPromise,
    onUnavailable: (handler) => {
      unavailableHandler = handler;
    },
    setActive: (active) => {
      if (stopped) return;
      if (active) monitor.ref();
      else monitor.unref();
      setStreamActive(monitor.stdout, active);
    },
    beginRequest: (budgetMb) => {
      peakRssBytes = null;
      requestCpuBaseline = cpuTimeSeconds;
      exceeded = false;
      if (lastRssBytes !== null && lastRssBytes > budgetMb * 1024 * 1024 && !exceeded) {
        exceeded = true;
        onExceeded(lastRssBytes);
      }
    },
    finishRequest: usage
  };
}

function linuxMonitor(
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
    wait: async () => {},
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
