import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@/generated/prisma/client";
import { type HabitStateObservation, type HabitStateParameters } from "@stepmark/core";
import { validateRunResult } from "@stepmark/core/ai-native";
import type { NativeResearchOutcome } from "./ability-research-service";
import {
  prepareNativeResearchOutcomePersistence,
  type NativeResearchBatchOutcome
} from "./research/native-research-outcome";
import { prepareHabitAbilityResearchPersistence } from "./research/habit-ability-research-service";
import { canonicalJsonText, sha256Text } from "./evidence-trace";
import {
  isAbilityCode,
  requiredCapabilityForJob
} from "./research/research-capabilities";
import {
  ABILITY_CONTEXT_MODEL,
  LEARNING_DUAL_MODEL,
  HIERARCHICAL_HABIT_MODEL,
  INTERVENTION_RULE_MODEL,
  RESEARCH_ABILITY_CODES,
  RESEARCH_JOB_DEFINITIONS,
  researchDefinitionForJob,
  type ResearchJobDefinition,
  type ResearchJobType
} from "./research/research-job-definitions";
import {
  parseEvidenceUtilityInputPayload,
  parseHabitAbilityInputPayload,
  parseVersionedResearchInputPayload,
  type AssistantResearchGrant,
  type EvidenceUtilityInputPayload
} from "./research/research-job-input";
import { parseHierarchicalHabitJob, type HierarchicalHabitJob } from "./research/hierarchical-habit-input";
import { HierarchicalHabitUnavailable } from "./research/hierarchical-habit-repository";
import { parseAbilityContextJob, type AbilityContextJob } from "./research/ability-context-input";
import { AbilityContextUnavailable } from "./research/ability-context-repository";
import { parseLearningDualJob, type LearningDualJob } from "./research/learning-dual-input";
import { LearningDualUnavailable } from "./research/learning-dual-repository";
import {
  parseInterventionRuleJob,
  type InterventionRuleJob
} from "./research/intervention-rule-input";
import { InterventionRuleUnavailable } from "./research/intervention-rule-repository";
import { commitInterventionRuleJob } from "./research/intervention-rule-worker";
import {
  runHabitModelFit,
  type FitJobFence,
  type HabitFitRuntime,
  type HabitModelFitResult
} from "./habit-model-fit-service";
import { proposeHabitModelAdaptation } from "./habit-model-fit-ai";
import { assistantResearchOwnerWhere, isAssistantResearchAuthorized } from "./research/assistant-research-authorization";
import { readPersonalModelAiConsent, resolveExecutionAiAllowed } from "./personal-model-ai-consent";
import { executableFitterCodes, HABIT_FITTER_CODE } from "./model-engines";
import { prepareHabitModelFit } from "./habit-fit-engine";
import { QUANT_MODELS } from "./quant-models";
import { loadHabitStateObservations } from "./quant-snapshots";
import { ModelFitQueueFullError, withModelFitQueueBudget, type ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { readWorkerConfig } from "./model-fit-worker-config";
export { ModelFitQueueFullError } from "./model-fit-queue-budget";

export const HABIT_MODEL_CODE = HABIT_FITTER_CODE;
const CLAIM_LEASE_MS = 10 * 60 * 1000;
const DAILY_FIT_LIMIT = 2;
const RETRY_BASE_MS = 30_000;
const RETRY_MAX_MS = 10 * 60 * 1000;
const HABIT_MODEL_CODES = executableFitterCodes("habit");
const MIN_DRIFT_DAYS = 8;
/** Predeclared margin (nats) by which the incumbent must trail the naive baseline. */
const DRIFT_LOG_LOSS_MARGIN = 0.05;

export type FitRequestSource =
  | "new_evidence" | "correction" | "ai_request" | "error_drift" | "assistant_decision"
  | "hierarchical_request" | "ability_context_request" | "learning_dual_request"
  | "intervention_request";
export type FitRunner = (
  db: PrismaClient,
  input: { userId: string; habitId: string },
  fence?: FitJobFence
) => Promise<HabitModelFitResult>;
export type ResearchJobInput = {
  userId: string;
  subjectType: string;
  subjectId: string;
  /** Transitional alias consumed by the existing B06 service. */
  abilityCode: string;
  jobType: string;
  modelCode: string;
  jobId: string;
  asOfMs: number;
  requestedRevision: number;
  inputPayload: unknown;
  requestSource?: string;
};
export type AbilityResearchJobInput = ResearchJobInput;
export type ResearchRunner = (
  db: PrismaClient,
  input: ResearchJobInput,
  fence: FitJobFence
) => Promise<unknown>;

const PERSONAL_FIT_JOB_TYPES = ["habit_fit", "fit"] as const;
function isPersonalFitJob(candidate: {
  subjectType: string;
  jobType: string;
  modelCode: string;
}): boolean {
  return candidate.subjectType === "habit" &&
    (PERSONAL_FIT_JOB_TYPES as readonly string[]).includes(candidate.jobType) &&
    candidate.modelCode === HABIT_MODEL_CODE;
}

function utcDayKey(at: Date) {
  return at.toISOString().slice(0, 10);
}

/**
 * One pending slot per habit, model family and UTC day. Every trigger source for
 * the same day merges into that job instead of queueing a duplicate per requestId.
 */
export function habitFitDedupeKey(input: { habitId: string; dayKey: string }) {
  return `habit:${input.habitId}:${HABIT_MODEL_CODE}:${input.dayKey}`.slice(0, 200);
}

type EnqueueDb = Pick<Prisma.TransactionClient, "habit"> & ModelFitQueueWriteDb;
type EnqueueHabitFitInput = {
  userId: string;
  habitId: string;
  source: FitRequestSource;
  scope: string;
  dayKey?: string;
  priority?: number;
  consentScope?: "persistent" | "one_shot" | null;
  maxQueueDepth?: number;
};

const atCapacity = { status: "SKIPPED", lastError: "MODEL_FIT_QUEUE_FULL" } as const;

const receiptSelection = {
  id: true,
  status: true,
  consentScope: true,
  requestedRevision: true
} as const;

/**
 * Cheap write-path check: only verify ownership and enqueue a de-duplicated job.
 * The expensive fit runs later in the bounded scheduled worker.
 */
export async function enqueueHabitFitCheck(
  db: EnqueueDb,
  input: EnqueueHabitFitInput
) {
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) return null;
  const maxDepth = input.maxQueueDepth === undefined
    ? readWorkerConfig().maxQueueDepth
    : Math.max(1, Math.trunc(input.maxQueueDepth));
  return withModelFitQueueBudget(db, maxDepth, (tx, full) => storeHabitFitEnqueue(tx, input, full));
}

