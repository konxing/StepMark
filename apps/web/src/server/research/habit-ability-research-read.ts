import type { PrismaClient } from "@/generated/prisma/client";
import { validateRunResult } from "@stepmark/core/ai-native";
import { sha256Text } from "../evidence-trace";
import type { NativeExecutionTrace, NativeResourceUsage } from "../native/native-compute-port";
import {
  HABIT_ABILITY_JOB_TYPE,
  HABIT_ABILITY_MODE,
  HABIT_ABILITY_MODEL_CODE,
  type HabitAbilityResearchEnvelope
} from "./habit-ability-research-service";
import {
  HABIT_ABILITY_CODES,
  type HabitAbilityCode,
  type HabitIndicator
} from "./habit-ability-research-repository";

export type HabitAbilityReadInput = Readonly<{
  userId: string;
  habitId?: string;
  abilityCode?: HabitAbilityCode;
  inputRevision?: string;
}>;

type TraceSummary = Readonly<{
  requestHash: string;
  responseHash: string;
  engineVersion: string;
  engineSha256: string;
  protocolVersion: number;
  schemaVersion: number | null;
  startedAt: string;
  finishedAt: string;
  resourceUsage: NativeResourceUsage;
}>;

type PresentationBase = Readonly<{
  modelCode: typeof HABIT_ABILITY_MODEL_CODE;
  modelVersion: string;
  mode: typeof HABIT_ABILITY_MODE;
  adoptionAllowed: false;
  habitId: string;
  abilityCode: HabitAbilityCode;
  habitIndicator: HabitIndicator;
  asOfMs: number;
  inputRevision: string;
  inputRevisionHash: string;
  configHash: string | null;
  calibration: HabitAbilityResearchEnvelope["calibration"];
  trace: Readonly<{
    primary: "select" | "score";
    select: TraceSummary;
    score: TraceSummary | null;
  }>;
}>;

