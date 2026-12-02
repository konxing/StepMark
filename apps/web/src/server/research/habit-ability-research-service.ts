import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import {
  canonicalJsonText,
  sha256Text
} from "../evidence-trace";
import {
  validateRunResult,
  type ResearchPayload,
  type RunResult
} from "@stepmark/core/ai-native";
import type { NativeExecutionControl, NativeExecutionTrace } from "../native/native-compute-port";
import type { RustResearchAdapter } from "../native/rust-research-adapter";
import {
  readHabitAbilityResearchSnapshot,
  type HabitAbilityCode,
  type HabitAbilityResearchSnapshot,
  type HabitIndicator
} from "./habit-ability-research-repository";

export const HABIT_ABILITY_MODEL_CODE = "habit-ability-lag-v1" as const;
export const HABIT_ABILITY_MODE = "lagged" as const;
export const HABIT_ABILITY_JOB_TYPE = "habit_ability_research" as const;

export type HabitAbilityResearchRuntime = Readonly<{
  native: Pick<RustResearchAdapter, "describe" | "run">;
  control: NativeExecutionControl;
}>;

export type HabitAbilityResearchInput = Readonly<{
  userId: string;
  habitId: string;
  abilityCode: HabitAbilityCode;
  habitIndicator?: HabitIndicator;
  asOfMs?: number;
  windowStartMs?: number;
  windowEndMs?: number;
  jobId?: string;
}>;

export type HabitAbilityResearchFence = Readonly<{
  jobId: string;
  leaseToken: string;
  attempt: number;
  requestedRevision: number;
}>;

export type HabitAbilityResearchEnvelope = Readonly<{
  kind: "habit_ability_research_result";
  formatVersion: 1;
  jobKey: string;
  modelCode: typeof HABIT_ABILITY_MODEL_CODE;
  modelVersion: string;
  mode: typeof HABIT_ABILITY_MODE;
  adoptionAllowed: false;
  participantKey: string;
  habitId: string;
  abilityCode: HabitAbilityCode;
  habitIndicator: HabitIndicator;
  asOfMs: number;
  windowStartMs: number;
  windowEndMs: number;
  status: "ready" | "insufficient";
  inputRevisionText: string;
  inputRevisionHash: string;
  inputRevision: string;
  configHash: string | null;
  calibration: Readonly<{
    status: "uncalibrated";
    scale: "ordinal_0_4";
    configHash: string | null;
  }>;
  select: RunResult;
  score: RunResult | null;
  traces: Readonly<{
    select: NativeExecutionTrace;
    score: NativeExecutionTrace | null;
  }>;
}>;

type RunDb = Pick<
  PrismaClient,
  "habit" | "workEvidence" | "habitEvent" | "habitReflection"
>;
type PersistDb = Pick<PrismaClient, "$transaction">;

export type HabitAbilityStageOptions = Readonly<{
  jobId?: string;
  minimumTrainTargets?: number;
  minimumTestTargets?: number;
  minimumParticipants?: number;
  dataOrigin?: ResearchPayload["dataOrigin"];
}>;

function seedFromRevision(inputRevisionHash: string): number {
  return Number.parseInt(inputRevisionHash.slice(0, 8), 16) & 0x7fffffff;
}

function ipcHabit(snapshot: HabitAbilityResearchSnapshot): Record<string, unknown>[] {
  return snapshot.habit.map((row) => ({
    participantKey: row.participantKey,
    occurredAtMs: row.occurredAtMs,
    availableAtMs: row.availableAtMs,
    value: row.value,
    ...(row.taskId !== undefined ? { taskId: row.taskId } : {}),
    source: row.source
  }));
}

function requestFor(
  snapshot: HabitAbilityResearchSnapshot,
  stage: "select" | "score",
  jobKey: string,
  input: Record<string, unknown>,
  control: NativeExecutionControl,
  dataOrigin: ResearchPayload["dataOrigin"]
): ResearchPayload {
  return {
    schemaVersion: 2,
    jobKey,
    modelCode: HABIT_ABILITY_MODEL_CODE,
    mode: HABIT_ABILITY_MODE,
    stage,
    inputRevision: snapshot.inputRevision,
    asOfMs: snapshot.asOfMs,
    seed: seedFromRevision(snapshot.inputRevisionHash),
    budget: {
      maxObservations: 1000,
      maxCandidates: 8,
      maxIterations: 1000,
      maxThreads: control.maxThreads
    },
    dataOrigin,
    input
  };
}