async function storeHabitFitEnqueue(db: ModelFitQueueWriteDb, input: EnqueueHabitFitInput, full: boolean) {
  if (full && input.maxQueueDepth !== undefined) throw new ModelFitQueueFullError();
  const dedupeKey = habitFitDedupeKey({
    habitId: input.habitId,
    dayKey: input.dayKey ?? utcDayKey(new Date())
  });
  const created = await db.modelFitJob.createMany({
    skipDuplicates: true,
    data: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      modelCode: HABIT_MODEL_CODE,
      requestSource: input.source,
      jobType: "habit_fit",
      consentScope: input.consentScope ?? null,
      requestedRevision: 1,
      dedupeKey,
      priority: input.priority ?? 0,
      ...(full ? atCapacity : {})
    }
  });
  if (created.count === 1) {
    const stored = await db.modelFitJob.findFirst({
      where: { dedupeKey, userId: input.userId },
      select: receiptSelection
    });
    if (!stored) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    return {
      jobId: stored.id,
      status: stored.status,
      consentScope: stored.consentScope as "persistent" | "one_shot" | null,
      merged: false
    };
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await db.modelFitJob.findFirst({
      where: { dedupeKey, userId: input.userId },
      select: receiptSelection
    });
    if (!existing) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    const active = existing.status === "PENDING" || existing.status === "CLAIMED";
    const consentScope = input.consentScope ??
      (active && existing.consentScope === "persistent" ? "persistent" : null);
    const updated = await db.modelFitJob.updateMany({
      where: {
        id: existing.id,
        userId: input.userId,
        status: existing.status,
        requestedRevision: existing.requestedRevision
      },
      data: active
        ? {
            requestSource: input.source,
            consentScope,
            requestedRevision: { increment: 1 }
          }
        : {
            requestSource: input.source,
            status: "PENDING",
            consentScope,
            requestedRevision: { increment: 1 },
            attempts: 0,
            claimExpiresAt: null,
            leaseToken: null,
            notBefore: null,
            cancelRequestedAt: null,
            lastError: null,
            result: Prisma.DbNull,
            ...(full ? atCapacity : {})
          }
    });
    if (updated.count !== 1) continue;
    const stored = await db.modelFitJob.findFirst({
      where: { id: existing.id, userId: input.userId },
      select: receiptSelection
    });
    if (!stored) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    return {
      jobId: stored.id,
      status: stored.status,
      consentScope: stored.consentScope as "persistent" | "one_shot" | null,
      merged: true
    };
  }
  throw new Error("MODEL_FIT_ENQUEUE_CONFLICT");
}

export type DriftEvaluation = {
  drifted: boolean;
  scoredDays: number;
  incumbentLoss: number | null;
  naiveLoss: number | null;
};
type DriftEvaluator = (input: { userId: string; habitId: string }) => Promise<DriftEvaluation>;

/**
 * Prediction-error drift: the running parameters must trail the naive "last
 * value" baseline by a predeclared margin on at least eight recent holdout days.
 * New evidence alone is not drift.
 */
async function evaluateHabitPredictionDrift(
  db: PrismaClient,
  input: { userId: string; habitId: string },
  runtime?: HabitFitRuntime
): Promise<DriftEvaluation> {
  const definition = QUANT_MODELS.find((model) => model.code === HABIT_MODEL_CODE);
  if (!definition) return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const incumbent = definition.config as unknown as HabitStateParameters;
  const observations: HabitStateObservation[] = await loadHabitStateObservations(
    db,
    input.userId,
    input.habitId,
    500
  );
  const prepared = await prepareHabitModelFit(
    observations,
    incumbent,
    { incumbent, testedThrough: null },
    runtime?.native,
    runtime?.control
  );
  if (!prepared.canPropose)
    return { drifted: false, scoredDays: 0, incumbentLoss: null, naiveLoss: null };
  const result = await prepared.evaluate();
  const incumbentLoss = result.baselines.incumbent?.ordinalLogLoss ?? null;
  const naiveLoss = result.baselines.last?.ordinalLogLoss ?? null;
  const scoredDays = new Set(result.predictions.map((row) => Math.floor(row.atMs / 86_400_000)))
    .size;
  const drifted =
    scoredDays >= MIN_DRIFT_DAYS &&
    incumbentLoss !== null &&
    naiveLoss !== null &&
    incumbentLoss - naiveLoss >= DRIFT_LOG_LOSS_MARGIN;
  return { drifted, scoredDays, incumbentLoss, naiveLoss };
}

/**
 * Enqueue habits whose ACTIVE parameters lag newer evidence AND whose incumbent
 * predictions have drifted from a naive baseline. One job per habit per UTC day;
 * the fit itself re-checks sufficiency.
 */
export async function enqueueHabitDriftChecks(
  db: Pick<PrismaClient, "personalModelParameter" | "habitReflection" | "habit"> & ModelFitQueueWriteDb,
  options: { limit?: number; evaluateDrift?: DriftEvaluator; runtime?: HabitFitRuntime } = {}
) {
  const parameters = await db.personalModelParameter.findMany({
    where: {
      status: "ACTIVE",
      scopeType: "habit",
      modelVersion: { code: HABIT_MODEL_CODE }
    },
    orderBy: { fittedThrough: "asc" },
    take: options.limit ?? 50,
    select: { id: true, userId: true, scopeId: true, fittedThrough: true }
  });
  const evaluate =
    options.evaluateDrift ??
    ((input) => evaluateHabitPredictionDrift(db as unknown as PrismaClient, input, options.runtime));
  let queued = 0;
  for (const parameter of parameters) {
    const since = parameter.fittedThrough ?? new Date(0);
    const newer = await db.habitReflection.findFirst({
      where: { habitId: parameter.scopeId, createdAt: { gt: since } },
      select: { id: true }
    });
    if (!newer) continue;
    const drift = await evaluate({ userId: parameter.userId, habitId: parameter.scopeId });
    if (!drift.drifted) continue;
    const enqueued = await enqueueHabitFitCheck(db, {
      userId: parameter.userId,
      habitId: parameter.scopeId,
      source: "error_drift",
      scope: since.toISOString().slice(0, 10)
    });
    if (enqueued && enqueued.status !== "SKIPPED") queued++;
  }
  return queued;
}

const clearedResearchTrace = {
  claimExpiresAt: null,
  leaseToken: null,
  notBefore: null,
  cancelRequestedAt: null,
  lastError: null,
  result: Prisma.DbNull,
  requestText: null,
  responseText: null,
  requestHash: null,
  responseHash: null,
  evidenceRevisionHash: null,
  inputRevisionText: null,
  modelVersion: null,
  parameterVersion: null,
  engineVersion: null,
  engineSha256: null,
  protocolVersion: null,
  schemaVersion: null
} as const;

export type ResearchJobReceipt = Readonly<{
  jobId: string;
  status: string;
  merged: boolean;
  jobRevision: number;
  deduplicated?: true;
}>;

