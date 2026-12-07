import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { getDb } from "../src/server/db";
import { canonicalJsonText } from "../src/server/evidence-trace";
import { enqueueHabitFitCheck, processModelFitJobs } from "../src/server/model-fit-queue";
import { CHabitFitAdapter } from "../src/server/native/c-habit-fit-adapter";
import type { HabitFitRuntime } from "../src/server/habit-model-fit-service";
import type { NativeExecutionTrace } from "../src/server/native/native-compute-port";
import {
  createBenchmarkWorkload,
  createPerformanceReport,
  measureJsonIpc,
  measurePureC,
  measureSerializationCosts,
  nodeResources,
  summarizeLatenciesMs,
  summarizeNativeResourceUsage
} from "../../../packages/core/scripts/benchmark-habit-fit-ipc.mjs";

const ENGINE_VERSION = "stepmark-habit-fit-c17-v1";
const DAY_KEY = "2026-12-01";
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const coreRoot = resolve(repositoryRoot, "packages/core");

type BenchmarkOptions = {
  repeats: number;
  warmup: number;
  serializationRepeats: number;
};
type Db = ReturnType<typeof getDb>;
type Workload = ReturnType<typeof createBenchmarkWorkload>;
type Fixture = { userId: string; habitId: string };
type ProcessResourceRow = {
  pid: number;
  totalCpuSeconds: number;
  peakRssBytes: number;
  rssBytes: number;
};

export function assertIsolatedBenchmarkDatabase(env: {
  DATABASE_URL?: string;
  STEPMARK_ISOLATED_SCRATCH_ROOT?: string;
}): true {
  if (!env.STEPMARK_ISOLATED_SCRATCH_ROOT) {
    throw new Error("run through the isolated PostgreSQL wrapper with --migrate --seed");
  }
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required from the isolated wrapper");
  let url: URL;
  try {
    url = new URL(env.DATABASE_URL);
  } catch {
    throw new Error("DATABASE_URL is invalid");
  }
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1") {
    throw new Error("worker benchmark requires a loopback isolated PostgreSQL DATABASE_URL");
  }
  return true;
}

export function canonicalWorkerBusinessResult(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("worker business result must be an object");
  }
  const businessResult = { ...(value as Record<string, unknown>) };
  delete businessResult.nativeTraceCount;
  return canonicalJsonText(businessResult);
}

export function createPreSessionEvidenceReference(previousReport: {
  generatedAt?: string;
  nativeEndToEndGate?: {
    status?: string;
    reason?: string;
    native?: { p95Ms?: number; sequentialJobsPerSecond?: number };
    ts?: { p95Ms?: number; sequentialJobsPerSecond?: number };
  };
}) {
  const gate = previousReport.nativeEndToEndGate;
  return {
    evidencePath: "docs/validation/evidence/habit-fit-ipc-performance.pre-session.json",
    generatedAt: previousReport.generatedAt ?? null,
    gateStatus: gate?.status ?? "UNABLE_TO_VERIFY",
    reason: gate?.reason ?? null,
    nativeWorkerDb: {
      p95Ms: gate?.native?.p95Ms ?? null,
      sequentialJobsPerSecond: gate?.native?.sequentialJobsPerSecond ?? null
    },
    tsWorkerDb: {
      p95Ms: gate?.ts?.p95Ms ?? null,
      sequentialJobsPerSecond: gate?.ts?.sequentialJobsPerSecond ?? null
    }
  };
}

function monotonicMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

class BenchmarkCHabitFitAdapter extends CHabitFitAdapter {
  private capturedTraces: NativeExecutionTrace[] = [];

  async prepare(...args: Parameters<CHabitFitAdapter["prepare"]>) {
    const prepared = await super.prepare(...args);
    return {
      ...prepared,
      evaluate: async (proposal: Parameters<typeof prepared.evaluate>[0]) => {
        const evaluated = await prepared.evaluate(proposal);
        this.capturedTraces.push(...prepared.nativeTraces());
        return evaluated;
      }
    };
  }

  drainNativeTraces(): NativeExecutionTrace[] {
    const traces = this.capturedTraces;
    this.capturedTraces = [];
    return traces;
  }
}