function validateNativeResult(
  result: RunResult,
  request: ResearchPayload,
  trace: NativeExecutionTrace
): void {
  if (
    result.jobKey !== request.jobKey ||
    result.modelCode !== request.modelCode ||
    result.mode !== request.mode ||
    result.stage !== request.stage ||
    result.inputRevision !== request.inputRevision ||
    result.engineLanguage !== "rust" ||
    result.protocolVersion !== 1 ||
    result.schemaVersion !== 2 ||
    result.adoptionAllowed !== false ||
    trace.engineVersion !== result.engineVersion ||
    trace.protocolVersion !== 1 ||
    trace.schemaVersion !== 2 ||
    trace.requestHash !== sha256Text(trace.requestText) ||
    trace.responseHash !== sha256Text(trace.responseText)
  ) throw new Error("NATIVE_INVALID_RESPONSE");
  if (result.status !== "OK" && result.status !== "INSUFFICIENT") {
    throw new Error(`NATIVE_RESEARCH_${result.status}`);
  }
  if (result.status === "OK" &&
      (result.output.associationOnly !== true || result.output.causalClaim !== false)) {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
}

/**
 * Run the actual Rust select/score stages. This function never writes a job and
 * is therefore also safe for direct application tests without an HTTP endpoint.
 */
export async function runHabitAbilityLaggedStages(
  snapshot: HabitAbilityResearchSnapshot,
  runtime: HabitAbilityResearchRuntime,
  options: HabitAbilityStageOptions = {}
): Promise<HabitAbilityResearchEnvelope> {
  if (!runtime?.native || !runtime.control) throw new Error("RESEARCH_NATIVE_UNAVAILABLE");
  const described = await runtime.native.describe();
  if (
    described.engineLanguage !== "rust" || described.protocolVersion !== 1 ||
    described.schemaVersion !== 2 || described.adoptionAllowed !== false
  ) throw new Error("NATIVE_INVALID_RESPONSE");
  const model = described.models.find((candidate) => candidate.modelCode === HABIT_ABILITY_MODEL_CODE);
  const mode = model?.modes.find((candidate) => candidate.mode === HABIT_ABILITY_MODE);
  if (!model || !mode || !mode.stages.includes("select") || !mode.stages.includes("score")) {
    throw new Error("RESEARCH_CAPABILITY_UNAVAILABLE");
  }

  const jobKey = options.jobId ?? `habit-ability-${snapshot.inputRevisionHash.slice(0, 24)}`;
  const baseInput: Record<string, unknown> = {
    abilityCode: snapshot.abilityCode,
    habitIndicator: snapshot.habitIndicator,
    observations: snapshot.observations,
    habit: ipcHabit(snapshot),
    split: {
      trainFraction: 0.6,
      lagCandidatesDays: [0, 1, 2, 3, 5, 7],
      windowDays: 3,
      innerTrainFraction: 0.7
    },
    ridgeStrength: 1,
    minimumTrainTargets: options.minimumTrainTargets ?? 8
  };
  const selectRequest = requestFor(
    snapshot, "select", jobKey, baseInput, runtime.control,
    options.dataOrigin ?? "authorized_product_sample"
  );
  const selected = await runtime.native.run(selectRequest, runtime.control);
  validateNativeResult(selected.result, selectRequest, selected.trace);

  let locked: Record<string, unknown> | null = null;
  let configHash: string | null = null;
  if (selected.result.status === "OK") {
    const candidate = selected.result.output.locked;
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
      throw new Error("NATIVE_INVALID_RESPONSE");
    }
    locked = candidate as Record<string, unknown>;
    if (
      typeof locked.configHash !== "string" ||
      selected.result.output.configHash !== locked.configHash ||
      locked.abilityCode !== snapshot.abilityCode ||
      locked.habitIndicator !== snapshot.habitIndicator
    ) throw new Error("NATIVE_INVALID_RESPONSE");
    configHash = locked.configHash;
  }

  let score: RunResult | null = null;
  let scoreTrace: NativeExecutionTrace | null = null;
  if (locked) {
    const scoreInput: Record<string, unknown> = {
      ...baseInput,
      locked,
      minimumTestTargets: options.minimumTestTargets ?? 8,
      minimumParticipants: options.minimumParticipants ?? 2
    };
    const scoreRequest = requestFor(
      snapshot, "score", jobKey, scoreInput, runtime.control,
      options.dataOrigin ?? "authorized_product_sample"
    );
    const scored = await runtime.native.run(scoreRequest, runtime.control);
    validateNativeResult(scored.result, scoreRequest, scored.trace);
    score = scored.result;
    scoreTrace = scored.trace;
  }

  const primary = score ?? selected.result;
  return {
    kind: "habit_ability_research_result",
    formatVersion: 1,
    jobKey,
    modelCode: HABIT_ABILITY_MODEL_CODE,
    modelVersion: `${HABIT_ABILITY_MODEL_CODE}@${model.modelVersion}`,
    mode: HABIT_ABILITY_MODE,
    adoptionAllowed: false,
    participantKey: snapshot.participantKey,
    habitId: snapshot.habitId,
    abilityCode: snapshot.abilityCode,
    habitIndicator: snapshot.habitIndicator,
    asOfMs: snapshot.asOfMs,
    windowStartMs: snapshot.windowStartMs,
    windowEndMs: snapshot.windowEndMs,
    status: primary.status === "OK" ? "ready" : "insufficient",
    inputRevisionText: snapshot.inputRevisionText,
    inputRevisionHash: snapshot.inputRevisionHash,
    inputRevision: snapshot.inputRevision,
    configHash,
    calibration: { status: "uncalibrated", scale: "ordinal_0_4", configHash },
    select: selected.result,
    score,
    traces: { select: selected.trace, score: scoreTrace }
  };
}