const researchReceiptSelection = {
  id: true,
  status: true,
  requestedRevision: true,
  jobType: true,
  modelCode: true,
  subjectType: true,
  subjectId: true,
  inputPayload: true
} as const;

type EnqueueRegisteredResearchInput = {
  userId: string;
  subjectId: string;
  source: FitRequestSource;
  dedupeKey: string;
  inputPayload: Prisma.InputJsonValue | typeof Prisma.DbNull;
  jobType: ResearchJobType;
  assistantDecision?: AssistantResearchGrant | undefined;
  immutable?: boolean;
};

/** Keep automatic evidence writes successful when the shared queue is full. */
async function enqueueRegisteredResearchJob(db: ModelFitQueueWriteDb, input: EnqueueRegisteredResearchInput) {
  return withModelFitQueueBudget(db, readWorkerConfig().maxQueueDepth, (tx, full) =>
    storeRegisteredResearchEnqueue(tx, input, full));
}

async function storeRegisteredResearchEnqueue(
  db: ModelFitQueueWriteDb,
  input: EnqueueRegisteredResearchInput,
  full: boolean
): Promise<ResearchJobReceipt> {
  const registered = RESEARCH_JOB_DEFINITIONS.find((candidate) => candidate.jobType === input.jobType);
  const definition = researchDefinitionForJob({
    jobType: input.jobType,
    modelCode: registered?.jobModelCode ?? "",
    subjectType: registered?.subjectType ?? "",
    subjectId: input.subjectId
  });
  if (!definition) throw new Error("RESEARCH_JOB_MISMATCH");
  if (full && input.assistantDecision) throw new ModelFitQueueFullError();
  const data = {
    userId: input.userId,
    subjectType: definition.subjectType,
    subjectId: input.subjectId,
    modelCode: definition.jobModelCode,
    requestSource: input.source,
    jobType: definition.jobType,
    dedupeKey: input.dedupeKey.slice(0, 200),
    inputPayload: input.inputPayload,
    requestedRevision: 1,
    ...(full ? atCapacity : {})
  };
  const created = await db.modelFitJob.createMany({ skipDuplicates: true, data });
  if (created.count === 1) {
    const stored = await db.modelFitJob.findFirst({
      where: { dedupeKey: data.dedupeKey, userId: input.userId },
      select: researchReceiptSelection
    });
    if (!stored) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    return { jobId: stored.id, status: stored.status, jobRevision: stored.requestedRevision, merged: false };
  }

  for (let attempt = 0; attempt < 8; attempt++) {
    const existing = await db.modelFitJob.findFirst({
      where: { dedupeKey: data.dedupeKey, userId: input.userId },
      select: researchReceiptSelection
    });
    if (!existing) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    if (
      existing.jobType !== definition.jobType ||
      existing.modelCode !== definition.jobModelCode ||
      existing.subjectType !== definition.subjectType ||
      existing.subjectId !== input.subjectId
    ) throw new Error("RESEARCH_JOB_MISMATCH");
    const active = existing.status === "PENDING" || existing.status === "CLAIMED";
    if (input.immutable || (input.assistantDecision && (active || (
      isRecord(existing.inputPayload) && isRecord(existing.inputPayload.assistantDecision) &&
      existing.inputPayload.assistantDecision.triggerRevision === input.assistantDecision.triggerRevision
    )))) {
      return {
        jobId: existing.id, status: existing.status, jobRevision: existing.requestedRevision,
        merged: true, deduplicated: true
      };
    }
    const updated = await db.modelFitJob.updateMany({
      where: {
        id: existing.id,
        userId: input.userId,
        subjectType: definition.subjectType,
        subjectId: input.subjectId,
        modelCode: definition.jobModelCode,
        jobType: definition.jobType,
        status: existing.status,
        requestedRevision: existing.requestedRevision
      },
      data: active
        ? {
            requestSource: input.source,
            inputPayload: input.inputPayload,
            requestedRevision: { increment: 1 },
            lastError: null
          }
        : {
            ...clearedResearchTrace,
            requestSource: input.source,
            inputPayload: input.inputPayload,
            status: "PENDING",
            requestedRevision: { increment: 1 },
            attempts: 0,
            ...(full ? atCapacity : {})
          }
    });
    if (updated.count !== 1) continue;
    const stored = await db.modelFitJob.findFirst({
      where: { id: existing.id, userId: input.userId },
      select: researchReceiptSelection
    });
    if (!stored) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    return { jobId: stored.id, status: stored.status, jobRevision: stored.requestedRevision, merged: true };
  }
  throw new Error("MODEL_FIT_ENQUEUE_CONFLICT");
}

type EnqueueHabitResearchDb = Pick<Prisma.TransactionClient, "habit"> & ModelFitQueueWriteDb;
async function ownedHabitForResearch(
  db: EnqueueHabitResearchDb,
  userId: string,
  habitId: string
): Promise<boolean> {
  return Boolean(await db.habit.findFirst({
    where: { id: habitId, userId, archivedAt: null },
    select: { id: true }
  }));
}

export async function enqueueDualHabitResearch(
  db: EnqueueHabitResearchDb,
  input: { userId: string; habitId: string; source?: FitRequestSource; assistantDecision?: AssistantResearchGrant }
): Promise<ResearchJobReceipt | null> {
  if (!await ownedHabitForResearch(db, input.userId, input.habitId)) return null;
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: input.habitId,
    source: input.assistantDecision ? "assistant_decision" : input.source ?? "new_evidence",
    dedupeKey: `research:${input.userId}:${input.habitId}:dual_habit_research`,
    inputPayload: parseVersionedResearchInputPayload({
      schemaVersion: 1, ...(input.assistantDecision ? { assistantDecision: input.assistantDecision } : {})
    }),
    assistantDecision: input.assistantDecision,
    jobType: "dual_habit_research"
  });
}

export async function enqueueHierarchicalHabitResearch(
  db: EnqueueHabitResearchDb,
  input: { userId: string; habitId: string; job: HierarchicalHabitJob }
): Promise<ResearchJobReceipt | null> {
  if (!await ownedHabitForResearch(db, input.userId, input.habitId)) return null;
  const job = parseHierarchicalHabitJob(input.job);
  const { authorizedAtMs: _authorizedAtMs, ...identity } = job;
  const fingerprint = job.stage === "forecast"
    ? sha256Text(canonicalJsonText({
      dimension: job.dimension, target: job.target, calibrationDigest: job.calibrationDigest, evidenceDigest: job.evidenceDigest
    }))
    : sha256Text(canonicalJsonText(identity));
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId, subjectId: input.habitId, source: "hierarchical_request",
    dedupeKey: `hierarchical:${input.userId}:${input.habitId}:${fingerprint}`,
    inputPayload: job, jobType: HIERARCHICAL_HABIT_MODEL.jobType, immutable: true
  });
}

