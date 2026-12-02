import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { NextRequest } from "next/server";
import { POST as assistantPOST } from "../src/app/api/v1/assistant/route";
import { getDb } from "../src/server/db";
import { enqueueHabitFitCheck, type ProcessJobsSummary } from "../src/server/model-fit-queue";
import { issueSession } from "../src/server/security";

export type ChatGateResult = {
  status: "PASS" | "FAIL" | "UNABLE_TO_VERIFY";
  increaseRatio: number | null;
  increasePercent: number | null;
  thresholdRatio: 0.2;
};

export function evaluateChatLoadGate(input: {
  idleP95Ms: number | null | undefined;
  loadedP95Ms: number | null | undefined;
  repeats: number;
}): ChatGateResult {
  const { idleP95Ms, loadedP95Ms, repeats } = input;
  if (
    !Number.isInteger(repeats) ||
    repeats < 100 ||
    typeof idleP95Ms !== "number" ||
    typeof loadedP95Ms !== "number" ||
    !Number.isFinite(idleP95Ms) ||
    !Number.isFinite(loadedP95Ms) ||
    idleP95Ms <= 0 ||
    loadedP95Ms < 0
  ) {
    return {
      status: "UNABLE_TO_VERIFY",
      increaseRatio: null,
      increasePercent: null,
      thresholdRatio: 0.2
    };
  }
  const increaseRatio = (loadedP95Ms - idleP95Ms) / idleP95Ms;
  return {
    status: increaseRatio <= 0.2 ? "PASS" : "FAIL",
    increaseRatio,
    increasePercent: increaseRatio * 100,
    thresholdRatio: 0.2
  };
}

function isolatedLoopbackUrl(raw: string | undefined, name: string): URL {
  if (!raw) throw new Error(`${name} is required from the isolated wrapper`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`${name} is invalid`);
  }
  if (url.protocol !== "postgresql:" || url.hostname !== "127.0.0.1") {
    throw new Error("chat benchmark requires a loopback isolated PostgreSQL DATABASE_URL");
  }
  return url;
}

export function assertIsolatedChatBenchmarkDatabase(env: {
  DATABASE_URL?: string;
  DIRECT_URL?: string;
  STEPMARK_ISOLATED_SCRATCH_ROOT?: string;
}): true {
  if (!env.STEPMARK_ISOLATED_SCRATCH_ROOT) {
    throw new Error("run through the isolated PostgreSQL wrapper with --migrate --seed");
  }
  isolatedLoopbackUrl(env.DATABASE_URL, "DATABASE_URL");
  isolatedLoopbackUrl(env.DIRECT_URL, "DIRECT_URL");
  if (env.DIRECT_URL !== env.DATABASE_URL) {
    throw new Error("DIRECT_URL must exactly match the isolated DATABASE_URL");
  }
  return true;
}

const ENGINE_VERSION = "stepmark-habit-fit-c17-v1";
const FIXED_PROVIDER_DELAY_MS = 25;
const SYNTHETIC_PROVIDER_URL = "https://provider.synthetic.invalid/v1/chat/completions";
const SYNTHETIC_MODEL = "fixed-synthetic-chat-v1";
const SYNTHETIC_MESSAGE = "请给我一个可以自行验证的学习建议";
const SYNTHETIC_REPLY = "这是固定延迟合成响应；请用一个小实验验证建议是否有效。";
const CHAT_RATE_LIMIT_PER_HOUR = 30;
const WORKER_COUNT = 2;
const JOBS_PER_OWNER = 2;
const repositoryRoot = resolve(import.meta.dirname, "../../..");
const webRoot = resolve(import.meta.dirname, "..");

type Db = ReturnType<typeof getDb>;
type BenchmarkOptions = { warmup: number; repeats: number; backgroundOwners: number };
type JobStatus = "PENDING" | "CLAIMED" | "DONE" | "FAILED" | "SKIPPED" | "CANCELLED";
type JobCounts = Record<JobStatus, number>;
type ChatFixture = {
  request: NextRequest;
  userId: string;
  habitId: string;
  habitTitle: string;
  userSlot: number;
};
type ProviderCall = { wallMs: number; fixedDelayMs: 25 };
type ChatSample = {
  index: number;
  phase: "warmup" | "measured";
  userSlot: number;
  routeWallMs: number;
  statusCode: number;
  providerCalls: number;
  providerDelayMs: number | null;
  validOrdinaryChat: boolean;
  responseErrorCode: string | null;
};
type WorkerBatch = {
  workerId: string;
  pid: number;
  receivedAtEpochMs: number;
  summary: ProcessJobsSummary;
  totals: ProcessJobsSummary;
};
type WorkerFinal = {
  workerId: string;
  pid: number;
  totals: ProcessJobsSummary;
  batches: number;
  wallMs: number;
  cpu: ReturnType<typeof nodeResources>;
};
type WorkerExit = { code: number | null; signal: NodeJS.Signals | null };
type WorkerState = {
  workerId: string;
  pid: number;
  child: ChildProcess;
  ready: Promise<void>;
  closed: Promise<void>;
  batches: WorkerBatch[];
  final: WorkerFinal | null;
  exit: WorkerExit | null;
  spawnError: string | null;
  diagnostic: string;
  forcedKill: boolean;
  stopLatencyMs: number | null;
};