export type HabitAbilityResearchPresentation = PresentationBase & Readonly<{
  status: "ready" | "insufficient";
  stage: "select" | "score";
  resultStatus: string;
  reasonCodes: string[];
  baselineRmse?: number;
  enhancedRmse?: number;
  improvement?: number;
  improvementInterval95?: [number, number] | null;
  pairedTargets?: number;
  pairedParticipants?: number;
  lagDays?: number;
  windowDays?: number;
  interpretation?: string;
  associationOnly?: true;
  causalClaim?: false;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isResourceUsage(value: unknown): value is NativeResourceUsage {
  if (!isRecord(value)) return false;
  return (value.peakRssBytes === null || typeof value.peakRssBytes === "number") &&
    (value.cpuTimeSeconds === null || typeof value.cpuTimeSeconds === "number") &&
    ["windows-job-object", "linux-procfs", "unavailable"].includes(String(value.source));
}

function isTrace(value: unknown): value is NativeExecutionTrace {
  if (!isRecord(value) || !isResourceUsage(value.resourceUsage)) return false;
  return [
    "requestText", "requestHash", "responseText", "responseHash", "engineVersion",
    "engineSha256", "startedAt", "finishedAt"
  ].every((key) => typeof value[key] === "string") &&
    value.protocolVersion === 1 && value.schemaVersion === 2 &&
    value.requestHash === sha256Text(value.requestText as string) &&
    value.responseHash === sha256Text(value.responseText as string);
}

function parseEnvelope(value: unknown): HabitAbilityResearchEnvelope | null {
  if (!isRecord(value) || value.kind !== "habit_ability_research_result" ||
      value.formatVersion !== 1 || value.modelCode !== HABIT_ABILITY_MODEL_CODE ||
      value.mode !== HABIT_ABILITY_MODE || value.adoptionAllowed !== false ||
      typeof value.jobKey !== "string" || typeof value.modelVersion !== "string" ||
      typeof value.participantKey !== "string" || typeof value.habitId !== "string" ||
      !HABIT_ABILITY_CODES.includes(value.abilityCode as HabitAbilityCode) ||
      !["initiation", "execution", "practice_volume"].includes(String(value.habitIndicator)) ||
      typeof inputNumber(value.asOfMs) !== "number" ||
      typeof inputNumber(value.windowStartMs) !== "number" ||
      typeof inputNumber(value.windowEndMs) !== "number" ||
      (value.status !== "ready" && value.status !== "insufficient") ||
      typeof value.inputRevisionText !== "string" || typeof value.inputRevisionHash !== "string" ||
      value.inputRevision !== `sha256:${value.inputRevisionHash}` ||
      value.inputRevisionHash !== sha256Text(value.inputRevisionText) ||
      !isRecord(value.traces) || !isTrace(value.traces.select) ||
      !(value.traces.score === null || isTrace(value.traces.score)) ||
      !isRecord(value.calibration) || value.calibration.status !== "uncalibrated" ||
      value.calibration.scale !== "ordinal_0_4") return null;
  const selected = validateRunResult(value.select);
  if (!selected.ok || selected.value.stage !== "select" ||
      selected.value.modelCode !== HABIT_ABILITY_MODEL_CODE || selected.value.mode !== HABIT_ABILITY_MODE ||
      selected.value.jobKey !== value.jobKey || selected.value.inputRevision !== value.inputRevision ||
      selected.value.adoptionAllowed !== false) return null;
  let score: ReturnType<typeof validateRunResult> | null = null;
  if (value.score !== null) {
    score = validateRunResult(value.score);
    if (!score.ok || score.value.stage !== "score" || score.value.modelCode !== HABIT_ABILITY_MODEL_CODE ||
        score.value.mode !== HABIT_ABILITY_MODE || score.value.jobKey !== value.jobKey ||
        score.value.inputRevision !== value.inputRevision || score.value.adoptionAllowed !== false ||
        value.traces.score === null) return null;
  }
  if (score?.ok && score.value.status === "OK" &&
      (score.value.output.associationOnly !== true || score.value.output.causalClaim !== false)) return null;
  if (value.status === "ready" && (!score?.ok || score.value.status !== "OK")) return null;
  return value as unknown as HabitAbilityResearchEnvelope;
}

function inputNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function traceSummary(trace: NativeExecutionTrace): TraceSummary {
  return {
    requestHash: trace.requestHash,
    responseHash: trace.responseHash,
    engineVersion: trace.engineVersion,
    engineSha256: trace.engineSha256,
    protocolVersion: trace.protocolVersion,
    schemaVersion: trace.schemaVersion,
    startedAt: trace.startedAt,
    finishedAt: trace.finishedAt,
    resourceUsage: trace.resourceUsage
  };
}

function finiteMetric(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("RESEARCH_RESULT_INVALID");
  return value;
}

function integerMetric(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("RESEARCH_RESULT_INVALID");
  }
  return value;
}

/** Public read DTO: numeric results and summaries only, never exact IPC frames. */
export function presentHabitAbilityResearchEnvelope(
  outcome: HabitAbilityResearchEnvelope
): HabitAbilityResearchPresentation {
  const primary = outcome.score ?? outcome.select;
  const base: PresentationBase = {
    modelCode: outcome.modelCode,
    modelVersion: outcome.modelVersion,
    mode: outcome.mode,
    adoptionAllowed: false,
    habitId: outcome.habitId,
    abilityCode: outcome.abilityCode,
    habitIndicator: outcome.habitIndicator,
    asOfMs: outcome.asOfMs,
    inputRevision: outcome.inputRevision,
    inputRevisionHash: outcome.inputRevisionHash,
    configHash: outcome.configHash,
    calibration: outcome.calibration,
    trace: {
      primary: outcome.score ? "score" : "select",
      select: traceSummary(outcome.traces.select),
      score: outcome.traces.score ? traceSummary(outcome.traces.score) : null
    }
  };
  if (outcome.status === "insufficient" || !outcome.score || outcome.score.status !== "OK") {
    return {
      ...base,
      status: "insufficient",
      stage: primary.stage as "select" | "score",
      resultStatus: primary.status,
      reasonCodes: [...primary.reasonCodes]
    };
  }
  const output = outcome.score.output;
  const baseline = output.baselineMetrics;
  const enhanced = output.enhancedMetrics;
  if (!isRecord(baseline) || !isRecord(enhanced) || output.associationOnly !== true ||
      output.causalClaim !== false) throw new Error("RESEARCH_RESULT_INVALID");
  const rawInterval = output.improvementInterval95;
  const interval = rawInterval === null ? null :
    Array.isArray(rawInterval) && rawInterval.length === 2
      ? [finiteMetric(rawInterval[0]), finiteMetric(rawInterval[1])] as [number, number]
      : (() => { throw new Error("RESEARCH_RESULT_INVALID"); })();
  return {
    ...base,
    status: "ready",
    stage: "score",
    resultStatus: "OK",
    reasonCodes: [...outcome.score.reasonCodes],
    baselineRmse: finiteMetric(baseline.rmse),
    enhancedRmse: finiteMetric(enhanced.rmse),
    improvement: finiteMetric(output.improvement),
    improvementInterval95: interval,
    pairedTargets: integerMetric(output.pairedTargets),
    pairedParticipants: integerMetric(output.pairedParticipants),
    lagDays: integerMetric(output.lagDays),
    windowDays: integerMetric(output.windowDays),
    interpretation: typeof output.interpretation === "string" ? output.interpretation : "unknown",
    associationOnly: true,
    causalClaim: false
  };
}