type ObservedNativeRuntime = {
  runtime: HabitFitRuntime;
  adapter: BenchmarkCHabitFitAdapter;
};

function nativeRuntime(): ObservedNativeRuntime {
  const binaryPath = resolve(
    coreRoot,
    "native/bin",
    process.platform === "win32" ? `${ENGINE_VERSION}.exe` : ENGINE_VERSION
  );
  const manifest = JSON.parse(readFileSync(`${binaryPath}.manifest.json`, "utf8")) as {
    binarySha256: string;
  };
  const adapter = new BenchmarkCHabitFitAdapter({
    binaryPath,
    expectedSha256: manifest.binarySha256
  });
  return {
    runtime: {
      native: adapter,
      control: { timeoutMs: 30_000, maxThreads: 1, memoryBudgetMb: 128 }
    },
    adapter
  };
}

async function createFixture(db: Db, workload: Workload): Promise<Fixture> {
  const user = await db.user.create({ data: {}, select: { id: true } });
  const habit = await db.habit.create({
    data: {
      userId: user.id,
      title: "V3.2 Task 6 synthetic benchmark",
      action: "measure the real C17 worker and isolated database"
    },
    select: { id: true }
  });
  await db.habitReflection.createMany({
    data: workload.ratings.map((row) => ({
      habitId: habit.id,
      initiationLevel: row.level,
      observedAt: new Date(row.atMs),
      createdAt: new Date(row.atMs),
      timePrecision: "day",
      aiConsent: false
    }))
  });
  return { userId: user.id, habitId: habit.id };
}

async function runWorkerJob(
  db: Db,
  fixture: Fixture,
  workload: Workload,
  observed: ObservedNativeRuntime
) {
  const started = monotonicMs();
  const receipt = await enqueueHabitFitCheck(db, {
    ...fixture,
    source: "new_evidence",
    scope: "v3-2-task6-synthetic-benchmark",
    dayKey: DAY_KEY
  });
  assert.ok(receipt, "synthetic job was not enqueued");
  const summary = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000,
    habitFitRuntime: observed.runtime
  });
  const wallMs = monotonicMs() - started;
  const nativeTraces = observed.adapter.drainNativeTraces();
  assert.equal(nativeTraces.length, 2, "benchmark observer did not capture both real native calls");
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "DONE");
  assert.equal(job.lastError, null);
  assert.equal((job.result as { nativeTraceCount?: number }).nativeTraceCount, 2);
  assert.ok(job.requestText && job.responseText, "terminal native trace was not persisted");
  let nativeInternalMs = 0;
  for (const trace of nativeTraces) {
    const request = JSON.parse(trace.requestText) as { operation?: string; request?: unknown };
    assert.equal(request.operation, "personal-fit");
    assert.deepEqual(request.request, workload.request);
    const nativeResponse = JSON.parse(trace.responseText) as {
      ok?: boolean;
      engineVersion?: string;
      elapsedMs?: number;
    };
    assert.equal(nativeResponse.ok, true);
    assert.equal(nativeResponse.engineVersion, ENGINE_VERSION);
    assert.ok(
      typeof nativeResponse.elapsedMs === "number" &&
        Number.isFinite(nativeResponse.elapsedMs) &&
        nativeResponse.elapsedMs >= 0,
      "captured C17 elapsedMs is missing"
    );
    nativeInternalMs += nativeResponse.elapsedMs;
  }
  const terminalTrace = nativeTraces.at(-1)!;
  assert.equal(terminalTrace.requestText, job.requestText);
  assert.equal(terminalTrace.responseText, job.responseText);
  const response = JSON.parse(job.responseText) as { elapsedMs: number; result?: unknown };
  return {
    wallMs,
    nativeInternalMs,
    terminalNativeMs: response.elapsedMs,
    terminalResultText: canonicalJsonText(response.result),
    businessResultText: canonicalWorkerBusinessResult(job.result),
    jobStatus: job.status,
    nativeTraces
  };
}