function monotonicMs(): number {
  return Number(process.hrtime.bigint()) / 1e6;
}

function summarizeLatenciesMs(samples: readonly number[]) {
  if (samples.length === 0) {
    return {
      sampleCount: 0,
      minMs: null,
      p50Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      meanMs: null,
      totalMs: 0
    };
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const nearestRank = (percentile: number) =>
    sorted[Math.ceil((percentile / 100) * sorted.length) - 1]!;
  return {
    sampleCount: samples.length,
    minMs: sorted[0]!,
    p50Ms: nearestRank(50),
    p95Ms: samples.length >= 20 ? nearestRank(95) : null,
    p99Ms: samples.length >= 100 ? nearestRank(99) : null,
    maxMs: sorted.at(-1)!,
    meanMs: samples.reduce((sum, value) => sum + value, 0) / samples.length,
    totalMs: samples.reduce((sum, value) => sum + value, 0)
  };
}

function nodeResources(before: NodeJS.ResourceUsage, after: NodeJS.ResourceUsage, wallMs: number) {
  const userCpuSeconds = (after.userCPUTime - before.userCPUTime) / 1e6;
  const systemCpuSeconds = (after.systemCPUTime - before.systemCPUTime) / 1e6;
  const totalCpuSeconds = userCpuSeconds + systemCpuSeconds;
  return {
    userCpuSeconds,
    systemCpuSeconds,
    totalCpuSeconds,
    cpuUtilizationRatio: wallMs > 0 ? (totalCpuSeconds * 1000) / wallMs : null,
    lifetimeMaxRssMb: after.maxRSS / 1024,
    scope: "one Node.js process; child processes and PostgreSQL are excluded"
  };
}

function emptyJobCounts(): JobCounts {
  return { PENDING: 0, CLAIMED: 0, DONE: 0, FAILED: 0, SKIPPED: 0, CANCELLED: 0 };
}

async function queryJobCounts(db: Db, jobIds: readonly string[]): Promise<JobCounts> {
  const rows = await db.modelFitJob.findMany({
    where: { id: { in: [...jobIds] } },
    select: { status: true }
  });
  const counts = emptyJobCounts();
  for (const row of rows) counts[row.status]++;
  return counts;
}

function activeJobs(counts: JobCounts): number {
  return counts.PENDING + counts.CLAIMED;
}

function localDate(): string {
  const now = new Date();
  return [
    now.getFullYear(),
    String(now.getMonth() + 1).padStart(2, "0"),
    String(now.getDate()).padStart(2, "0")
  ].join("-");
}

async function createChatFixtures(
  db: Db,
  group: "idle" | "loaded",
  options: BenchmarkOptions
): Promise<{ fixtures: ChatFixture[]; userIds: string[]; requestsPerUser: number[] }> {
  const total = options.warmup + options.repeats;
  const userCount = Math.ceil(total / CHAT_RATE_LIMIT_PER_HOUR);
  const contexts: (Omit<ChatFixture, "request"> & { token: string })[] = [];
  const requestsPerUser = Array.from({ length: userCount }, (_, userSlot) =>
    Math.min(CHAT_RATE_LIMIT_PER_HOUR, Math.max(0, total - userSlot * CHAT_RATE_LIMIT_PER_HOUR))
  );
  for (let userSlot = 0; userSlot < userCount; userSlot++) {
    const user = await db.user.create({ data: {}, select: { id: true } });
    const habitTitle = `合成聊天 ${group} ${userSlot}`;
    const habit = await db.habit.create({
      data: { userId: user.id, title: habitTitle, action: "仅用于验证 owner 查询，不写入聊天记录" },
      select: { id: true }
    });
    const token = (await issueSession(user.id, "WECHAT")).token;
    // Keep the token only in the prebuilt NextRequest. It is never included in evidence.
    contexts.push({ userId: user.id, habitId: habit.id, habitTitle, userSlot, token });
  }
  const fixtures = Array.from({ length: total }, (_, index) => {
    const userSlot = Math.floor(index / CHAT_RATE_LIMIT_PER_HOUR);
    const context = contexts[userSlot]!;
    const request = new NextRequest("http://localhost:3000/api/v1/assistant", {
      method: "POST",
      headers: {
        authorization: `Bearer ${context.token}`,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        message: SYNTHETIC_MESSAGE,
        requestId: randomUUID(),
        localDate: localDate(),
        consentToAI: true
      })
    });
    return {
      request,
      userId: context.userId,
      habitId: context.habitId,
      habitTitle: context.habitTitle,
      userSlot
    };
  });
  return { fixtures, userIds: contexts.map((context) => context.userId), requestsPerUser };
}

