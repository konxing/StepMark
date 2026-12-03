import type { AbilityStateParameters } from "@stepmark/core";
import type {
  DescribeResult,
  EvidenceDto,
  ResearchPayload,
  RunResult
} from "@stepmark/core/ai-native";
import type { PrismaClient } from "@/generated/prisma/client";
import { QUANT_MODELS } from "./quant-models";
import type { FitJobFence } from "./habit-model-fit-service";
import type { NativeExecutionControl, NativeExecutionTrace } from "./native/native-compute-port";
import type { RustResearchAdapter } from "./native/rust-research-adapter";
import {
  MEASUREMENT_MIN_INDEPENDENT_TASKS,
  readAbilityEvidenceSnapshot,
  type AbilityEvidenceSnapshot
} from "./research/ability-research-repository";
import {
  executableResearchCapabilities,
  requiredCapabilityForJob,
  type AbilityResearchJobType,
  type ResearchPlanInput
} from "./research/research-capabilities";
import {
  resolveResearchPlan,
  type ResearchPlanner
} from "./research/research-planner";

export {
  parseTaskCalibration,
  type TaskCalibrationInfo
} from "./research/ability-research-repository";
export type AbilityCalibrationStatus = "calibrated" | "mixed_scales" | "uncalibrated";

export type AbilityResearchRuntime = Readonly<{
  native: Pick<RustResearchAdapter, "describe" | "run">;
  control: NativeExecutionControl;
  planner?: ResearchPlanner;
}>;

export type AbilityResearchInput = Readonly<{
  userId: string;
  abilityCode: string;
  jobType?: string;
  modelCode?: string;
  jobId?: string;
  asOfMs?: number;
  expectedDecisionEvidenceRevision?: string;
}>;

/** Strict structured outcome consumed by the fenced queue persistence layer. */
export type NativeResearchOutcome = Readonly<{
  kind: "native_research_outcome";
  result: RunResult;
  trace: NativeExecutionTrace;
  inputRevisionText: string;
  modelVersion: string;
}>;

type AbilityResearchDb = Pick<PrismaClient, "workEvidence" | "task">;
type ResearchConfig = AbilityStateParameters & { qCandidates?: number[] };

function jobTypeFor(input: AbilityResearchInput): AbilityResearchJobType {
  if (input.jobType === "ability_measurement" || input.abilityCode === "all") {
    return "ability_measurement";
  }
  return "ability_research";
}

function seedFromRevision(revision: string): number {
  const hexadecimal = revision.replace(/^sha256:/u, "").slice(0, 8);
  const parsed = Number.parseInt(hexadecimal, 16);
  return Number.isFinite(parsed) ? parsed & 0x7fffffff : 20261130;
}

function buildVolatilityInput(
  snapshot: AbilityEvidenceSnapshot,
  abilityCode: string
): Record<string, unknown> {
  const series = snapshot.abilities.find((ability) => ability.abilityCode === abilityCode);
  if (!series) throw new Error("RESEARCH_JOB_MISMATCH");
  const definition = QUANT_MODELS.find((model) => model.code === "ability-dynamic-irt-v1");
  if (!definition) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const config = definition.config as unknown as ResearchConfig;
  const taskById = new Map(snapshot.tasks.map((task) => [task.taskId, task]));
  const groups = new Map<
    string,
    { taskId: string; calibration: NonNullable<(typeof snapshot.tasks)[number]["calibration"]>; rows: EvidenceDto[] }
  >();
  for (const row of series.evidence) {
    const task = row.taskId ? taskById.get(row.taskId) : undefined;
    const calibration = task?.calibration;
    if (
      !task ||
      !calibration ||
      !row.taskId ||
      row.occurredAtMs < calibration.effectiveFromMs
    ) {
      continue;
    }
    const key = `${row.taskId}:${calibration.rubricVersion}:${calibration.version}`;
    const group = groups.get(key) ?? {
      taskId: row.taskId,
      calibration,
      rows: [] as EvidenceDto[]
    };
    group.rows.push(row);
    groups.set(key, group);
  }
  const ranked = [...groups.entries()].sort(
    ([aKey, a], [bKey, b]) => b.rows.length - a.rows.length || aKey.localeCompare(bKey)
  );
  const chosen = ranked[0]?.[1];
  const parameters: AbilityStateParameters = {
    q: config.q,
    discrimination: config.discrimination,
    thresholds: config.thresholds,
    calibrated: chosen !== undefined
  };
  const input: Record<string, unknown> = {
    participantKey: "owner",
    seriesKey: series.seriesKey,
    observations: chosen?.rows ?? series.evidence,
    parameters,
    qCandidates: config.qCandidates ?? [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16]
  };
  if (chosen) {
    input.calibration = {
      scaleVersion: `${chosen.calibration.rubricVersion}:ordinal_0_4`,
      calibrationVersion: chosen.calibration.version,
      effectiveFromMs: chosen.calibration.effectiveFromMs,
      status: "active"
    };
  }
  return input;
}