async function runTsWorkerJob(db: Db, fixture: Fixture) {
  const started = monotonicMs();
  const receipt = await enqueueHabitFitCheck(db, {
    ...fixture,
    source: "new_evidence",
    scope: "v3-2-task6-synthetic-benchmark",
    dayKey: DAY_KEY
  });
  assert.ok(receipt, "synthetic TS job was not enqueued");
  const summary = await processModelFitJobs(db, {
    batchSize: 1,
    jobConcurrency: 1,
    computeThreads: 1,
    fitTimeoutMs: 30_000
  });
  const wallMs = monotonicMs() - started;
  assert.deepEqual(summary, { recovered: 0, claimed: 1, completed: 1, failed: 0, skipped: 0 });
  const job = await db.modelFitJob.findUniqueOrThrow({ where: { id: receipt.jobId } });
  assert.equal(job.status, "DONE");
  assert.equal(job.lastError, null);
  assert.equal((job.result as { nativeTraceCount?: number }).nativeTraceCount, undefined);
  assert.equal(job.requestText, null, "default TS worker unexpectedly persisted a native request");
  assert.equal(
    job.responseText,
    null,
    "default TS worker unexpectedly persisted a native response"
  );
  return {
    wallMs,
    businessResultText: canonicalWorkerBusinessResult(job.result),
    jobStatus: job.status
  };
}

function postgresProcessTree(scratchRoot: string): ProcessResourceRow[] | null {
  if (process.platform !== "win32") return null;
  let rootPid = 0;
  try {
    const pidText = readFileSync(join(scratchRoot, "data", "postmaster.pid"), "utf8").split(
      /\r?\n/
    )[0];
    rootPid = Number(pidText);
    if (!Number.isInteger(rootPid) || rootPid < 1) return null;
    const command = `
      $all = @(Get-CimInstance Win32_Process -Filter "Name = 'postgres.exe'" | Select-Object ProcessId, ParentProcessId);
      $ids = [System.Collections.Generic.HashSet[int]]::new();
      $queue = [System.Collections.Generic.Queue[int]]::new();
      $queue.Enqueue(${rootPid});
      while ($queue.Count -gt 0) {
        $id = $queue.Dequeue();
        if ($ids.Add($id)) {
          foreach ($row in @($all | Where-Object { $_.ParentProcessId -eq $id })) {
            $queue.Enqueue([int]$row.ProcessId);
          }
        }
      }
      $rows = @($ids | ForEach-Object {
        $p = Get-Process -Id $_ -ErrorAction SilentlyContinue;
        if ($null -ne $p) {
          [pscustomobject]@{
            pid = [int]$p.Id;
            totalCpuSeconds = [double]$p.TotalProcessorTime.TotalSeconds;
            peakRssBytes = [int64]$p.PeakWorkingSet64;
            rssBytes = [int64]$p.WorkingSet64
          }
        }
      });
      ConvertTo-Json -InputObject $rows -Compress;
    `;
    const output = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", command],
      {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true
      }
    );
    const parsed = JSON.parse(output) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parsed.filter((row): row is ProcessResourceRow => {
      if (!row || typeof row !== "object") return false;
      const candidate = row as Record<string, unknown>;
      return ["pid", "totalCpuSeconds", "peakRssBytes", "rssBytes"].every(
        (key) => typeof candidate[key] === "number" && Number.isFinite(candidate[key])
      );
    });
  } catch {
    return null;
  }
}