function installFixedProvider() {
  const originalFetch = globalThis.fetch;
  const calls: ProviderCall[] = [];
  let active: ChatFixture | null = null;
  globalThis.fetch = async (
    input: Parameters<typeof fetch>[0],
    init?: Parameters<typeof fetch>[1]
  ): Promise<Response> => {
    if (String(input) !== SYNTHETIC_PROVIDER_URL || init?.method !== "POST") {
      throw new Error("UNEXPECTED_SYNTHETIC_PROVIDER_FETCH");
    }
    if (!active) throw new Error("SYNTHETIC_PROVIDER_CONTEXT_MISSING");
    const requestBody = JSON.parse(String(init.body)) as {
      model?: unknown;
      messages?: { role?: unknown; content?: unknown }[];
    };
    if (requestBody.model !== SYNTHETIC_MODEL) throw new Error("SYNTHETIC_MODEL_MISMATCH");
    const userMessage = requestBody.messages?.find((message) => message.role === "user");
    const providerInput = JSON.parse(String(userMessage?.content)) as {
      message?: unknown;
      ownedHabits?: { id?: unknown; title?: unknown }[];
    };
    if (
      providerInput.message !== SYNTHETIC_MESSAGE ||
      providerInput.ownedHabits?.length !== 1 ||
      providerInput.ownedHabits[0]?.id !== active.habitId ||
      providerInput.ownedHabits[0]?.title !== active.habitTitle
    ) {
      throw new Error("REAL_OWNER_QUERY_DID_NOT_FEED_EXPECTED_SYNTHETIC_CONTEXT");
    }
    const started = monotonicMs();
    await new Promise((resolveDelay) => setTimeout(resolveDelay, FIXED_PROVIDER_DELAY_MS));
    calls.push({ wallMs: monotonicMs() - started, fixedDelayMs: FIXED_PROVIDER_DELAY_MS });
    const proposal = {
      intent: "chat",
      habitId: null,
      title: null,
      action: null,
      cue: null,
      status: null,
      when: null,
      initiationLevel: null,
      confidence: 1,
      quote: null,
      reply: SYNTHETIC_REPLY,
      requestRefit: false,
      followUp: null,
      goalAction: null
    };
    return new Response(
      JSON.stringify({
        choices: [
          { message: { content: JSON.stringify(proposal) }, finish_reason: "stop" }
        ]
      }),
      { status: 200, headers: { "content-type": "application/json" } }
    );
  };
  return {
    calls,
    setActive(fixture: ChatFixture) {
      active = fixture;
    },
    restore() {
      active = null;
      globalThis.fetch = originalFetch;
    }
  };
}

type FixedProvider = ReturnType<typeof installFixedProvider>;

async function measureChatGroup(
  fixtures: readonly ChatFixture[],
  options: BenchmarkOptions,
  provider: FixedProvider,
  hooks: { beforeMeasured?: () => Promise<void>; afterMeasured?: () => Promise<void> } = {}
) {
  const samples: ChatSample[] = [];
  let cpuBefore: NodeJS.ResourceUsage | undefined;
  let measuredStarted = 0;
  let measuredStartedAtEpochMs = 0;
  for (let index = 0; index < fixtures.length; index++) {
    if (index === options.warmup) {
      await hooks.beforeMeasured?.();
      cpuBefore = process.resourceUsage();
      measuredStarted = monotonicMs();
      measuredStartedAtEpochMs = Date.now();
    }
    const fixture = fixtures[index]!;
    provider.setActive(fixture);
    const providerCallsBefore = provider.calls.length;
    const started = monotonicMs();
    const response = await assistantPOST(fixture.request);
    const payload = (await response.json()) as Record<string, unknown>;
    const routeWallMs = monotonicMs() - started;
    const providerCalls = provider.calls.length - providerCallsBefore;
    const providerDelayMs = providerCalls === 1 ? provider.calls.at(-1)!.wallMs : null;
    const validOrdinaryChat =
      response.status === 200 &&
      payload.reply === SYNTHETIC_REPLY &&
      payload.change === null &&
      payload.progress === null &&
      payload.followUp === null &&
      !Object.hasOwn(payload, "goal") &&
      !Object.hasOwn(payload, "workEvidenceAdded") &&
      providerCalls === 1;
    samples.push({
      index,
      phase: index < options.warmup ? "warmup" : "measured",
      userSlot: fixture.userSlot,
      routeWallMs,
      statusCode: response.status,
      providerCalls,
      providerDelayMs,
      validOrdinaryChat,
      responseErrorCode:
        response.status === 200
          ? null
          : String((payload.error as { code?: unknown } | undefined)?.code ?? "UNKNOWN")
    });
  }
  const measuredWallMs = monotonicMs() - measuredStarted;
  const measuredEndedAtEpochMs = Date.now();
  const cpuAfter = process.resourceUsage();
  await hooks.afterMeasured?.();
  const warmupSamples = samples.filter((sample) => sample.phase === "warmup");
  const measuredSamples = samples.filter((sample) => sample.phase === "measured");
  const summarizeGroup = (rows: ChatSample[]) => ({
    routeWallLatencyMs: summarizeLatenciesMs(rows.map((sample) => sample.routeWallMs)),
    fixedProviderDelayMs: FIXED_PROVIDER_DELAY_MS,
    observedProviderFetchLatencyMs: summarizeLatenciesMs(
      rows.flatMap((sample) => (sample.providerDelayMs === null ? [] : [sample.providerDelayMs]))
    ),
    statusCodes: Object.fromEntries(
      [...new Set(rows.map((sample) => sample.statusCode))].map((status) => [
        status,
        rows.filter((sample) => sample.statusCode === status).length
      ])
    ),
    validOrdinaryChatResponses: rows.filter((sample) => sample.validOrdinaryChat).length,
    samples: rows
  });
  return {
    warmupCount: warmupSamples.length,
    measuredCount: measuredSamples.length,
    measuredStartedAtEpochMs,
    measuredEndedAtEpochMs,
    overallMeasuredWallMs: measuredWallMs,
    warmup: summarizeGroup(warmupSamples),
    measured: summarizeGroup(measuredSamples),
    nodeCpu: nodeResources(cpuBefore!, cpuAfter, measuredWallMs)
  };
}