/** Load only server-authenticated owner rows and run the real two-stage chain. */
export async function runHabitAbilityResearch(
  db: RunDb,
  input: HabitAbilityResearchInput,
  runtime: HabitAbilityResearchRuntime
): Promise<HabitAbilityResearchEnvelope> {
  const asOfMs = input.asOfMs ?? Date.now();
  const snapshot = await readHabitAbilityResearchSnapshot(db, {
    userId: input.userId,
    habitId: input.habitId,
    abilityCode: input.abilityCode,
    habitIndicator: input.habitIndicator ?? "practice_volume",
    asOfMs,
    ...(input.windowStartMs !== undefined ? { windowStartMs: input.windowStartMs } : {}),
    ...(input.windowEndMs !== undefined ? { windowEndMs: input.windowEndMs } : {})
  });
  return runHabitAbilityLaggedStages(snapshot, runtime, {
    minimumParticipants: 1,
    ...(input.jobId !== undefined ? { jobId: input.jobId } : {})
  });
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function invalidEnvelope(): never {
  throw new Error("HABIT_ABILITY_RESEARCH_ENVELOPE_INVALID");
}

function validatePersistedExecution(
  rawResult: unknown,
  rawTrace: unknown,
  fence: HabitAbilityResearchFence,
  stage: "select" | "score"
): void {
  const validated = validateRunResult(rawResult);
  const trace = record(rawTrace);
  if (!validated.ok || !trace) invalidEnvelope();
  const result = validated.value;
  try {
    const request = record(JSON.parse(String(trace.requestText)));
    const response = record(JSON.parse(String(trace.responseText)));
    const payload = record(request?.payload);
    if (!request || !response || !payload || request.protocolVersion !== 1 ||
        request.op !== "run" || typeof request.requestId !== "string" ||
        response.protocolVersion !== 1 || response.op !== "run" || response.ok !== true ||
        response.requestId !== request.requestId || !record(trace.resourceUsage) ||
        !/^[0-9a-f]{64}$/u.test(String(trace.engineSha256)) ||
        canonicalJsonText(response.result) !== canonicalJsonText(result)) invalidEnvelope();
    validateNativeResult(result, payload as unknown as ResearchPayload, rawTrace as NativeExecutionTrace);
    if (result.jobKey !== fence.jobId || result.stage !== stage) invalidEnvelope();
  } catch (error) {
    if (error instanceof Error && error.message === "HABIT_ABILITY_RESEARCH_ENVELOPE_INVALID") throw error;
    invalidEnvelope();
  }
}

function validateEnvelopeForPersistence(
  input: { userId: string; habitId: string; abilityCode: HabitAbilityCode },
  rawOutcome: unknown,
  fence: HabitAbilityResearchFence
): asserts rawOutcome is HabitAbilityResearchEnvelope {
  const raw = record(rawOutcome);
  if (!raw) invalidEnvelope();
  const keys = [
    "kind", "formatVersion", "jobKey", "modelCode", "modelVersion", "mode",
    "adoptionAllowed", "participantKey", "habitId", "abilityCode", "habitIndicator",
    "asOfMs", "windowStartMs", "windowEndMs", "status", "inputRevisionText",
    "inputRevisionHash", "inputRevision", "configHash", "calibration", "select", "score", "traces"
  ].sort();
  if (Object.keys(raw).sort().join(",") !== keys.join(",")) invalidEnvelope();
  const outcome = rawOutcome as HabitAbilityResearchEnvelope;
  const traces = record(raw.traces);
  const calibration = record(raw.calibration);
  if (
    outcome.kind !== "habit_ability_research_result" || outcome.formatVersion !== 1 ||
    outcome.jobKey !== fence.jobId || outcome.participantKey !== input.userId ||
    outcome.habitId !== input.habitId || outcome.abilityCode !== input.abilityCode ||
    outcome.modelCode !== HABIT_ABILITY_MODEL_CODE || outcome.mode !== HABIT_ABILITY_MODE ||
    outcome.modelVersion !== `${HABIT_ABILITY_MODEL_CODE}@0.1.0` ||
    outcome.adoptionAllowed !== false || outcome.select.stage !== "select" ||
    outcome.select.modelCode !== HABIT_ABILITY_MODEL_CODE || outcome.select.mode !== HABIT_ABILITY_MODE ||
    outcome.select.inputRevision !== outcome.inputRevision ||
    outcome.inputRevision !== `sha256:${outcome.inputRevisionHash}` ||
    outcome.inputRevisionHash !== sha256Text(outcome.inputRevisionText) ||
    !["initiation", "execution", "practice_volume"].includes(outcome.habitIndicator) ||
    ![outcome.asOfMs, outcome.windowStartMs, outcome.windowEndMs].every((value) =>
      Number.isSafeInteger(value) && value >= 0
    ) || outcome.windowStartMs > outcome.windowEndMs || outcome.windowEndMs > outcome.asOfMs ||
    !traces || Object.keys(traces).sort().join(",") !== "score,select" ||
    (outcome.score === null) !== (outcome.traces.score === null) ||
    !calibration || calibration.status !== "uncalibrated" || calibration.scale !== "ordinal_0_4" ||
    calibration.configHash !== outcome.configHash
  ) invalidEnvelope();
  validatePersistedExecution(outcome.select, outcome.traces.select, fence, "select");
  if (outcome.score) validatePersistedExecution(outcome.score, outcome.traces.score, fence, "score");
  const primary = outcome.score ?? outcome.select;
  if (outcome.status !== (primary.status === "OK" ? "ready" : "insufficient")) invalidEnvelope();
}

export type HabitAbilityResearchPersistence = Readonly<{
  where: Prisma.ModelFitJobWhereInput;
  data: Prisma.ModelFitJobUpdateManyMutationInput;
}>;

function habitAbilityFenceWhere(
  input: Readonly<{ userId: string; habitId: string; abilityCode: HabitAbilityCode }>,
  fence: HabitAbilityResearchFence,
  now: Date
): Prisma.ModelFitJobWhereInput {
  return {
    id: fence.jobId,
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId,
    modelCode: HABIT_ABILITY_MODEL_CODE,
    jobType: HABIT_ABILITY_JOB_TYPE,
    status: "CLAIMED",
    leaseToken: fence.leaseToken,
    attempts: fence.attempt,
    requestedRevision: fence.requestedRevision,
    claimExpiresAt: { gt: now },
    cancelRequestedAt: null
  };
}

/** Full envelope validation plus the exact fenced write shared with the Worker. */
export function prepareHabitAbilityResearchPersistence(
  input: Readonly<{ userId: string; habitId: string; abilityCode: HabitAbilityCode }>,
  rawOutcome: unknown,
  fence: HabitAbilityResearchFence,
  now = new Date()
): HabitAbilityResearchPersistence {
  validateEnvelopeForPersistence(input, rawOutcome, fence);
  const outcome = rawOutcome;
  const primaryTrace = outcome.traces.score ?? outcome.traces.select;
  return {
    where: habitAbilityFenceWhere(input, fence, now),
    data: {
      status: "DONE",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: null,
      result: outcome as unknown as Prisma.InputJsonValue,
      requestText: primaryTrace.requestText,
      responseText: primaryTrace.responseText,
      requestHash: primaryTrace.requestHash,
      responseHash: primaryTrace.responseHash,
      evidenceRevisionHash: outcome.inputRevisionHash,
      inputRevisionText: outcome.inputRevisionText,
      modelVersion: outcome.modelVersion,
      parameterVersion: outcome.configHash,
      engineVersion: primaryTrace.engineVersion,
      engineSha256: primaryTrace.engineSha256,
      protocolVersion: primaryTrace.protocolVersion,
      schemaVersion: primaryTrace.schemaVersion
    }
  };
}

/** Direct service API retains its transactional stale-before-validation behavior. */
export async function persistHabitAbilityResearch(
  db: PersistDb,
  input: Readonly<{ userId: string; habitId: string; abilityCode: HabitAbilityCode }>,
  outcome: HabitAbilityResearchEnvelope,
  fence: HabitAbilityResearchFence,
  now = new Date()
): Promise<"persisted" | "stale"> {
  return db.$transaction(async (tx) => {
    const where = habitAbilityFenceWhere(input, fence, now);
    const leased = await tx.modelFitJob.findFirst({ where, select: { id: true } });
    if (!leased) return "stale" as const;
    const prepared = prepareHabitAbilityResearchPersistence(input, outcome, fence, now);
    const updated = await tx.modelFitJob.updateMany(prepared);
    return updated.count === 1 ? "persisted" as const : "stale" as const;
  });
}