function buildResearchInput(
  snapshot: AbilityEvidenceSnapshot,
  mode: "volatility" | "measurement",
  abilityCode: string
): Record<string, unknown> {
  if (mode === "measurement") {
    return { abilities: snapshot.abilities, minimumIndependentTasks: MEASUREMENT_MIN_INDEPENDENT_TASKS };
  }
  return buildVolatilityInput(snapshot, abilityCode);
}

/**
 * Execute one registered B06 job through the real Rust adapter. No result is
 * written here: the queue commits it with its attempt-scoped lease fence.
 */
export async function runAbilityVolatilityResearch(
  db: AbilityResearchDb,
  input: AbilityResearchInput,
  runtime: AbilityResearchRuntime,
  _fence?: FitJobFence
): Promise<NativeResearchOutcome> {
  if (!runtime?.native || !runtime.control) throw new Error("RESEARCH_NATIVE_UNAVAILABLE");
  const asOfMs = input.asOfMs ?? Date.now();
  const jobType = jobTypeFor(input);
  const localModelCode = input.modelCode ?? "ability-dynamic-irt-v1";
  const registered = requiredCapabilityForJob({
    jobType,
    modelCode: localModelCode,
    abilityCode: input.abilityCode
  });
  const snapshot = await readAbilityEvidenceSnapshot(db, { userId: input.userId, asOfMs });
  if (input.expectedDecisionEvidenceRevision !== undefined &&
      snapshot.evidenceRevisionHash !== input.expectedDecisionEvidenceRevision) {
    throw new Error("ASSISTANT_RESEARCH_STALE");
  }

  // Describe is an actual process call. A registry entry alone is insufficient.
  const described: DescribeResult = await runtime.native.describe();
  const capabilities = executableResearchCapabilities(described);
  const plannerInput: ResearchPlanInput = {
    jobType,
    modelCode: localModelCode,
    abilityCode: input.abilityCode,
    capabilities
  };
  const { plan } = await resolveResearchPlan(plannerInput, runtime.planner, runtime.control.signal);
  runtime.control.signal?.throwIfAborted();
  const request: ResearchPayload = {
    schemaVersion: 2,
    jobKey: input.jobId ?? `ability-${plan.mode}-${snapshot.evidenceRevisionHash.slice(0, 24)}`,
    modelCode: plan.modelCode,
    mode: plan.mode,
    stage: plan.stage,
    inputRevision: snapshot.inputRevision,
    asOfMs,
    seed: seedFromRevision(snapshot.inputRevision),
    budget: {
      maxObservations: 1000,
      maxCandidates: 16,
      maxIterations: 1000,
      maxThreads: runtime.control.maxThreads
    },
    dataOrigin: "authorized_product_sample",
    input: buildResearchInput(snapshot, plan.mode, input.abilityCode)
  };
  const executed = await runtime.native.run(request, runtime.control);
  if (
    executed.result.adoptionAllowed !== false ||
    executed.result.engineLanguage !== "rust" ||
    executed.result.protocolVersion !== 1 ||
    executed.result.schemaVersion !== 2
  ) {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  return {
    kind: "native_research_outcome",
    result: executed.result,
    trace: executed.trace,
    inputRevisionText: snapshot.inputRevisionText,
    modelVersion: `${plan.modelCode}@${registered.modelVersion}`
  };
}