type ChatGroupMeasurement = Awaited<ReturnType<typeof measureChatGroup>>;

async function createBackgroundJobs(db: Db, ownerCount: number) {
  const levels = [4, 3, 1, 2, 3, 4];
  const startAtMs = Date.parse("2026-10-01T12:00:00Z");
  const ratings = Array.from({ length: 40 }, (_, index) => ({
    atMs: startAtMs + index * 86_400_000,
    level: levels[index % levels.length]!
  }));
  const jobIds: string[] = [];
  const ownerIds: string[] = [];
  for (let ownerIndex = 0; ownerIndex < ownerCount; ownerIndex++) {
    const user = await db.user.create({ data: {}, select: { id: true } });
    ownerIds.push(user.id);
    for (let habitIndex = 0; habitIndex < JOBS_PER_OWNER; habitIndex++) {
      const habit = await db.habit.create({
        data: {
          userId: user.id,
          title: `合成后台适配 ${ownerIndex}/${habitIndex}`,
          action: "真实 C17 后台满载基准"
        },
        select: { id: true }
      });
      await db.habitReflection.createMany({
        data: ratings.map((row) => ({
          habitId: habit.id,
          initiationLevel: row.level,
          observedAt: new Date(row.atMs),
          timePrecision: "day",
          aiConsent: false
        }))
      });
      const receipt = await enqueueHabitFitCheck(db, {
        userId: user.id,
        habitId: habit.id,
        source: "new_evidence",
        scope: "v3-2-task11-chat-load"
      });
      if (!receipt) throw new Error("SYNTHETIC_BACKGROUND_JOB_NOT_ENQUEUED");
      jobIds.push(receipt.jobId);
    }
  }
  return { jobIds, ownerIds, evidenceRowsPerHabit: ratings.length };
}

function nativeBinaryEvidence() {
  const binaryPath = resolve(
    repositoryRoot,
    "packages/core/native/bin",
    process.platform === "win32" ? `${ENGINE_VERSION}.exe` : ENGINE_VERSION
  );
  const manifestPath = `${binaryPath}.manifest.json`;
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    engineVersion?: unknown;
    protocolVersion?: unknown;
    binarySha256?: unknown;
  };
  if (
    manifest.engineVersion !== ENGINE_VERSION ||
    manifest.protocolVersion !== 1 ||
    typeof manifest.binarySha256 !== "string" ||
    !/^[0-9a-f]{64}$/u.test(manifest.binarySha256)
  ) {
    throw new Error("NATIVE_BINARY_UNAVAILABLE");
  }
  const actualSha256 = createHash("sha256").update(readFileSync(binaryPath)).digest("hex");
  assert.equal(actualSha256, manifest.binarySha256, "NATIVE_BINARY_HASH_MISMATCH");
  return {
    binaryPath,
    manifestPath,
    engineVersion: ENGINE_VERSION,
    protocolVersion: 1,
    manifestSha256: manifest.binarySha256,
    actualSha256,
    hashMatches: true
  };
}

