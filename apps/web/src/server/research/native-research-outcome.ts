import type { Prisma } from "@/generated/prisma/client";
import {
  validateRunResult,
  type DataOrigin,
  type ResearchPayload,
  type ResearchStage,
  type RunResult
} from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type {
  NativeExecutionControl,
  NativeExecutionTrace
} from "../native/native-compute-port";
import type { RustResearchAdapter } from "../native/rust-research-adapter";
import {
  ABILITY_CONTEXT_MODEL,
  LEARNING_DUAL_MODEL,
  HIERARCHICAL_HABIT_MODEL,
  INTERVENTION_RULE_MODEL,
  RESEARCH_JOB_DEFINITIONS,
  researchDefinitionForJob
} from "./research-job-definitions";
import { supportsResearchCapability } from "./research-capabilities";
import { parseHierarchicalHabitJob } from "./hierarchical-habit-input";
import { parseAbilityContextJob } from "./ability-context-input";
import { parseLearningDualJob } from "./learning-dual-input";
import { parseInterventionRuleJob } from "./intervention-rule-input";

export type ResearchNativeRuntime = Readonly<{
  native: Pick<RustResearchAdapter, "describe" | "run">;
  control: NativeExecutionControl;
}>;

export type ResearchExecutionPurpose =
  | "select"
  | "forecast"
  | "backtest"
  | "predict"
  | "score"
  | "decide"
  | "extraction_score";

export type NativeResearchExecution = Readonly<{
  purpose: ResearchExecutionPurpose;
  result: RunResult;
  trace: NativeExecutionTrace;
}>;

/** Serializable application outcome; every native stage retains its exact trace. */
export type NativeResearchBatchOutcome = Readonly<{
  kind: "native_research_batch";
  modelCode: string;
  modelVersion: string;
  mode: string;
  inputRevision: string;
  inputRevisionText: string;
  inputRevisionHash: string;
  adoptionAllowed: false;
  executions: readonly NativeResearchExecution[];
}>;

export type ResearchJobFence = Readonly<{
  jobId: string;
  leaseToken: string;
  attempt: number;
  requestedRevision: number;
}>;

type PersistenceDb = Pick<Prisma.TransactionClient, "modelFitJob">;