function postgresResourceDelta(
  before: ProcessResourceRow[] | null,
  after: ProcessResourceRow[] | null,
  wallMs: number
) {
  if (!before || !after) {
    return {
      available: false,
      totalCpuSeconds: null,
      cpuUtilizationRatio: null,
      sumOfLiveProcessPeakRssMb: null,
      currentRssMb: null,
      note: "PostgreSQL process-tree metrics were unavailable; no database resource value is inferred"
    };
  }
  const previous = new Map(before.map((row) => [row.pid, row]));
  const common = after.filter((row) => previous.has(row.pid));
  if (common.length === 0) {
    return {
      available: false,
      totalCpuSeconds: null,
      cpuUtilizationRatio: null,
      sumOfLiveProcessPeakRssMb: null,
      currentRssMb: null,
      note: "no PostgreSQL process survived both snapshots"
    };
  }
  const totalCpuSeconds = common.reduce(
    (sum, row) => sum + row.totalCpuSeconds - previous.get(row.pid)!.totalCpuSeconds,
    0
  );
  const sumOfLiveProcessPeakRssBytes = common.reduce((sum, row) => sum + row.peakRssBytes, 0);
  const currentRssBytes = common.reduce((sum, row) => sum + row.rssBytes, 0);
  return {
    available: true,
    scope: "postmaster and descendants alive at both measurement snapshots",
    processIds: common.map((row) => row.pid),
    totalCpuSeconds,
    cpuUtilizationRatio: wallMs > 0 ? (totalCpuSeconds * 1000) / wallMs : null,
    sumOfLiveProcessPeakRssMb: sumOfLiveProcessPeakRssBytes / 1048576,
    currentRssMb: currentRssBytes / 1048576,
    perProcess: common.map((row) => ({
      pid: row.pid,
      peakRssMb: row.peakRssBytes / 1048576,
      currentRssMb: row.rssBytes / 1048576
    })),
    note: "CPU deltas and live-process PeakWorkingSet64 are observed values; exited backends and a simultaneous multi-process RSS peak are unavailable"
  };
}

async function measureWorkerDb(db: Db, options: BenchmarkOptions) {
  const workload = createBenchmarkWorkload();
  const observed = nativeRuntime();
  const existing = await db.modelFitJob.count({
    where: { status: { in: ["PENDING", "CLAIMED"] } }
  });
  if (existing !== 0) throw new Error(`isolated seed contains ${existing} unexpected pending jobs`);
  const setupStarted = monotonicMs();
  const fixtures: Fixture[] = [];
  for (let index = 0; index < options.warmup + options.repeats; index++) {
    fixtures.push(await createFixture(db, workload));
  }
  const fixtureSetupWallMs = monotonicMs() - setupStarted;
  const wallSamples: number[] = [];
  const nativeInternalSamples: number[] = [];
  const terminalNativeSamples: number[] = [];
  const traces: NativeExecutionTrace[] = [];
  const nativeProcessIds = new Set<number>();
  const jobStatusCounts: Record<string, number> = {};
  let expectedTerminalResult: string | null = null;
  let expectedBusinessResult: string | null = null;
  let nodeBefore: ReturnType<typeof process.resourceUsage>;
  let postgresBefore: ProcessResourceRow[] | null;
  let overallStarted = 0;
  let overallWallMs: number;
  let nodeAfter: ReturnType<typeof process.resourceUsage>;
  let postgresAfter: ProcessResourceRow[] | null;
  try {
    for (let iteration = 0; iteration < fixtures.length; iteration++) {
      if (iteration === options.warmup) {
        nodeBefore = process.resourceUsage();
        postgresBefore = postgresProcessTree(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!);
        overallStarted = monotonicMs();
      }
      const measured = await runWorkerJob(db, fixtures[iteration]!, workload, observed);
      const processId = observed.adapter.nativeProcessDiagnostics().processId;
      if (processId !== null) nativeProcessIds.add(processId);
      if (measured.terminalResultText !== expectedTerminalResult && expectedTerminalResult !== null) {
        throw new Error("non-deterministic Worker+DB terminal native result");
      }
      if (measured.businessResultText !== expectedBusinessResult && expectedBusinessResult !== null) {
        throw new Error("non-deterministic Worker+DB business result");
      }
      expectedTerminalResult ??= measured.terminalResultText;
      expectedBusinessResult ??= measured.businessResultText;
      jobStatusCounts[measured.jobStatus] = (jobStatusCounts[measured.jobStatus] ?? 0) + 1;
      if (iteration >= options.warmup) {
        wallSamples.push(measured.wallMs);
        nativeInternalSamples.push(measured.nativeInternalMs);
        terminalNativeSamples.push(measured.terminalNativeMs);
        traces.push(...measured.nativeTraces);
      }
    }
    overallWallMs = monotonicMs() - overallStarted;
    nodeAfter = process.resourceUsage();
    postgresAfter = postgresProcessTree(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!);
  } finally {
    await observed.adapter.close();
  }
  const processDiagnostics = observed.adapter.nativeProcessDiagnostics();
  const serialization = measureSerializationCosts(traces, options.serializationRepeats);
  return {
    measurement:
      "real enqueueHabitFitCheck + processModelFitJobs wall time on loopback PostgreSQL with one bounded serial reusable C17 session per worker adapter; status/trace readback is outside per-job latency",
    wallLatencyMs: summarizeLatenciesMs(wallSamples),
    terminalNativeCallLatencyMs: summarizeLatenciesMs(terminalNativeSamples),
    fullNativeInternalLatencyMs: summarizeLatenciesMs(nativeInternalSamples),
    fullNativeInternalLatencyNote:
      "both elapsedMs values come from real nativeTraces captured by the delegating benchmark observer",
    overallWorkerLoopWallMs: overallWallMs,
    overallSequentialJobsPerSecond: (options.repeats * 1000) / overallWallMs,
    fixtureSetupWallMs,
    completedJobs: options.repeats,
    completedJobsIncludingWarmup: fixtures.length,
    failedJobs: 0,
    jobStatusCounts,
    completedNativeCalls: options.repeats * 2,
    spawnedNativeProcesses: processDiagnostics.processStarts,
    nativeProcessIds: [...nativeProcessIds],
    processCountScope: "observed Worker adapter lifetime, including warmup and measured jobs; adapter closed before the TS layer",
    nativeProcessReusedAcrossJobs:
      processDiagnostics.processStarts === 1 && nativeProcessIds.size === 1,
    nativeAdapterClosedAfterLayer: !processDiagnostics.reusable,
    deterministic: true,
    cpu: {
      benchmarkNode: nodeResources(nodeBefore!, nodeAfter, overallWallMs),
      nativeChildren: summarizeNativeResourceUsage(traces, overallWallMs),
      postgres: postgresResourceDelta(postgresBefore!, postgresAfter, overallWallMs)
    },
    serialization: {
      ...serialization,
      traceCoverage:
        "both real native calls per job observed through the delegating adapter; the terminal trace also matches the persisted database text"
    },
    terminalResultSha256: createHash("sha256").update(expectedTerminalResult!).digest("hex"),
    businessResultSha256: createHash("sha256").update(expectedBusinessResult!).digest("hex"),
    businessResultText: expectedBusinessResult,
    requestBody: workload.request
  };
}