function startWorker(workerId: string, binary: ReturnType<typeof nativeBinaryEvidence>): WorkerState {
  const child = spawn(
    process.execPath,
    ["--import", "tsx", resolve(import.meta.dirname, "benchmark-chat-under-load.worker.ts")],
    {
      cwd: webRoot,
      env: {
        ...process.env,
        BENCHMARK_CHAT_WORKER_ID: workerId,
        BENCHMARK_C17_BINARY: binary.binaryPath,
        BENCHMARK_C17_SHA256: binary.actualSha256,
        DB_POOL_MAX: "2",
        WORKER_ENABLED: "true",
        BATCH_SIZE: "1",
        JOB_CONCURRENCY: "1",
        COMPUTE_THREADS: "1",
        FIT_TIMEOUT_MS: "30000",
        MEMORY_BUDGET_MB: "128",
        MAX_QUEUE_DEPTH: "1000",
        HABIT_FIT_ENGINE: "c17",
        STEPMARK_USE_SYSTEM_PROXY: "0"
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true
    }
  );
  assert.ok(child.pid, "worker PID unavailable");
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  let closeResolve!: () => void;
  const state: WorkerState = {
    workerId,
    pid: child.pid,
    child,
    ready: new Promise<void>((resolveReady, rejectReady) => {
      readyResolve = resolveReady;
      readyReject = rejectReady;
    }),
    closed: new Promise<void>((resolveClose) => {
      closeResolve = resolveClose;
    }),
    batches: [],
    final: null,
    exit: null,
    spawnError: null,
    diagnostic: "",
    forcedKill: false,
    stopLatencyMs: null
  };
  let isReady = false;
  child.on("message", (message: unknown) => {
    const row = message as {
      type?: unknown;
      workerId?: unknown;
      pid?: unknown;
      summary?: ProcessJobsSummary;
      totals?: ProcessJobsSummary;
      batches?: number;
      wallMs?: number;
      cpu?: ReturnType<typeof nodeResources>;
      code?: unknown;
    };
    if (row.type === "fatal") {
      state.diagnostic = `worker fatal: ${String(row.code ?? "UNKNOWN")}`;
    } else if (row.type === "ready" && row.pid === child.pid) {
      isReady = true;
      readyResolve();
    } else if (row.type === "batch" && row.summary && row.totals) {
      state.batches.push({
        workerId,
        pid: child.pid!,
        receivedAtEpochMs: Date.now(),
        summary: row.summary,
        totals: row.totals
      });
    } else if (row.type === "final" && row.totals) {
      state.final = {
        workerId,
        pid: child.pid!,
        totals: row.totals,
        batches: row.batches ?? state.batches.length,
        wallMs: row.wallMs ?? 0,
        cpu: row.cpu!
      };
    }
  });
  child.on("error", (error) => {
    state.spawnError = error.message;
    if (!isReady) readyReject(error);
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    state.diagnostic = `${state.diagnostic}${chunk.toString("utf8")}`.slice(-4000);
  });
  child.stdout?.on("data", () => {
    // Native stdout is owned by CHabitFitAdapter; worker protocol uses IPC.
  });
  child.on("close", (code, signal) => {
    state.exit = { code, signal };
    if (!isReady) {
      console.error(`worker ${workerId} pre-ready diagnostic: ${state.diagnostic || "none"}`);
      readyReject(new Error(`worker ${workerId} exited before readiness`));
    }
    closeResolve();
  });
  return state;
}

async function waitWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function stopWorkers(workers: WorkerState[]): Promise<number> {
  const started = monotonicMs();
  for (const worker of workers) {
    if (!worker.exit && worker.child.connected) {
      try {
        worker.child.send({ type: "stop" }, () => undefined);
      } catch {
        // A concurrently exited worker is still awaited and recorded below.
      }
    }
  }
  await Promise.all(
    workers.map(async (worker) => {
      const graceful = await waitWithin(worker.closed, 40_000);
      if (!graceful && !worker.exit) {
        worker.forcedKill = true;
        worker.child.kill("SIGKILL");
        await waitWithin(worker.closed, 5_000);
      }
      worker.stopLatencyMs = monotonicMs() - started;
    })
  );
  return monotonicMs() - started;
}

function positiveInteger(value: string, name: string, minimum: number, maximum: number): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`invalid ${name}; expected an integer in ${minimum}..${maximum}`);
  }
  return parsed;
}

function parseCli(args: string[]): { options: BenchmarkOptions; output: string } {
  const options = { warmup: 5, repeats: 100, backgroundOwners: 192 };
  let output = resolve(repositoryRoot, "docs/validation/v3.2/chat-load.json");
  for (const argument of args) {
    if (argument.startsWith("--warmup=")) {
      options.warmup = positiveInteger(argument.slice(9), "warmup", 5, 100);
    } else if (argument.startsWith("--repeats=")) {
      options.repeats = positiveInteger(argument.slice(10), "repeats", 100, 1000);
    } else if (argument.startsWith("--background-owners=")) {
      options.backgroundOwners = positiveInteger(
        argument.slice(20),
        "background owners",
        8,
        1000
      );
    } else if (argument.startsWith("--output=")) {
      output = resolve(process.cwd(), argument.slice(9));
    } else {
      throw new Error(`unknown argument: ${argument}`);
    }
  }
  return { options, output };
}