export async function enqueueAbilityContextResearch(
  db: ModelFitQueueWriteDb,
  input: { userId: string; abilityCode: string; job: AbilityContextJob }
) {
  const job = parseAbilityContextJob(input.job);
  const { authorizedAtMs: _authorizedAtMs, ...identity } = job;
  const fingerprint = sha256Text(canonicalJsonText(identity));
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: input.abilityCode,
    source: "ability_context_request",
    dedupeKey: `ability-context:${input.userId}:${input.abilityCode}:${fingerprint}`,
    inputPayload: job,
    jobType: ABILITY_CONTEXT_MODEL.jobType,
    immutable: true
  });
}

export async function enqueueLearningDualResearch(
  db: ModelFitQueueWriteDb,
  input: { userId: string; seriesKey: string; job: LearningDualJob }
) {
  const job = parseLearningDualJob(input.job);
  const { authorizedAtMs: _authorizedAtMs, ...identity } = job;
  const fingerprint = sha256Text(canonicalJsonText(identity));
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: input.seriesKey,
    source: "learning_dual_request",
    dedupeKey: `learning-dual:${input.userId}:${input.seriesKey}:${fingerprint}`,
    inputPayload: job,
    jobType: LEARNING_DUAL_MODEL.jobType,
    immutable: true
  });
}

export async function enqueuePredictionFusionResearch(
  db: EnqueueHabitResearchDb,
  input: { userId: string; habitId: string; source?: FitRequestSource }
): Promise<ResearchJobReceipt | null> {
  if (!await ownedHabitForResearch(db, input.userId, input.habitId)) return null;
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: input.habitId,
    source: input.source ?? "new_evidence",
    dedupeKey: `research:${input.userId}:${input.habitId}:prediction_fusion`,
    inputPayload: parseVersionedResearchInputPayload({ schemaVersion: 1 }),
    jobType: "prediction_fusion"
  });
}

export async function enqueueHabitAbilityResearch(
  db: EnqueueHabitResearchDb,
  input: {
    userId: string;
    habitId: string;
    abilityCode: string;
    habitIndicator?: "initiation" | "execution" | "practice_volume";
    source?: FitRequestSource;
  }
): Promise<ResearchJobReceipt | null> {
  const inputPayload = parseHabitAbilityInputPayload({
    schemaVersion: 1,
    abilityCode: input.abilityCode,
    habitIndicator: input.habitIndicator ?? "practice_volume"
  });
  if (!await ownedHabitForResearch(db, input.userId, input.habitId)) return null;
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: input.habitId,
    source: input.source ?? "new_evidence",
    dedupeKey: `research:${input.userId}:${input.habitId}:habit_ability_research:${inputPayload.abilityCode}`,
    inputPayload,
    jobType: "habit_ability_research"
  });
}

/** Evidence writes refresh both habit studies and four independently fenced B10 series. */
export async function enqueueHabitEvidenceResearch(
  db: EnqueueHabitResearchDb,
  input: { userId: string; habitId: string; source?: FitRequestSource }
): Promise<ResearchJobReceipt[]> {
  const dual = await enqueueDualHabitResearch(db, input);
  if (!dual) return [];
  const receipts: ResearchJobReceipt[] = [dual];
  const fusion = await enqueuePredictionFusionResearch(db, input);
  if (!fusion) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
  receipts.push(fusion);
  for (const abilityCode of RESEARCH_ABILITY_CODES) {
    const receipt = await enqueueHabitAbilityResearch(db, { ...input, abilityCode });
    if (!receipt) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    receipts.push(receipt);
  }
  return receipts;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
export async function enqueueEvidenceUtilityResearch(
  db: ModelFitQueueWriteDb,
  input: {
    userId: string;
    requestId: string;
    input: Omit<EvidenceUtilityInputPayload, "schemaVersion">;
    source?: FitRequestSource;
  }
): Promise<ResearchJobReceipt> {
  if (!UUID.test(input.requestId)) throw new Error("RESEARCH_INPUT_INVALID");
  const inputPayload = parseEvidenceUtilityInputPayload({ schemaVersion: 1, ...input.input });
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId: "follow-up",
    source: input.source ?? "ai_request",
    dedupeKey: `research:${input.userId}:evidence_utility:${input.requestId}`,
    inputPayload,
    jobType: "evidence_utility"
  });
}

type EnqueueAbilityResearchInput = {
  userId: string;
  abilityCode: string;
  scope?: string;
  mode?: "volatility" | "measurement";
  source?: FitRequestSource;
  assistantDecision?: AssistantResearchGrant;
};

export async function enqueueAbilityResearchJob(
  db: ModelFitQueueWriteDb,
  input: EnqueueAbilityResearchInput
): Promise<ResearchJobReceipt | null> {
  const mode = input.mode ?? (input.abilityCode === "all" ? "measurement" : "volatility");
  const subjectId = mode === "measurement" ? "all" : input.abilityCode.slice(0, 80);
  if (mode === "volatility" && (!isAbilityCode(subjectId) || input.assistantDecision)) return null;
  if (mode === "measurement" && input.abilityCode !== "all") return null;
  const jobType = mode === "measurement" ? "ability_measurement" : "ability_research";
  return enqueueRegisteredResearchJob(db, {
    userId: input.userId,
    subjectId,
    source: input.assistantDecision ? "assistant_decision" : input.source ?? "ai_request",
    jobType,
    dedupeKey: `ability:${input.userId}:${mode}:${subjectId}`,
    inputPayload: input.assistantDecision
      ? parseVersionedResearchInputPayload({ schemaVersion: 1, assistantDecision: input.assistantDecision })
      : Prisma.DbNull,
    assistantDecision: input.assistantDecision
  });
}

/** Preserve the boolean receipt used by existing owner routes and schedulers. */
export async function enqueueAbilityResearchCheck(
  db: ModelFitQueueWriteDb,
  input: Omit<EnqueueAbilityResearchInput, "assistantDecision">
) {
  const receipt = await enqueueAbilityResearchJob(db, input);
  return Boolean(receipt && receipt.status !== "SKIPPED");
}

/** Evidence mutations always refresh measurement(all), plus affected volatility series. */
export async function enqueueAbilityEvidenceResearch(
  db: ModelFitQueueWriteDb,
  input: { userId: string; abilityCodes?: readonly string[]; source?: FitRequestSource }
) {
  await enqueueAbilityResearchCheck(db, {
    userId: input.userId,
    abilityCode: "all",
    mode: "measurement",
    source: input.source ?? "new_evidence"
  });
  for (const abilityCode of new Set(input.abilityCodes ?? [])) {
    if (!isAbilityCode(abilityCode)) continue;
    await enqueueAbilityResearchCheck(db, {
      userId: input.userId,
      abilityCode,
      mode: "volatility",
      source: input.source ?? "new_evidence"
    });
  }
}