function invalidOutcome(): never {
  throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function researchSeed(inputRevision: string): number {
  const parsed = Number.parseInt(inputRevision.replace(/^sha256:/u, "").slice(0, 8), 16);
  return Number.isFinite(parsed) ? parsed & 0x7fffffff : 20261201;
}

/** The application accepts only a mode/stage actually advertised by this binary. */
export async function requireResearchCapability(
  runtime: ResearchNativeRuntime,
  expected: { modelCode: string; mode: string; stages: readonly ResearchStage[] }
): Promise<string> {
  if (!runtime?.native || !runtime.control) throw new Error("RESEARCH_NATIVE_UNAVAILABLE");
  const described = await runtime.native.describe();
  const registered = RESEARCH_JOB_DEFINITIONS.find((job) => job.code === expected.modelCode && job.mode === expected.mode);
  if (!registered || !supportsResearchCapability(described, { ...expected, modelVersion: registered.version })) {
    throw new Error("RESEARCH_CAPABILITY_UNAVAILABLE");
  }
  return registered.version;
}

export async function executeResearchStage(
  runtime: ResearchNativeRuntime,
  input: Readonly<{
    purpose: ResearchExecutionPurpose;
    jobId: string;
    modelCode: string;
    mode: string;
    stage: ResearchStage;
    inputRevision: string;
    asOfMs: number;
    dataOrigin: DataOrigin;
    input: Record<string, unknown>;
    lockedFrom?: NativeExecutionTrace;
  }>
): Promise<NativeResearchExecution> {
  const request: ResearchPayload = {
    schemaVersion: 2,
    jobKey: input.jobId,
    modelCode: input.modelCode,
    mode: input.mode,
    stage: input.stage,
    inputRevision: input.inputRevision,
    asOfMs: input.asOfMs,
    seed: researchSeed(input.inputRevision),
    budget: {
      maxObservations: 1000,
      maxCandidates: 16,
      maxIterations: 1000,
      maxThreads: runtime.control.maxThreads
    },
    dataOrigin: input.dataOrigin,
    input: input.input
  };
  const executed = await runtime.native.run(request, runtime.control, input.lockedFrom);
  if (
    executed.result.adoptionAllowed !== false ||
    executed.result.engineLanguage !== "rust" ||
    executed.result.protocolVersion !== 1 ||
    executed.result.schemaVersion !== 2
  ) {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  return { purpose: input.purpose, result: executed.result, trace: executed.trace };
}

function validateExecution(
  execution: NativeResearchExecution,
  outcome: NativeResearchBatchOutcome
): void {
  const executionRecord = record(execution);
  if (!executionRecord ||
      Object.keys(executionRecord).sort().join(",") !== "purpose,result,trace") {
    invalidOutcome();
  }
  const validated = validateRunResult(execution.result);
  if (!validated.ok) invalidOutcome();
  const result = validated.value;
  const trace = execution.trace;
  if (
    result.modelCode !== outcome.modelCode ||
    result.mode !== outcome.mode ||
    result.inputRevision !== outcome.inputRevision ||
    result.adoptionAllowed !== false ||
    !trace ||
    trace.protocolVersion !== 1 ||
    trace.schemaVersion !== 2 ||
    trace.requestHash !== sha256Text(trace.requestText) ||
    trace.responseHash !== sha256Text(trace.responseText) ||
    trace.engineVersion !== result.engineVersion ||
    !/^[0-9a-f]{64}$/u.test(trace.engineSha256)
  ) {
    invalidOutcome();
  }
  try {
    const request = record(JSON.parse(trace.requestText));
    const response = record(JSON.parse(trace.responseText));
    const payload = record(request?.payload);
    if (
      !request ||
      request.protocolVersion !== 1 ||
      request.op !== "run" ||
      !response ||
      response.protocolVersion !== 1 ||
      response.op !== "run" ||
      response.ok !== true ||
      response.requestId !== request.requestId ||
      !payload ||
      payload.jobKey !== result.jobKey ||
      payload.modelCode !== result.modelCode ||
      payload.mode !== result.mode ||
      payload.stage !== result.stage ||
      payload.inputRevision !== result.inputRevision ||
      canonicalJsonText(response.result) !== canonicalJsonText(result)
    ) {
      invalidOutcome();
    }
  } catch (error) {
    if (error instanceof Error && error.message === "NATIVE_RESEARCH_OUTCOME_INVALID") throw error;
    invalidOutcome();
  }
}

/**
 * Commits one already computed outcome. The conditional UPDATE is the complete
 * transaction: a stale owner/job/lease/attempt/revision performs zero writes.
 */
export type NativeResearchPersistenceInput = Readonly<{
  userId: string;
  subjectType: string;
  subjectId: string;
  jobType: string;
  fence: ResearchJobFence;
  inputPayload?: unknown;
}>;

export type NativeResearchPersistence = Readonly<{
  where: Prisma.ModelFitJobWhereInput;
  data: Prisma.ModelFitJobUpdateManyMutationInput;
}>;

function validateUtilityProposal(
  outcome: NativeResearchBatchOutcome,
  proposal: unknown
): void {
  const decided = outcome.executions.find((execution) =>
    execution.purpose === "decide" && execution.result.stage === "decide"
  );
  if (!decided) invalidOutcome();
  const decision = decided.result.output.decision;
  if (proposal === null) {
    if (decision !== "no_action") invalidOutcome();
    return;
  }
  const value = record(proposal);
  if (!value || Object.keys(value).sort().join(",") !==
      "adoptionAllowed,followUp,inputRevision,modelCode,questionKey") invalidOutcome();
  if (
    decision !== "ask" ||
    value.modelCode !== "evidence-utility-v1" ||
    value.adoptionAllowed !== false ||
    value.inputRevision !== outcome.inputRevision ||
    typeof value.questionKey !== "string" ||
    value.questionKey !== decided.result.output.questionKey ||
    typeof value.followUp !== "string" ||
    value.followUp.trim().length === 0 ||
    value.followUp.length > 300
  ) invalidOutcome();
  // questionTextByKey deliberately is not sent to the numerical Rust stage.
  // The owner/read projection re-checks this text against strict inputPayload.
}

/** Validate the same exact native batch on persistence and on dependent reads. */
export function validateNativeResearchBatch(
  input: NativeResearchPersistenceInput,
  rawOutcome: unknown
) {
  const outcomeRecord = record(rawOutcome);
  if (!outcomeRecord) invalidOutcome();
  const definition = RESEARCH_JOB_DEFINITIONS.find((candidate) =>
    candidate.jobType === input.jobType && candidate.persistence === "native_research_batch"
  );
  if (!definition || researchDefinitionForJob({
    jobType: input.jobType,
    modelCode: definition.jobModelCode,
    subjectType: input.subjectType,
    subjectId: input.subjectId
  }) !== definition) invalidOutcome();
  const expectedKeys = [
    "kind", "modelCode", "modelVersion", "mode", "inputRevision", "inputRevisionText",
    "inputRevisionHash", "adoptionAllowed", "executions",
    ...(definition.jobType === "evidence_utility" ? ["followUpProposal"] : [])
  ].sort();
  if (Object.keys(outcomeRecord).sort().join(",") !== expectedKeys.join(",")) invalidOutcome();
  const outcome = rawOutcome as NativeResearchBatchOutcome;
  if (
    outcome.kind !== "native_research_batch" ||
    outcome.modelCode !== definition.code ||
    outcome.modelVersion !== definition.version ||
    outcome.mode !== definition.mode ||
    outcome.adoptionAllowed !== false ||
    !Array.isArray(outcome.executions) ||
    outcome.executions.length === 0 ||
    typeof outcome.inputRevisionText !== "string" ||
    outcome.inputRevisionHash !== sha256Text(outcome.inputRevisionText) ||
    outcome.inputRevision !== `sha256:${outcome.inputRevisionHash}` ||
    outcome.executions.some((execution) =>
      !record(execution) || !record(execution.result) ||
      execution.result.jobKey !== input.fence.jobId ||
      !definition.stages.includes(execution.result.stage)
    ) ||
    !Number.isSafeInteger(input.fence.attempt) ||
    input.fence.attempt < 1 ||
    !Number.isSafeInteger(input.fence.requestedRevision) ||
    input.fence.requestedRevision < 0
  ) invalidOutcome();
  const first = outcome.executions[0]!;
  if (definition.jobType === "evidence_utility") {
    if (first.result.stage !== "decide") invalidOutcome();
    validateUtilityProposal(outcome, outcomeRecord.followUpProposal);
  } else if (definition.jobType === HIERARCHICAL_HABIT_MODEL.jobType) {
    const job = parseHierarchicalHabitJob(input.inputPayload);
    const later = outcome.executions[1];
    if (job.stage === "score") {
      if (outcome.executions.length !== 1 || first.purpose !== "score" || first.result.stage !== "score") invalidOutcome();
    } else if (
      first.purpose !== "select" || first.result.stage !== "select" || outcome.executions.length > 2 ||
      (later && (
        later.purpose !== "forecast" || later.result.stage !== "predict" || first.result.status !== "OK" ||
        typeof first.result.output.configHash !== "string" ||
        !/^[0-9a-f]{64}$/u.test(first.result.output.configHash) ||
        first.result.output.configHash !== later.result.output.configHash ||
        first.trace.engineSha256 !== later.trace.engineSha256
      ))
    ) invalidOutcome();
  } else if (definition.jobType === ABILITY_CONTEXT_MODEL.jobType) {
    const job = parseAbilityContextJob(input.inputPayload);
    const later = outcome.executions[1];
    if (job.stage === "score") {
      if (outcome.executions.length !== 1 || first.purpose !== "score" || first.result.stage !== "score") invalidOutcome();
    } else if (
      first.purpose !== "select" || first.result.stage !== "select" || outcome.executions.length > 2 ||
      (later && (
        later.purpose !== "forecast" || later.result.stage !== "predict" || first.result.status !== "OK" ||
        first.trace.engineSha256 !== later.trace.engineSha256 ||
        (later.result.status === "OK" && (
          typeof first.result.output.configHash !== "string" ||
          !/^[0-9a-f]{64}$/u.test(first.result.output.configHash) ||
          first.result.output.configHash !== later.result.output.configHash
        ))
      ))
    ) invalidOutcome();
  } else if (definition.jobType === LEARNING_DUAL_MODEL.jobType) {
    const job = parseLearningDualJob(input.inputPayload);
    const later = outcome.executions[1];
    if (job.stage === "score") {
      if (outcome.executions.length !== 1 || first.purpose !== "score" || first.result.stage !== "score") {
        invalidOutcome();
      }
    } else if (
      first.purpose !== "select" || first.result.stage !== "select" || outcome.executions.length > 2 ||
      (later && (
        later.purpose !== "forecast" || later.result.stage !== "predict" ||
        (first.result.status !== "OK" && first.result.status !== "INSUFFICIENT") ||
        first.trace.engineSha256 !== later.trace.engineSha256 ||
        first.trace.engineVersion !== later.trace.engineVersion ||
        typeof first.result.output.configHash !== "string" ||
        !/^[0-9a-f]{64}$/u.test(first.result.output.configHash) ||
        first.result.output.configHash !== later.result.output.configHash ||
        (later.result.status !== "OK" && later.result.status !== "INSUFFICIENT") ||
        (later.result.status === "INSUFFICIENT" && (
          job.target.transfer !== true ||
          !later.result.reasonCodes.includes("NO_INDEPENDENT_TRANSFER_EVIDENCE")
        ))
      ))
    ) invalidOutcome();
  } else if (definition.jobType === INTERVENTION_RULE_MODEL.jobType) {
    const job = parseInterventionRuleJob(input.inputPayload);
    if (
      outcome.executions.length !== 1 ||
      first.purpose !== job.stage ||
      first.result.stage !== job.stage
    ) invalidOutcome();
  } else if (first.purpose !== "select" || first.result.stage !== "select") {
    invalidOutcome();
  }
  for (const execution of outcome.executions) validateExecution(execution, outcome);
  return { outcome, definition, first };
}

/** Build the sole fenced write for the validated batch. */
export function prepareNativeResearchOutcomePersistence(
  input: NativeResearchPersistenceInput,
  rawOutcome: unknown
): NativeResearchPersistence {
  const { outcome, definition, first } = validateNativeResearchBatch(input, rawOutcome);
  return {
    where: {
      id: input.fence.jobId,
      userId: input.userId,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      modelCode: definition.jobModelCode,
      jobType: input.jobType,
      status: "CLAIMED",
      leaseToken: input.fence.leaseToken,
      attempts: input.fence.attempt,
      requestedRevision: input.fence.requestedRevision,
      cancelRequestedAt: null
    },
    data: {
      status: "DONE",
      claimExpiresAt: null,
      leaseToken: null,
      notBefore: null,
      lastError: null,
      result: outcome as unknown as Prisma.InputJsonValue,
      requestText: first.trace.requestText,
      responseText: first.trace.responseText,
      requestHash: first.trace.requestHash,
      responseHash: first.trace.responseHash,
      evidenceRevisionHash: outcome.inputRevisionHash,
      inputRevisionText: outcome.inputRevisionText,
      modelVersion: `${outcome.modelCode}@${outcome.modelVersion}`,
      parameterVersion: null,
      engineVersion: first.trace.engineVersion,
      engineSha256: first.trace.engineSha256,
      protocolVersion: 1,
      schemaVersion: 2
    }
  };
}

export async function persistNativeResearchOutcome(
  db: PersistenceDb,
  input: NativeResearchPersistenceInput,
  outcome: NativeResearchBatchOutcome
): Promise<Readonly<{ persisted: boolean }>> {
  const prepared = prepareNativeResearchOutcomePersistence(input, outcome);
  const updated = await db.modelFitJob.updateMany(prepared);
  return { persisted: updated.count === 1 };
}