function configureSyntheticProviderEnvironment() {
  const values: Record<string, string> = {
    AI_ASSISTANT_PROVIDER: "compatible",
    AI_ASSISTANT_API_KEY: "synthetic-benchmark-only-not-a-credential",
    AI_ASSISTANT_MODEL: SYNTHETIC_MODEL,
    AI_ASSISTANT_ENDPOINT: SYNTHETIC_PROVIDER_URL,
    AI_ASSISTANT_ALLOWED_HOST: "provider.synthetic.invalid",
    STEPMARK_USE_SYSTEM_PROXY: "0"
  };
  const previous = Object.fromEntries(
    Object.keys(values).map((key) => [key, process.env[key]])
  );
  for (const [key, value] of Object.entries(values)) process.env[key] = value;
  return () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function exitState(worker: WorkerState): string {
  if (!worker.exit) return "NOT_REAPED";
  if (worker.forcedKill) return "FORCED_KILL_REAPED";
  if (worker.exit.signal) return `SIGNALLED_${worker.exit.signal}`;
  return worker.exit.code === 0 ? "EXITED_CLEANLY" : `EXITED_CODE_${worker.exit.code}`;
}

async function main() {
  assertIsolatedChatBenchmarkDatabase(process.env);
  const { options, output } = parseCli(process.argv.slice(2));
  const binary = nativeBinaryEvidence();
  const restoreEnvironment = configureSyntheticProviderEnvironment();
  const provider = installFixedProvider();
  const db = getDb();
  const workers: WorkerState[] = [];
  let workersStopped = false;
  try {
    const existingActiveJobs = await db.modelFitJob.count({
      where: { status: { in: ["PENDING", "CLAIMED"] } }
    });
    if (existingActiveJobs !== 0) {
      throw new Error(`isolated seed contains ${existingActiveJobs} unexpected active jobs`);
    }
    const setupStarted = monotonicMs();
    const idleFixtures = await createChatFixtures(db, "idle", options);
    const loadedFixtures = await createChatFixtures(db, "loaded", options);
    const background = await createBackgroundJobs(db, options.backgroundOwners);
    const setupWallMs = monotonicMs() - setupStarted;
    const initialJobCounts = await queryJobCounts(db, background.jobIds);

    const idle = await measureChatGroup(idleFixtures.fixtures, options, provider);

    for (let index = 0; index < WORKER_COUNT; index++) {
      workers.push(startWorker(`chat-load-c17-${index + 1}`, binary));
    }
    const allReady = await waitWithin(
      Promise.all(workers.map((worker) => worker.ready)).then(() => undefined),
      30_000
    );
    if (!allReady) throw new Error("worker readiness timeout");

    let loadedBefore = emptyJobCounts();
    let loadedAfter = emptyJobCounts();
    const queueSnapshots: { observedAtEpochMs: number; counts: JobCounts }[] = [];
    let monitorTimer: NodeJS.Timeout | undefined;
    let monitorQuery: Promise<void> | null = null;
    const loaded = await measureChatGroup(loadedFixtures.fixtures, options, provider, {
      beforeMeasured: async () => {
        loadedBefore = await queryJobCounts(db, background.jobIds);
        const poll = () => {
          if (monitorQuery) return;
          monitorQuery = queryJobCounts(db, background.jobIds)
            .then((counts) => {
              queueSnapshots.push({ observedAtEpochMs: Date.now(), counts });
            })
            .finally(() => {
              monitorQuery = null;
            });
        };
        poll();
        monitorTimer = setInterval(poll, 50);
      },
      afterMeasured: async () => {
        if (monitorTimer) clearInterval(monitorTimer);
        monitorTimer = undefined;
        if (monitorQuery) await monitorQuery;
        loadedAfter = await queryJobCounts(db, background.jobIds);
      }
    });

    const stopStarted = monotonicMs();
    const workerStopWallMs = await stopWorkers(workers);
    workersStopped = true;
    const stoppedAtEpochMs = Date.now();
    const finalJobCounts = await queryJobCounts(db, background.jobIds);
    const nativeCompletionRecords = await db.modelFitJob.count({
      where: {
        id: { in: background.jobIds },
        status: "DONE",
        engineVersion: ENGINE_VERSION,
        engineSha256: binary.actualSha256,
        requestText: { not: null },
        responseText: { not: null }
      }
    });
    const remainingJobRows = await db.modelFitJob.findMany({
      where: { id: { in: background.jobIds }, status: { in: ["PENDING", "CLAIMED"] } },
      select: { status: true, attempts: true, notBefore: true, lastError: true }
    });
    const remainingLastErrorCounts: Record<string, number> = {};
    for (const row of remainingJobRows) {
      if (row.lastError) {
        remainingLastErrorCounts[row.lastError] = (remainingLastErrorCounts[row.lastError] ?? 0) + 1;
      }
    }
    const remainingJobs = {
      total: remainingJobRows.length,
      pendingNeverAttempted: remainingJobRows.filter(
        (row) => row.status === "PENDING" && row.attempts === 0
      ).length,
      pendingRetryAfterFailedAttempt: remainingJobRows.filter(
        (row) => row.status === "PENDING" && row.attempts > 0
      ).length,
      claimed: remainingJobRows.filter((row) => row.status === "CLAIMED").length,
      deferredUntilNotBefore: remainingJobRows.filter(
        (row) => row.notBefore !== null && row.notBefore.getTime() > stoppedAtEpochMs
      ).length,
      lastErrorCounts: remainingLastErrorCounts
    };
    const chatUserIds = [...idleFixtures.userIds, ...loadedFixtures.userIds];
    const [
      persistedAssistantActions,
      chatHabitEvents,
      chatGoals,
      chatWorkEvidence,
      rateLimitBuckets
    ] = await Promise.all([
      db.assistantAction.count({ where: { userId: { in: chatUserIds } } }),
      db.habitEvent.count({ where: { habit: { userId: { in: chatUserIds } } } }),
      db.goal.count({ where: { userId: { in: chatUserIds } } }),
      db.workEvidence.count({ where: { userId: { in: chatUserIds } } }),
      db.rateLimitBucket.findMany({ select: { hits: true } })
    ]);

    const sampleBatches = workers.flatMap((worker) =>
      worker.batches.filter(
        (batch) =>
          batch.receivedAtEpochMs >= loaded.measuredStartedAtEpochMs &&
          batch.receivedAtEpochMs <= loaded.measuredEndedAtEpochMs
      )
    );
    const perWorker = workers.map((worker) => {
      const batches = sampleBatches.filter((batch) => batch.pid === worker.pid);
      return {
        workerId: worker.workerId,
        pid: worker.pid,
        completedJobs: worker.final?.totals.completed ?? null,
        claimedJobs: worker.final?.totals.claimed ?? null,
        failedJobAttempts: worker.final?.totals.failed ?? null,
        batches: worker.final?.batches ?? worker.batches.length,
        completedJobsDuringSampling: batches.reduce((sum, batch) => sum + batch.summary.completed, 0),
        claimedJobsDuringSampling: batches.reduce((sum, batch) => sum + batch.summary.claimed, 0),
        nodeCpu: worker.final?.cpu ?? null,
        exit: worker.exit,
        exitState: exitState(worker),
        forcedKill: worker.forcedKill,
        reaped: worker.exit !== null,
        stopLatencyMs: worker.stopLatencyMs,
        spawnError: worker.spawnError,
        diagnostic: worker.diagnostic || null
      };
    });
    const relevantSnapshots = queueSnapshots.filter(
      (snapshot) =>
        snapshot.observedAtEpochMs >= loaded.measuredStartedAtEpochMs &&
        snapshot.observedAtEpochMs <= loaded.measuredEndedAtEpochMs
    );
    const claimedDuringSampling = sampleBatches.reduce((sum, batch) => sum + batch.summary.claimed, 0);
    const completedDuringSampling = sampleBatches.reduce(
      (sum, batch) => sum + batch.summary.completed,
      0
    );
    const queueRemainedActive =
      activeJobs(loadedBefore) > 0 &&
      activeJobs(loadedAfter) > 0 &&
      relevantSnapshots.length >= 2 &&
      relevantSnapshots.every((snapshot) => activeJobs(snapshot.counts) > 0);
    const twoWorkerPidsCompletedDuringSampling =
      perWorker.filter((worker) => worker.completedJobsDuringSampling > 0).length >= 2;
    const workerCompletedTotal = perWorker.reduce(
      (sum, worker) => sum + (worker.completedJobs ?? 0),
      0
    );
    const allWorkersReapedCleanly = perWorker.every(
      (worker) => worker.reaped && worker.exitState === "EXITED_CLEANLY" && !worker.forcedKill
    );
    const allChatResponsesValid = [idle, loaded].every(
      (group) =>
        group.measuredCount === options.repeats &&
        group.measured.validOrdinaryChatResponses === options.repeats &&
        group.measured.observedProviderFetchLatencyMs.sampleCount === options.repeats &&
        Object.keys(group.measured.statusCodes).every((status) => status === "200")
    );
    const noConversationPersistence =
      persistedAssistantActions === 0 &&
      chatHabitEvents === 0 &&
      chatGoals === 0 &&
      chatWorkEvidence === 0;
    const workerCompletionMatchesDatabase =
      workerCompletedTotal === finalJobCounts.DONE &&
      nativeCompletionRecords === finalJobCounts.DONE;
    const loadEvidenceValid =
      loadedAfter.DONE > loadedBefore.DONE &&
      completedDuringSampling > 0 &&
      claimedDuringSampling > 0 &&
      queueRemainedActive &&
      twoWorkerPidsCompletedDuringSampling &&
      allWorkersReapedCleanly &&
      workerCompletionMatchesDatabase;
    const numericGate = evaluateChatLoadGate({
      idleP95Ms: idle.measured.routeWallLatencyMs.p95Ms,
      loadedP95Ms: loaded.measured.routeWallLatencyMs.p95Ms,
      repeats: Math.min(idle.measuredCount, loaded.measuredCount)
    });
    const evidenceReasons: string[] = [];
    if (!allChatResponsesValid) evidenceReasons.push("non-200 or invalid ordinary-chat/provider samples");
    if (!noConversationPersistence) evidenceReasons.push("ordinary chat caused unexpected persistence");
    if (!queueRemainedActive) evidenceReasons.push("background queue was not continuously active");
    if (claimedDuringSampling < 1 || loadedAfter.DONE <= loadedBefore.DONE) {
      evidenceReasons.push("CLAIMED/DONE progress was not observed during sampling");
    }
    if (!twoWorkerPidsCompletedDuringSampling) {
      evidenceReasons.push("fewer than two worker PIDs completed jobs during sampling");
    }
    if (!allWorkersReapedCleanly) evidenceReasons.push("a worker did not exit cleanly and reap");
    if (!workerCompletionMatchesDatabase) {
      evidenceReasons.push("worker completions do not reconcile with real native DONE records");
    }
    const gate = {
      ...numericGate,
      status:
        numericGate.status === "UNABLE_TO_VERIFY" || evidenceReasons.length > 0
          ? ("UNABLE_TO_VERIFY" as const)
          : numericGate.status,
      formula: "(loadedP95Ms - idleP95Ms) / idleP95Ms <= 0.20",
      sampleRequirement: "each group warmup >=5 and measured repeats >=100; all measured samples valid",
      idleP95Ms: idle.measured.routeWallLatencyMs.p95Ms,
      loadedP95Ms: loaded.measured.routeWallLatencyMs.p95Ms,
      evidenceReasons
    };

    const report = {
      schemaVersion: 1,
      task: "V3.2 Task 11",
      acceptanceCriteria: ["A06", "A07"],
      generatedAt: new Date().toISOString(),
      routeLevelOnly: true,
      synthetic: true,
      providerMockedWithFixedDelay: true,
      execution: {
        command:
          "cd apps/web && node scripts/with-isolated-postgres.mjs --migrate --seed node --import tsx scripts/benchmark-chat-under-load.ts",
        route: "apps/web/src/app/api/v1/assistant/route.ts POST",
        requestType: "NextRequest with real WECHAT bearer sessions",
        realAuthenticationDbOwnerAuthorizationAndCommandGates: true,
        externalProviderFetchReplaced: true,
        providerTransport: "reserved .invalid URL; global fetch never delegates to the original fetch",
        fixedProviderDelayMs: FIXED_PROVIDER_DELAY_MS,
        syntheticProviderModel: SYNTHETIC_MODEL,
        setupIncludedInRouteLatency: false,
        setupWallMs,
        nodeVersion: process.version,
        platform: process.platform,
        arch: process.arch
      },
      options: {
        ...options,
        chatUsersPerGroup: idleFixtures.userIds.length,
        chatRateLimitPerUserPerHour: CHAT_RATE_LIMIT_PER_HOUR,
        idleRequestsPerUser: idleFixtures.requestsPerUser,
        loadedRequestsPerUser: loadedFixtures.requestsPerUser,
        rateLimitBucketCount: rateLimitBuckets.length,
        maximumObservedRateLimitHits: Math.max(0, ...rateLimitBuckets.map((bucket) => bucket.hits)),
        jobsPerBackgroundOwner: JOBS_PER_OWNER,
        backgroundEvidenceRowsPerHabit: background.evidenceRowsPerHabit
      },
      isolation: {
        wrapper: "apps/web/scripts/with-isolated-postgres.mjs --migrate --seed",
        databaseHostname: "127.0.0.1",
        directUrlExactlyMatchesDatabaseUrl: true,
        temporaryScratchRoot: true,
        automaticServerStopAndScratchCleanup: true,
        userDatabaseAccessed: false,
        httpServerStarted: false,
        productionDatabaseAccessed: false
      },
      binary,
      workerConfig: {
        independentNodeProcesses: WORKER_COUNT,
        batchSize: 1,
        jobConcurrencyPerProcess: 1,
        computeThreads: 1,
        fitTimeoutMs: 30_000,
        memoryBudgetMb: 128,
        maxQueueDepth: 1000,
        habitEngine: "c17",
        implementation: "real CHabitFitAdapter + processModelFitJobs; no C17 or DB mocks",
        queueObserverIntervalMs: 50,
        gracefulStopTimeoutMs: 40_000,
        forcedKillTimeoutMs: 5_000
      },
      groups: { idle, loaded },
      loadEvidence: {
        initialJobCounts,
        loadedBefore,
        loadedAfter,
        finalJobCounts,
        activeJobsDuringSampling: activeJobs(loadedAfter),
        queueRemainedActive,
        queueSnapshotsDuringSampling: relevantSnapshots,
        claimedTransitionsFromWorkerReceiptsDuringSampling: claimedDuringSampling,
        completedJobsFromWorkerReceiptsDuringSampling: completedDuringSampling,
        doneProgressDuringSampling: loadedAfter.DONE - loadedBefore.DONE,
        twoWorkerPidsCompletedDuringSampling,
        nativeDoneRecordsWithMatchingHashAndTraces: nativeCompletionRecords,
        workerCompletionMatchesDatabase,
        perWorker
      },
      shutdown: {
        stopRequestedAfterMeasuredSamples: true,
        workerStopWallMs,
        stopStartedMonotonicMs: stopStarted,
        stoppedAtEpochMs,
        allChildrenReaped: workers.every((worker) => worker.exit !== null),
        remainingJobsExplained: true,
        remainingJobsDisposition:
          "Bounded graceful stop leaves the classified synthetic PENDING jobs below. Retry rows retain their real queue backoff. No worker remains to claim them; the isolated wrapper stops PostgreSQL and recursively deletes the temporary database.",
        remainingActiveJobs: activeJobs(finalJobCounts),
        remainingJobs
      },
      ordinaryChatPersistence: {
        persistedAssistantActions,
        chatHabitEvents,
        chatGoals,
        chatWorkEvidence,
        noConversationTranscriptOrReceiptPersisted: noConversationPersistence,
        note: "Synthetic users retain only their setup habit/session; ordinary chat creates no durable action, event, goal, or work evidence."
      },
      gate,
      limitations: [
        "Route-level only: POST is invoked directly with NextRequest; no HTTP listener, network hop, Next.js server runtime, or production deployment was measured.",
        "The only assistant Provider fetch is replaced by a reserved .invalid synthetic response after a fixed 25 ms timer. This is not a real Provider or real-network acceptance test.",
        "Real provider latency, token variance, TLS, proxy behavior, provider rate limits, and streaming are excluded; production network latency remains unverified.",
        "Loaded means two continuously busy independent Node worker processes executing real C17 habit-fit jobs against the same isolated PostgreSQL, not a whole-machine CPU utilization guarantee."
      ]
    };
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, `${JSON.stringify(report, null, 2)}\n`);
    console.log(
      JSON.stringify(
        {
          output,
          gate,
          idleP95Ms: idle.measured.routeWallLatencyMs.p95Ms,
          loadedP95Ms: loaded.measured.routeWallLatencyMs.p95Ms,
          workers: perWorker,
          finalJobCounts,
          remainingActiveJobs: activeJobs(finalJobCounts)
        },
        null,
        2
      )
    );
  } finally {
    if (!workersStopped && workers.length > 0) await stopWorkers(workers);
    provider.restore();
    restoreEnvironment();
    await db.$disconnect();
  }
}

const invokedAsMain =
  process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url;
if (invokedAsMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  });
}