/** Marks pending work for an owner as cancelled; a running job re-checks on commit. */
export async function cancelModelFitJobs(
  db: Pick<PrismaClient, "modelFitJob">,
  input: { userId: string; habitId?: string }
) {
  return db.modelFitJob.updateMany({
    where: {
      userId: input.userId,
      ...(input.habitId ? { subjectType: "habit", subjectId: input.habitId } : {}),
      status: { in: ["PENDING", "CLAIMED"] }
    },
    data: { cancelRequestedAt: new Date() }
  });
}

export type ProcessJobsSummary = {
  recovered: number;
  claimed: number;
  completed: number;
  failed: number;
  skipped: number;
};

function retryDelayMs(attempt: number) {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempt - 1));
}

/**
 * Bounds one attempt and propagates timeout/external cancellation to native
 * execution. Late work always has rejection handlers attached and cannot settle
 * this attempt twice or create an unhandled rejection.
 */
function withTimeout<T>(
  work: Promise<T>,
  timeoutMs: number,
  controller: AbortController,
  signal: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    let settled = false;
    const onAbort = () => {
      const reason: unknown = signal.reason;
      settle(reject, reason instanceof Error ? reason : new Error("JOB_ABORTED"));
    };
    const settle = (complete: (value: any) => void, value: any) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      complete(value);
    };
    work.then(
      (value) => settle(resolve, value),
      (error: unknown) => settle(reject, error)
    );
    if (signal.aborted) onAbort();
    else {
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => controller.abort(new Error("FIT_TIMEOUT")), timeoutMs);
    }
  });
}

async function waitForCancelledWork(work: Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true, () => true),
      new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), 5_000); })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort();
  return actual.length === keys.length && actual.every((key, index) => key === [...keys].sort()[index]);
}

function isNativeExecutionTrace(value: unknown): value is NativeResearchOutcome["trace"] {
  if (!isRecord(value)) return false;
  const required = [
    "requestText", "requestHash", "responseText", "responseHash", "engineVersion",
    "engineSha256", "protocolVersion", "schemaVersion", "startedAt", "finishedAt"
  ];
  const keys = Object.keys(value);
  if (!required.every((key) => Object.hasOwn(value, key)) ||
      !keys.every((key) => [...required, "resourceUsage"].includes(key)) ||
      (value.resourceUsage !== undefined && !isRecord(value.resourceUsage))) return false;
  return [
    "requestText", "requestHash", "responseText", "responseHash", "engineVersion",
    "engineSha256", "startedAt", "finishedAt"
  ].every((key) => typeof value[key] === "string") &&
    value.protocolVersion === 1 && value.schemaVersion === 2;
}