/** Latest matching persisted result; all predicates are owner-scoped. */
export async function readLatestHabitAbilityResearch(
  db: Pick<PrismaClient, "modelFitJob">,
  input: HabitAbilityReadInput
): Promise<HabitAbilityResearchPresentation | { status: "pending" } | {
  status: "failed";
  jobStatus: "FAILED" | "CANCELLED" | "SKIPPED";
  lastError: string | null;
} | {
  status: "insufficient";
  reason: "no_result" | "no_matching_result";
}> {
  const inputRevisionHash = input.inputRevision?.replace(/^sha256:/u, "");
  const rows = await db.modelFitJob.findMany({
    where: {
      userId: input.userId,
      status: "DONE",
      subjectType: "habit",
      ...(input.habitId ? { subjectId: input.habitId } : {}),
      modelCode: HABIT_ABILITY_MODEL_CODE,
      jobType: HABIT_ABILITY_JOB_TYPE,
      ...(inputRevisionHash ? { evidenceRevisionHash: inputRevisionHash } : {})
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    take: 50,
    select: { id: true, subjectId: true, result: true }
  });
  for (const row of rows) {
    const outcome = parseEnvelope(row.result);
    if (!outcome || outcome.participantKey !== input.userId || outcome.habitId !== row.subjectId ||
        (input.habitId !== undefined && outcome.habitId !== input.habitId) ||
        (input.abilityCode !== undefined && outcome.abilityCode !== input.abilityCode)) continue;
    return presentHabitAbilityResearchEnvelope(outcome);
  }
  const pending = await db.modelFitJob.findFirst({
    where: {
      userId: input.userId,
      status: { in: ["PENDING", "CLAIMED"] },
      subjectType: "habit",
      ...(input.habitId ? { subjectId: input.habitId } : {}),
      modelCode: HABIT_ABILITY_MODEL_CODE,
      jobType: HABIT_ABILITY_JOB_TYPE
    },
    select: { id: true }
  });
  if (pending) return { status: "pending" };
  const failed = await db.modelFitJob.findFirst({
    where: {
      userId: input.userId,
      status: { in: ["FAILED", "CANCELLED", "SKIPPED"] },
      subjectType: "habit",
      ...(input.habitId ? { subjectId: input.habitId } : {}),
      modelCode: HABIT_ABILITY_MODEL_CODE,
      jobType: HABIT_ABILITY_JOB_TYPE,
      ...(inputRevisionHash ? { evidenceRevisionHash: inputRevisionHash } : {}),
      ...(input.abilityCode ? {
        inputPayload: { path: ["abilityCode"], equals: input.abilityCode }
      } : {})
    },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
    select: { status: true, lastError: true }
  });
  if (failed && ["FAILED", "CANCELLED", "SKIPPED"].includes(failed.status)) {
    return {
      status: "failed",
      jobStatus: failed.status as "FAILED" | "CANCELLED" | "SKIPPED",
      lastError: failed.lastError
    };
  }
  return {
    status: "insufficient",
    reason: input.inputRevision ? "no_matching_result" : "no_result"
  };
}