async function measureTsWorkerDb(db: Db, options: BenchmarkOptions) {
  const workload = createBenchmarkWorkload();
  const existing = await db.modelFitJob.count({
    where: { status: { in: ["PENDING", "CLAIMED"] } }
  });
  if (existing !== 0)
    throw new Error(`isolated database contains ${existing} unexpected pending jobs`);
  const setupStarted = monotonicMs();
  const fixtures: Fixture[] = [];
  for (let index = 0; index < options.warmup + options.repeats; index++) {
    fixtures.push(await createFixture(db, workload));
  }
  const fixtureSetupWallMs = monotonicMs() - setupStarted;
  const wallSamples: number[] = [];
  const jobStatusCounts: Record<string, number> = {};
  let expectedBusinessResult: string | null = null;
  let nodeBefore: ReturnType<typeof process.resourceUsage>;
  let postgresBefore: ProcessResourceRow[] | null;
  let overallStarted = 0;
  for (let iteration = 0; iteration < fixtures.length; iteration++) {
    if (iteration === options.warmup) {
      nodeBefore = process.resourceUsage();
      postgresBefore = postgresProcessTree(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!);
      overallStarted = monotonicMs();
    }
    const measured = await runTsWorkerJob(db, fixtures[iteration]!);
    if (measured.businessResultText !== expectedBusinessResult && expectedBusinessResult !== null) {
      throw new Error("non-deterministic TS Worker+DB business result");
    }
    expectedBusinessResult ??= measured.businessResultText;
    jobStatusCounts[measured.jobStatus] = (jobStatusCounts[measured.jobStatus] ?? 0) + 1;
    if (iteration >= options.warmup) wallSamples.push(measured.wallMs);
  }
  const overallWallMs = monotonicMs() - overallStarted;
  const nodeAfter = process.resourceUsage();
  const postgresAfter = postgresProcessTree(process.env.STEPMARK_ISOLATED_SCRATCH_ROOT!);
  return {
    measurement:
      "real enqueueHabitFitCheck + processModelFitJobs wall time using the default TS preparePersonalHabitFit path on the same loopback PostgreSQL; habitFitRuntime is not passed and status readback is outside per-job latency",
    runtime: "default TypeScript preparePersonalHabitFit; no native adapter or mathematical mock",
    wallLatencyMs: summarizeLatenciesMs(wallSamples),
    overallWorkerLoopWallMs: overallWallMs,
    overallSequentialJobsPerSecond: (options.repeats * 1000) / overallWallMs,
    fixtureSetupWallMs,
    completedJobs: options.repeats,
    completedJobsIncludingWarmup: fixtures.length,
    failedJobs: 0,
    jobStatusCounts,
    completedNativeCalls: 0,
    deterministic: true,
    cpu: {
      benchmarkNode: nodeResources(nodeBefore!, nodeAfter, overallWallMs),
      postgres: postgresResourceDelta(postgresBefore!, postgresAfter, overallWallMs)
    },
    businessResultSha256: createHash("sha256").update(expectedBusinessResult!).digest("hex"),
    businessResultText: expectedBusinessResult,
    requestBody: workload.request
  };
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 1000) throw new Error(`invalid ${name}`);
  return parsed;
}