/** Convert only a strict native outcome into trace columns; legacy mocks stay plain JSON. */
function researchPersistence(
  value: unknown,
  candidate: {
    id: string;
    userId: string;
    subjectType: string;
    subjectId: string;
    jobType: string;
    modelCode: string;
    requestedRevision: number;
    inputPayload: unknown;
  },
  definition: ResearchJobDefinition,
  fence: FitJobFence,
  now: Date
): Prisma.ModelFitJobUpdateManyMutationInput {
  if (definition.persistence === "habit_ability_envelope") {
    const inputPayload = parseHabitAbilityInputPayload(candidate.inputPayload);
    return prepareHabitAbilityResearchPersistence({
      userId: candidate.userId,
      habitId: candidate.subjectId,
      abilityCode: inputPayload.abilityCode
    }, value, {
      jobId: candidate.id,
      leaseToken: fence.leaseToken,
      attempt: fence.attempt,
      requestedRevision: candidate.requestedRevision
    }, now).data;
  }
  if (definition.persistence === "native_research_batch") {
    return prepareNativeResearchOutcomePersistence({
      userId: candidate.userId,
      subjectType: candidate.subjectType,
      subjectId: candidate.subjectId,
      jobType: candidate.jobType,
      inputPayload: candidate.inputPayload,
      fence: {
        jobId: candidate.id,
        leaseToken: fence.leaseToken,
        attempt: fence.attempt,
        requestedRevision: candidate.requestedRevision
      }
    }, value).data;
  }
  if (!isRecord(value) || value.kind !== "native_research_outcome") {
    if (definition.persistence !== "run_result") {
      throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
    }
    return { result: value as Prisma.InputJsonValue };
  }
  if (!hasExactKeys(value, ["kind", "result", "trace", "inputRevisionText", "modelVersion"])) {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  const validated = validateRunResult(value.result);
  if (!validated.ok || !isNativeExecutionTrace(value.trace) ||
      typeof value.inputRevisionText !== "string" || typeof value.modelVersion !== "string") {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  const result = validated.value;
  const trace = value.trace;
  const capability = requiredCapabilityForJob({
    jobType: candidate.jobType ?? "",
    modelCode: candidate.modelCode ?? "",
    abilityCode: candidate.subjectId
  });
  const evidenceRevisionHash = sha256Text(value.inputRevisionText);
  const modelVersion = `${result.modelCode}@${capability.modelVersion}`;
  if (
    result.jobKey !== candidate.id ||
    result.modelCode !== capability.modelCode ||
    result.mode !== capability.mode ||
    result.stage !== "select" ||
    result.inputRevision !== `sha256:${evidenceRevisionHash}` ||
    result.adoptionAllowed !== false ||
    value.modelVersion !== modelVersion ||
    trace.requestHash !== sha256Text(trace.requestText) ||
    trace.responseHash !== sha256Text(trace.responseText) ||
    trace.engineVersion !== result.engineVersion ||
    !/^[0-9a-f]{64}$/u.test(trace.engineSha256)
  ) {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  try {
    const request: unknown = JSON.parse(trace.requestText);
    const response: unknown = JSON.parse(trace.responseText);
    const payload = isRecord(request) && isRecord(request.payload) ? request.payload : null;
    if (!isRecord(request) || request.protocolVersion !== 1 || request.op !== "run" ||
        !isRecord(response) || response.protocolVersion !== 1 || response.op !== "run" ||
        response.ok !== true || response.requestId !== request.requestId ||
        !payload || payload.jobKey !== result.jobKey || payload.modelCode !== result.modelCode ||
        payload.mode !== result.mode || payload.stage !== result.stage ||
        payload.inputRevision !== result.inputRevision ||
        canonicalJsonText(response.result) !== canonicalJsonText(result)) {
      throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
    }
  } catch {
    throw new Error("NATIVE_RESEARCH_OUTCOME_INVALID");
  }
  return {
    result: result as unknown as Prisma.InputJsonValue,
    requestText: trace.requestText,
    responseText: trace.responseText,
    requestHash: trace.requestHash,
    responseHash: trace.responseHash,
    evidenceRevisionHash,
    inputRevisionText: value.inputRevisionText,
    modelVersion,
    parameterVersion: null,
    engineVersion: trace.engineVersion,
    engineSha256: trace.engineSha256,
    protocolVersion: 1,
    schemaVersion: 2
  };
}

/**
 * Bounded worker body. Claims at most `limit` due jobs per invocation with an
 * attempt-scoped lease token, keeps one in-flight job per user, defers over-quota
 * jobs to the next UTC day and backs off failures. Fit commits re-verify the lease
 * inside the parameter transaction, so an expired attempt can never write.
 */
export async function processModelFitJobs(
  db: PrismaClient,
  options: {
    now?: Date;
    batchSize?: number;
    jobConcurrency?: number;
    computeThreads?: number;
    runFit?: FitRunner;
    runResearch?: ResearchRunner;
    fitTimeoutMs?: number;
    leaseRenewIntervalMs?: number;
    cancelPollIntervalMs?: number;
    habitFitRuntime?: HabitFitRuntime;
    signal?: AbortSignal;
    shouldStop?: () => boolean;
  } = {}
): Promise<ProcessJobsSummary> {
  // `now` remains a fixed test clock for legacy deterministic callers. The real
  // worker samples time at each selection/claim/execution instead of freezing a
  // batch timestamp that could predate a newly authorized immutable job.
  const currentTime = () => options.now === undefined ? new Date() : new Date(options.now);
  const now = currentTime();
  const limit = Math.max(1, Math.min(100, options.batchSize ?? 3));
  const fitTimeoutMs = Math.max(1, options.fitTimeoutMs ?? 120_000);
  const leaseRenewIntervalMs = Math.max(
    1,
    Math.min(CLAIM_LEASE_MS / 2, Math.trunc(options.leaseRenewIntervalMs ?? 30_000))
  );
  const cancelPollIntervalMs = Math.max(
    1,
    Math.min(5_000, leaseRenewIntervalMs, Math.trunc(options.cancelPollIntervalMs ?? 1_000))
  );
  const cleanupAbort = new AbortController();
  const workerSignal = options.signal
    ? AbortSignal.any([options.signal, cleanupAbort.signal])
    : cleanupAbort.signal;
  const shouldStop = () => workerSignal.aborted || (options.shouldStop?.() ?? false);
  const runFit: FitRunner =
    options.runFit ??
    (async (db, input, fence) => {
      // AI is used only when this job carries consent and that consent is still
      // active at execution time; otherwise the job degrades to the math fit.
      const scope = fence?.consentScope ?? null;
      const consent =
        scope === "persistent" ? await readPersonalModelAiConsent(db, input.userId) : null;
      const allowed = resolveExecutionAiAllowed(scope, consent);
      const baseRuntime = options.habitFitRuntime;
      const attemptSignal = fence?.signal
        ? (baseRuntime?.control.signal && baseRuntime.control.signal !== fence.signal
          ? AbortSignal.any([baseRuntime.control.signal, fence.signal])
          : fence.signal)
        : undefined;
      const runtime = baseRuntime && attemptSignal
        ? { ...baseRuntime, control: { ...baseRuntime.control, signal: attemptSignal } }
        : baseRuntime;
      return runHabitModelFit(
        db,
        input,
        allowed
          ? {
              adapt: (summary, feedback) =>
                proposeHabitModelAdaptation({
                  summary,
                  availableModels: HABIT_MODEL_CODES,
                  ...(fence?.signal ? { signal: fence.signal } : {}),
                  ...(feedback ? { feedback } : {})
                })
            }
          : undefined,
        fence,
        runtime
      );
    });
  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);
  const nextDay = new Date(dayStart.getTime() + 86_400_000);
  const summary: ProcessJobsSummary = {
    recovered: 0,
    claimed: 0,
    completed: 0,
    failed: 0,
    skipped: 0
  };
  if (shouldStop()) return summary;
  const recovered = await db.modelFitJob.updateMany({
    where: { status: "CLAIMED", claimExpiresAt: { lt: now } },
    data: { status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: now }
  });
  summary.recovered = recovered.count;

  if (shouldStop()) return summary;
  const batchSize = limit;
  const jobConcurrency = Math.max(1, Math.min(5, options.jobConcurrency ?? 1));
  const computeThreads = Math.max(1, Math.min(8, Math.trunc(options.computeThreads ?? 1)));
  const claimSelection = {
    id: true,
    userId: true,
    subjectType: true,
    subjectId: true,
    jobType: true,
    modelCode: true,
    attempts: true,
    requestedRevision: true,
    cancelRequestedAt: true,
    consentScope: true,
    inputPayload: true,
    requestSource: true
  } as const;
  let reserved = 0;

  async function workLane(): Promise<void> {
    while (reserved < batchSize) {
      if (shouldStop()) return;
      reserved++;
      const selectionNow = currentTime();
      const selected = await db.modelFitJob.findFirst({
        where: {
          status: "PENDING",
          OR: [{ notBefore: null }, { notBefore: { lte: selectionNow } }],
          user: { modelFitJobs: { none: { status: "CLAIMED" } } }
        },
        orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
        select: claimSelection
      });
      if (!selected) return;
      const claimed = await db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${selected.userId}::uuid FOR UPDATE`;
        if (shouldStop()) {
          reserved--;
          return null;
        }
        const claimNow = currentTime();
        const candidate = await tx.modelFitJob.findFirst({
          where: {
            id: selected.id,
            status: "PENDING",
            attempts: selected.attempts,
            OR: [{ notBefore: null }, { notBefore: { lte: claimNow } }]
          },
          select: claimSelection
        });
        if (!candidate) {
          reserved--;
          return null;
        }
        if (shouldStop()) {
          reserved--;
          return null;
        }
        if (candidate.cancelRequestedAt) {
          const cancelled = await tx.modelFitJob.updateMany({
            where: { id: candidate.id, status: "PENDING" },
            data: { status: "CANCELLED", notBefore: null, lastError: "cancelled_by_owner" }
          });
          summary.skipped += cancelled.count;
          return null;
        }
        const attempts = candidate.attempts + 1;
        const leaseToken = randomUUID();
        const claim = await tx.modelFitJob.updateMany({
          where: { id: candidate.id, status: "PENDING", attempts: candidate.attempts },
          data: {
            status: "CLAIMED",
            claimExpiresAt: new Date(currentTime().getTime() + CLAIM_LEASE_MS),
            leaseToken,
            attempts: { increment: 1 }
          }
        });
        if (claim.count !== 1) {
          reserved--;
          return null;
        }
        summary.claimed++;
        const lease = { id: candidate.id, status: "CLAIMED" as const, attempts, leaseToken };
        const otherClaims = await tx.modelFitJob.count({
          where: { userId: candidate.userId, status: "CLAIMED", id: { not: candidate.id } }
        });
        if (otherClaims > 0) {
          await tx.modelFitJob.updateMany({
            where: lease,
            data: {
              status: "PENDING",
              claimExpiresAt: null,
              leaseToken: null,
              notBefore: currentTime(),
              attempts: { decrement: 1 }
            }
          });
          return null;
        }
        const completedToday = isPersonalFitJob(candidate)
          ? await tx.modelFitJob.count({
              where: {
                userId: candidate.userId,
                status: "DONE",
                jobType: { in: [...PERSONAL_FIT_JOB_TYPES] },
                updatedAt: { gte: dayStart }
              }
            })
          : 0;
        if (isPersonalFitJob(candidate) && completedToday >= DAILY_FIT_LIMIT) {
          const deferred = await tx.modelFitJob.updateMany({
            where: lease,
            data: {
              status: "PENDING",
              claimExpiresAt: null,
              leaseToken: null,
              notBefore: nextDay,
              attempts: { decrement: 1 },
              lastError: "user_daily_limit"
            }
          });
          summary.skipped += deferred.count;
          return null;
        }
        return { candidate, lease, leaseToken, attempts };
      });
      if (!claimed) continue;
      const { candidate, lease, leaseToken, attempts } = claimed;
      if (shouldStop()) {
        const released = await db.modelFitJob.updateMany({
          where: lease,
          data: {
            status: "PENDING",
            claimExpiresAt: null,
            leaseToken: null,
            notBefore: currentTime(),
            attempts: { decrement: 1 }
          }
        });
        summary.claimed -= released.count;
        continue;
      }
      const personalFit = isPersonalFitJob(candidate);
      const researchDefinition: ResearchJobDefinition | null = researchDefinitionForJob(candidate);
      if ((!personalFit && !researchDefinition) || (researchDefinition && !options.runResearch)) {
        const skipped = await db.modelFitJob.updateMany({
          where: lease,
          data: {
            status: "SKIPPED",
            claimExpiresAt: null,
            leaseToken: null,
            lastError: researchDefinition ? "unsupported_subject" : "unsupported_job"
          }
        });
        summary.skipped += skipped.count;
        continue;
      }

      const attemptController = new AbortController();
      const attemptSignal = AbortSignal.any([attemptController.signal, workerSignal]);
      const fence: FitJobFence = {
        jobId: candidate.id,
        leaseToken,
        attempt: attempts,
        requestedRevision: candidate.requestedRevision,
        computeThreads,
        consentScope: (candidate.consentScope as "persistent" | "one_shot" | null) ?? null,
        signal: attemptSignal
      };
      try {
        const decision = candidate.requestSource === "assistant_decision"
          ? parseVersionedResearchInputPayload(candidate.inputPayload).assistantDecision
          : undefined;
        if (candidate.requestSource === "assistant_decision" && (!researchDefinition?.assistant || !decision)) {
          throw new Error("RESEARCH_INPUT_INVALID");
        }
        const hierarchical = researchDefinition?.jobType === HIERARCHICAL_HABIT_MODEL.jobType
          ? parseHierarchicalHabitJob(candidate.inputPayload)
          : undefined;
        if (hierarchical && candidate.requestSource !== "hierarchical_request") throw new Error("HIERARCHICAL_INPUT_INVALID");
        const abilityContext = researchDefinition?.jobType === ABILITY_CONTEXT_MODEL.jobType
          ? parseAbilityContextJob(candidate.inputPayload)
          : undefined;
        if (abilityContext && candidate.requestSource !== "ability_context_request") {
          throw new Error("ABILITY_CONTEXT_INPUT_INVALID");
        }
        const learningDual = researchDefinition?.jobType === LEARNING_DUAL_MODEL.jobType
          ? parseLearningDualJob(candidate.inputPayload)
          : undefined;
        if (learningDual && candidate.requestSource !== "learning_dual_request") {
          throw new Error("LEARNING_INPUT_INVALID");
        }
        const intervention: InterventionRuleJob | undefined =
          researchDefinition?.jobType === INTERVENTION_RULE_MODEL.jobType
            ? parseInterventionRuleJob(candidate.inputPayload)
            : undefined;
        if (intervention && candidate.requestSource !== "intervention_request") {
          throw new Error("INTERVENTION_INPUT_INVALID");
        }
        const authorizedJob = hierarchical ?? abilityContext ?? learningDual ?? intervention;
        const authorization = decision ?? (authorizedJob
          ? { authorizedAtMs: authorizedJob.authorizedAtMs, goalRevisions: [] }
          : undefined);
        if (authorization && !await isAssistantResearchAuthorized(db, candidate.userId, authorization)) {
          throw new Error("ASSISTANT_RESEARCH_REVOKED");
        }
        attemptSignal.throwIfAborted();
        const work: Promise<unknown> = personalFit
          ? runFit(db, { userId: candidate.userId, habitId: candidate.subjectId }, fence)
          : options.runResearch!(db, {
              userId: candidate.userId,
              subjectType: candidate.subjectType,
              subjectId: candidate.subjectId,
              abilityCode: candidate.subjectId,
              jobType: candidate.jobType,
              modelCode: candidate.modelCode,
              jobId: candidate.id,
              asOfMs: currentTime().getTime(),
              requestedRevision: candidate.requestedRevision,
              inputPayload: candidate.inputPayload,
              requestSource: candidate.requestSource
            }, fence);
        let renewal: Promise<void> | null = null;
        let heartbeatStopped = false;
        let nextRenewalAt = Date.now() + leaseRenewIntervalMs;
        const checkCancellationAndRenewLease = () => {
          if (heartbeatStopped || renewal) return;
          renewal = (async () => {
            const owned = await db.modelFitJob.findFirst({
              where: { id: candidate.id, attempts },
              select: {
                status: true, leaseToken: true, claimExpiresAt: true,
                cancelRequestedAt: true, requestedRevision: true
              }
            });
            if (personalFit && owned?.status === "DONE" && owned.requestedRevision === candidate.requestedRevision) return;
            if (owned?.cancelRequestedAt) {
              attemptController.abort(new Error("cancelled_by_owner"));
              return;
            }
            if (owned?.status !== "CLAIMED" || owned.leaseToken !== leaseToken ||
              !owned.claimExpiresAt || owned.claimExpiresAt <= currentTime() ||
              owned.requestedRevision !== candidate.requestedRevision) {
              attemptController.abort(new Error("JOB_LEASE_LOST"));
              return;
            }
            if (Date.now() < nextRenewalAt) return;
            nextRenewalAt = Date.now() + leaseRenewIntervalMs;
            const renewed = await db.modelFitJob.updateMany({
              where: {
                ...lease,
                claimExpiresAt: { gt: currentTime() },
                requestedRevision: candidate.requestedRevision,
                cancelRequestedAt: null
              },
              data: { claimExpiresAt: new Date(Date.now() + CLAIM_LEASE_MS) }
            });
            if (renewed.count !== 1 && !personalFit) attemptController.abort(new Error("JOB_LEASE_LOST"));
          })().catch(() => {
            attemptController.abort(new Error("JOB_LEASE_CHECK_FAILED"));
          }).finally(() => {
            renewal = null;
          });
        };
        const heartbeat = setInterval(checkCancellationAndRenewLease, cancelPollIntervalMs);
        heartbeat.unref();
        let result: unknown;
        try {
          result = await withTimeout(work, fitTimeoutMs, attemptController, attemptSignal);
        } catch (error) {
          // Native attempts settle after their active child closes. Retain this
          // lane during teardown so a new job cannot borrow the same budget.
          if (attemptSignal.aborted && !await waitForCancelledWork(work)) {
            cleanupAbort.abort(new Error("WORKER_CLEANUP_TIMEOUT"));
          }
          throw error;
        } finally {
          heartbeatStopped = true;
          clearInterval(heartbeat);
          if (renewal) await renewal;
        }
        attemptSignal.throwIfAborted();
        const persistence = researchDefinition && !intervention
          ? researchPersistence(result, candidate, researchDefinition, fence, currentTime())
          : { result: result as Prisma.InputJsonValue };
        const completed = intervention
          ? await commitInterventionRuleJob(db, {
              ownerId: candidate.userId,
              habitId: candidate.subjectId,
              job: intervention,
              signal: attemptSignal,
              fence: { ...fence, requestedRevision: candidate.requestedRevision }
            }, result as NativeResearchBatchOutcome)
          : await db.modelFitJob.updateMany({
              where: {
                ...lease,
                ...(researchDefinition ? {
                  userId: candidate.userId,
                  subjectType: candidate.subjectType,
                  subjectId: candidate.subjectId,
                  modelCode: candidate.modelCode,
                  jobType: candidate.jobType
                } : {}),
                claimExpiresAt: { gt: currentTime() },
                ...(authorization ? {
                  claimExpiresAt: { gt: new Date() },
                  user: assistantResearchOwnerWhere(authorization)
                } : {}),
                requestedRevision: candidate.requestedRevision,
                cancelRequestedAt: null
              },
              data: {
                status: "DONE",
                claimExpiresAt: null,
                leaseToken: null,
                notBefore: null,
                lastError: null,
                ...persistence
              }
            });
        if (completed.count === 1) {
          summary.completed++;
          continue;
        }
        if (authorization && !await isAssistantResearchAuthorized(db, candidate.userId, authorization)) {
          throw new Error("ASSISTANT_RESEARCH_REVOKED");
        }
        const current = await db.modelFitJob.findFirst({
          where: { id: candidate.id },
          select: {
            status: true,
            result: true,
            requestedRevision: true,
            cancelRequestedAt: true
          }
        });
        if (current?.cancelRequestedAt) {
          const cancelled = await db.modelFitJob.updateMany({
            where: {
              ...lease,
              requestedRevision: current.requestedRevision,
              cancelRequestedAt: current.cancelRequestedAt
            },
            data: {
              status: "CANCELLED",
              claimExpiresAt: null,
              leaseToken: null,
              notBefore: null,
              lastError: "cancelled_by_owner"
            }
          });
          summary.skipped += cancelled.count;
          continue;
        }
        if (current?.status === "DONE" && current.requestedRevision === candidate.requestedRevision) {
          summary.completed++;
          continue;
        }
        if (current && current.requestedRevision > candidate.requestedRevision) {
          const requeued = await db.modelFitJob.updateMany({
            where: {
              ...lease,
              requestedRevision: { gt: candidate.requestedRevision }
            },
            data: researchDefinition
              ? {
                  ...clearedResearchTrace,
                  status: "PENDING",
                  attempts: 0
                }
              : {
                  status: "PENDING",
                  claimExpiresAt: null,
                  leaseToken: null,
                  notBefore: null,
                  attempts: 0,
                  lastError: null,
                  result: persistence.result ?? Prisma.DbNull
                }
          });
          if (requeued.count === 1) {
            summary.completed++;
            continue;
          }
        }
        if (current?.status === "DONE" && JSON.stringify(current.result) === JSON.stringify(persistence.result)) {
          summary.completed++;
        }
      } catch (error) {
        const message = (error instanceof Error ? error.message : "FIT_FAILED").slice(0, 200);
        if (
          message === "ASSISTANT_RESEARCH_REVOKED" || message === "ASSISTANT_RESEARCH_STALE" ||
          error instanceof HierarchicalHabitUnavailable || error instanceof AbilityContextUnavailable ||
          error instanceof LearningDualUnavailable || error instanceof InterventionRuleUnavailable
        ) {
          const terminal = await db.modelFitJob.updateMany({
            where: { ...lease, requestedRevision: candidate.requestedRevision },
            data: {
              status: message === "ASSISTANT_RESEARCH_REVOKED" ? "CANCELLED" : "SKIPPED",
              claimExpiresAt: null, leaseToken: null, notBefore: null, lastError: message
            }
          });
          if (terminal.count === 1) {
            summary.skipped++;
            continue;
          }
        }
        const current = await db.modelFitJob.findFirst({
          where: { id: candidate.id },
          select: { status: true, requestedRevision: true, cancelRequestedAt: true }
        });
        if (current?.cancelRequestedAt) {
          const cancelled = await db.modelFitJob.updateMany({
            where: {
              ...lease,
              requestedRevision: current.requestedRevision,
              cancelRequestedAt: current.cancelRequestedAt
            },
            data: {
              status: "CANCELLED",
              claimExpiresAt: null,
              leaseToken: null,
              notBefore: null,
              lastError: "cancelled_by_owner"
            }
          });
          summary.skipped += cancelled.count;
          continue;
        }
        if (workerSignal.aborted && message === (workerSignal.reason as Error | undefined)?.message &&
          current?.requestedRevision === candidate.requestedRevision) {
          const released = await db.modelFitJob.updateMany({
            where: { ...lease, requestedRevision: candidate.requestedRevision, cancelRequestedAt: null },
            data: {
              status: "PENDING", claimExpiresAt: null, leaseToken: null, notBefore: currentTime(),
              attempts: { decrement: 1 }, lastError: message
            }
          });
          summary.failed += released.count;
          continue;
        }
        const failed = await db.modelFitJob.updateMany({
          where: lease,
          data:
            current && current.requestedRevision > candidate.requestedRevision
              ? {
                  status: "PENDING",
                  claimExpiresAt: null,
                  leaseToken: null,
                  notBefore: null,
                  attempts: 0,
                  lastError: message
                }
              : attempts >= 3
                ? { status: "FAILED", claimExpiresAt: null, leaseToken: null, lastError: message }
                : {
                    status: "PENDING",
                    claimExpiresAt: null,
                    leaseToken: null,
                    notBefore: new Date(currentTime().getTime() + retryDelayMs(attempts)),
                    lastError: message
                  }
        });
        summary.failed += failed.count;
      }
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(jobConcurrency, batchSize) }, () => workLane())
  );
  cleanupAbort.signal.throwIfAborted();
  return summary;
}
