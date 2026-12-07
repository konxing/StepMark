import { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { HABIT_FITTER_CODE } from "../model-engines";
import { ModelFitQueueFullError, withModelFitQueueBudget, type ModelFitQueueWriteDb } from "../model-fit-queue-budget";
import { readWorkerConfig } from "../model-fit-worker-config";
import { personalModelAiConsentSelect, projectPersonalModelAiConsent } from "../personal-model-ai-consent";
import { isAbilityCode } from "../research/research-capabilities";
import {
  ABILITY_CONTEXT_MODEL, LEARNING_DUAL_MODEL, HIERARCHICAL_HABIT_MODEL, RESEARCH_ABILITY_CODES,
  RESEARCH_JOB_DEFINITIONS, researchDefinitionForJob, type ResearchJobType
} from "../research/research-job-definitions";
import {
  parseEvidenceUtilityInputPayload, parseHabitAbilityInputPayload, parseVersionedResearchInputPayload,
  type AssistantResearchGrant, type EvidenceUtilityInputPayload
} from "../research/research-job-input";
import { parseHierarchicalHabitJob, type HierarchicalHabitJob } from "../research/hierarchical-habit-input";
import { parseAbilityContextJob, type AbilityContextJob } from "../research/ability-context-input";
import { parseLearningDualJob, type LearningDualJob } from "../research/learning-dual-input";
import type { FitRequestSource, ResearchJobReceipt } from "./contracts";
import { clearedJobTrace } from "./job-store";

export { ModelFitQueueFullError } from "../model-fit-queue-budget";
export const HABIT_MODEL_CODE = HABIT_FITTER_CODE;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
    select: { id: true, user: input.consentScope === undefined && { select: personalModelAiConsentSelect } }
  });
  if (!owned) return null;
  const consentScope = input.consentScope === undefined
    ? (projectPersonalModelAiConsent(owned.user).granted ? "persistent" : null)
    : input.consentScope;
  const maxDepth = input.maxQueueDepth === undefined
    ? readWorkerConfig().maxQueueDepth
    : Math.max(1, Math.trunc(input.maxQueueDepth));
  return withModelFitQueueBudget(db, maxDepth, (tx, full) => storeHabitFitEnqueue(tx, { ...input, consentScope }, full));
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
            ...clearedJobTrace,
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