function parseCli(args: string[]): { options: BenchmarkOptions; output: string } {
  const options = { repeats: 100, warmup: 3, serializationRepeats: 20 };
  let output = resolve(repositoryRoot, "docs/validation/evidence/habit-fit-ipc-performance.json");
  for (const argument of args) {
    if (argument.startsWith("--repeats="))
      options.repeats = positiveInteger(argument.slice(10), "repeats");
    else if (argument.startsWith("--warmup=")) {
      options.warmup = Number(argument.slice(9));
      if (!Number.isInteger(options.warmup) || options.warmup < 0 || options.warmup > 100) {
        throw new Error("invalid warmup");
      }
    } else if (argument.startsWith("--serialization-repeats=")) {
      options.serializationRepeats = positiveInteger(argument.slice(24), "serialization repeats");
    } else if (argument.startsWith("--output=")) output = resolve(process.cwd(), argument.slice(9));
    else throw new Error(`unknown argument: ${argument}`);
  }
  return { options, output };
}

async function main() {
  assertIsolatedBenchmarkDatabase(process.env);
  const { options, output } = parseCli(process.argv.slice(2));
  const layers: Record<string, any> = {};
  layers.pureC = await measurePureC(options);
  layers.jsonIpc = await measureJsonIpc(options);
  const db = getDb();
  try {
    layers.workerDb = await measureWorkerDb(db, options);
    layers.tsWorkerDb = await measureTsWorkerDb(db, options);
  } finally {
    await db.$disconnect();
  }
  const wrapperArguments = [
    "node scripts/with-isolated-postgres.mjs --migrate --seed node --import tsx scripts/benchmark-model-fit-worker.ts",
    ...process.argv.slice(2)
  ];
  const report = createPerformanceReport(layers, options, [
    `cd apps/web && ${wrapperArguments.join(" ")}`
  ]) as Record<string, any>;
  const preSessionEvidenceRelativePath =
    "docs/validation/evidence/habit-fit-ipc-performance.pre-session.json";
  const preSessionEvidence = JSON.parse(
    readFileSync(resolve(repositoryRoot, preSessionEvidenceRelativePath), "utf8")
  );
  report.preSessionEvidence = createPreSessionEvidenceReference(preSessionEvidence);
  const numericalEvidenceRelativePath = "docs/validation/evidence/habit-fit-engine-comparison.json";
  const numericalComparison = JSON.parse(
    readFileSync(resolve(repositoryRoot, numericalEvidenceRelativePath), "utf8")
  ) as Record<string, any>;
  const numericalEquivalence = numericalComparison.equivalence ?? {};
  const numericalBinaryMatches =
    numericalComparison.engine?.binarySha256 === report.engine.binarySha256 &&
    numericalComparison.engine?.engineVersion === report.engine.engineVersion;
  const numericalEquivalencePassed = numericalEquivalence.passed === true && numericalBinaryMatches;
  report.verification.cTsNumericalComparison = {
    evidencePath: numericalEvidenceRelativePath,
    generatedAt: numericalComparison.generatedAt ?? null,
    passed: numericalEquivalencePassed,
    binarySha256Matches: numericalBinaryMatches,
    tolerance: numericalEquivalence.tolerance ?? null,
    maxAbsParameterDiff: numericalEquivalence.maxAbsParameterDiff ?? null,
    maxAbsSdDiff: numericalEquivalence.maxAbsSdDiff ?? null,
    maxAbsPersonalDiff: numericalEquivalence.maxAbsPersonalDiff ?? null,
    personalFitCases: numericalEquivalence.personalFitCases ?? null,
    compareRepeats: numericalComparison.repeats ?? null,
    compareWarmup: numericalComparison.warmup ?? null,
    scope:
      "existing full C/TS compare evidence is reused; this performance script does not reimplement numerical formulas"
  };
  report.tsComparison.numericalEquivalenceEvidence = numericalEvidenceRelativePath;
  report.tsComparison.numericalEquivalencePassed = numericalEquivalencePassed;
  if (!numericalEquivalencePassed && report.nativeEndToEndGate.status !== "UNABLE_TO_VERIFY") {
    report.nativeEndToEndGate.status = "FAIL";
    report.nativeEndToEndGate.reason =
      "existing full C/TS numerical equivalence evidence is missing, failed or for another binary";
  }
  report.optimization = {
    design: "CHabitFitAdapter owns a bounded, serial, closable C17 JSON Lines session reused across prepare/evaluate and sequential jobs",
    gateStatus: report.nativeEndToEndGate.status,
    gateReason: report.nativeEndToEndGate.reason
  };
  report.verification.workerBusinessResultsEquivalent =
    layers.workerDb.businessResultText === layers.tsWorkerDb.businessResultText;
  report.isolation = {
    wrapper: "apps/web/scripts/with-isolated-postgres.mjs --migrate --seed",
    databaseHostname: "127.0.0.1",
    temporaryScratchRoot: true,
    automaticServerStopAndScratchCleanup: true,
    userDatabaseAccessed: false
  };
  report.verification.workerCompletedJobs = layers.workerDb.completedJobs;
  report.verification.workerFailedJobs = layers.workerDb.failedJobs;
  report.verification.workerJobStatusCounts = layers.workerDb.jobStatusCounts;
  report.verification.tsWorkerCompletedJobs = layers.tsWorkerDb.completedJobs;
  report.verification.tsWorkerFailedJobs = layers.tsWorkerDb.failedJobs;
  report.verification.tsWorkerJobStatusCounts = layers.tsWorkerDb.jobStatusCounts;
  report.verification.tsWorkerUsesDefaultTsRuntime = true;
  report.verification.workerNativeTraceCountPerJob = 2;
  report.verification.adapterObservation =
    "benchmark-only subclass delegates prepare/evaluate to CHabitFitAdapter and reads nativeTraces; no computation is replaced or mocked";
  report.verification.workerTerminalResultMatchesPureC =
    layers.workerDb.terminalResultSha256 === layers.pureC.resultSha256;
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
  assert.ok(
    report.verification.workerBusinessResultsEquivalent,
    "native and TS Worker+DB canonical business results differ; see the FAIL report"
  );
  assert.ok(
    numericalEquivalencePassed,
    "existing full C/TS numerical comparison is failed or stale; see the FAIL report"
  );
  console.log(
    JSON.stringify(
      {
        output,
        verification: report.verification,
        nativeEndToEndGate: report.nativeEndToEndGate,
        layers: Object.fromEntries(
          Object.entries(report.layers).map(([name, layer]: [string, any]) => [
            name,
            layer.wallLatencyMs
          ])
        )
      },
      null,
      2
    )
  );
}

const invokedAsMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
