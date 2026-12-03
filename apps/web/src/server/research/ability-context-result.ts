import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText } from "../evidence-trace";
import { parseAbilityContextJob } from "./ability-context-input";
import {
  AbilityContextUnavailable,
  readAbilityContextAvailability,
  readAbilityContextStudy,
  readAbilityContextTarget,
  readIndependentAbilityContextLabel
} from "./ability-context-repository";
import { validateNativeResearchBatch } from "./native-research-outcome";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { ABILITY_CONTEXT_MODEL as MODEL } from "./research-job-definitions";
import type { AbilityCode } from "./research-capabilities";

const ordinalDistribution = z.array(z.number().min(0).max(1)).length(5)
  .refine((values) => Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 1e-6);
const prediction = z.strictObject({
  targetKey: z.string().min(1).max(128),
  predictAtMs: z.int().nonnegative(),
  targetFromMs: z.int().nonnegative(),
  targetThroughMs: z.int().nonnegative(),
  scale: z.literal("ordinal_0_4"),
  probabilities: ordinalDistribution,
  baselineProbabilities: ordinalDistribution
});
const predictionDetails = z.strictObject({
  taskId: z.uuid(),
  taskVersion: z.string(),
  selectedModel: z.enum(["context", "baseline"]),
  longTermTheta: z.number(),
  longTermThetaModified: z.literal(false),
  baselineEta: z.number().nullable(),
  contextEta: z.number().nullable(),
  deltaEta: z.number().nullable(),
  contextProbabilities: ordinalDistribution,
  missingFeatures: z.array(z.string()),
  marginalization: z.string(),
  predictAtMs: z.int().nonnegative(),
  configHash: z.string().regex(/^[0-9a-f]{64}$/u)
});

const selection = {
  id: true, status: true, subjectId: true, userId: true, result: true, inputPayload: true,
  requestedRevision: true, attempts: true, updatedAt: true, lastError: true,
  evidenceRevisionHash: true, requestHash: true, responseHash: true,
  modelVersion: true, engineVersion: true, engineSha256: true
} as const;
type StudyJob = Prisma.ModelFitJobGetPayload<{ select: typeof selection }>;
type Repository = Pick<
  Prisma.TransactionClient,
  "modelFitJob" | "workEvidence" | "task" | "modelVersion" | "quantStateSnapshot" | "user" | "$queryRaw"
>;

function jobScope(ownerId: string, abilityCode: AbilityCode) {
  return {
    userId: ownerId, subjectType: "ability", subjectId: abilityCode,
    jobType: MODEL.jobType, modelCode: MODEL.code
  };
}

function targetRef(payload: { taskId: string; taskVersion: string }) {
  return `${payload.taskId}@${payload.taskVersion}`;
}

function validatedResult(row: StudyJob) {
  const validated = validateNativeResearchBatch({
    ...jobScope(row.userId, row.subjectId as AbilityCode), inputPayload: row.inputPayload,
    fence: { jobId: row.id, attempt: row.attempts, requestedRevision: row.requestedRevision, leaseToken: "" }
  }, row.result);
  const { first, outcome } = validated;
  if (
    row.requestHash !== first.trace.requestHash || row.responseHash !== first.trace.responseHash ||
    row.evidenceRevisionHash !== outcome.inputRevisionHash ||
    row.modelVersion !== `${MODEL.code}@${MODEL.version}` || row.engineVersion !== first.trace.engineVersion ||
    row.engineSha256 !== first.trace.engineSha256
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_RESULT_IDENTITY_MISMATCH");
  return validated;
}

function selectionProjection(first: ReturnType<typeof validatedResult>["first"]) {
  const output = first.result.output;
  const locked = output.locked;
  if (
    first.result.status !== "OK" || output.baselineModified !== false ||
    !["context", "baseline"].includes(String(output.effectiveModel)) ||
    typeof output.configHash !== "string" || !/^[0-9a-f]{64}$/u.test(output.configHash) ||
    !locked || typeof locked !== "object" || Array.isArray(locked)
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_SELECTION_INVALID");
  const lock = locked as Record<string, unknown>;
  if (
    typeof lock.theta !== "number" || typeof lock.calibrationVersion !== "string" ||
    typeof lock.scaleVersion !== "string" || lock.configHash !== output.configHash ||
    lock.calibrated !== true
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_SELECTION_INVALID");
  return {
    longTerm: {
      theta: lock.theta,
      calibrationVersion: lock.calibrationVersion,
      scaleVersion: lock.scaleVersion,
      modified: false as const
    },
    context: {
      effectiveModel: output.effectiveModel as "context" | "baseline",
      baselineModified: false as const,
      coefficients: output.coefficients,
      fit: output.fit,
      holdout: output.holdout,
      configHash: output.configHash,
      causalClaim: false as const
    }
  };
}

function frozenForecast(row: StudyJob, verified?: ReturnType<typeof validatedResult>) {
  const payload = parseAbilityContextJob(row.inputPayload);
  if (row.status !== "DONE" || payload.stage !== "forecast") {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_UNAVAILABLE");
  }
  const checked = verified ?? validatedResult(row);
  const { first, outcome } = checked;
  const forecast = outcome.executions[1];
  const parsed = prediction.safeParse(forecast?.result.output.prediction);
  const details = predictionDetails.safeParse(forecast?.result.output.details);
  if (!forecast || forecast.result.status !== "OK" || !parsed.success || !details.success) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_UNAVAILABLE");
  }
  const selected = selectionProjection(first);
  const value = parsed.data;
  const issuedAtMs = row.updatedAt.getTime();
  if (
    value.targetKey !== row.id ||
    details.data.taskId !== payload.taskId || details.data.taskVersion !== payload.taskVersion ||
    details.data.longTermTheta !== selected.longTerm.theta ||
    details.data.configHash !== selected.context.configHash ||
    value.targetFromMs !== payload.target.targetFromMs || value.targetThroughMs !== payload.target.targetThroughMs ||
    !(payload.authorizedAtMs <= value.predictAtMs && value.predictAtMs <= Date.parse(forecast.trace.finishedAt) &&
      Date.parse(forecast.trace.finishedAt) <= issuedAtMs && issuedAtMs < value.targetFromMs)
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_NOT_FORWARD");
  return {
    jobId: row.id,
    revision: row.requestedRevision,
    issuedAtMs,
    payload,
    prediction: value,
    details: details.data,
    configHash: selected.context.configHash,
    responseHash: forecast.trace.responseHash,
    engineSha256: forecast.trace.engineSha256,
    engineVersion: forecast.trace.engineVersion,
    selected: first
  };
}

export async function readFrozenAbilityContextForecast(
  db: Pick<Repository, "modelFitJob">, ownerId: string, abilityCode: AbilityCode, jobId: string
) {
  const row = await db.modelFitJob.findFirst({
    where: { ...jobScope(ownerId, abilityCode), id: jobId }, select: selection
  });
  if (!row) throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_NOT_FOUND");
  return frozenForecast(row);
}

async function staleForecastReason(
  db: Repository,
  ownerId: string,
  abilityCode: AbilityCode,
  payload: Extract<ReturnType<typeof parseAbilityContextJob>, { stage: "forecast" }>
): Promise<string | null> {
  try {
    const scope = { ownerId, abilityCode, taskId: payload.taskId, taskVersion: payload.taskVersion };
    const [study, target] = await Promise.all([
      readAbilityContextStudy(db, { ...scope, asOfMs: payload.authorizedAtMs }),
      readAbilityContextTarget(db, {
        ...scope, asOfMs: payload.authorizedAtMs, contextEvidenceId: payload.contextEvidenceId
      })
    ]);
    return study.calibrationDigest === payload.calibrationDigest &&
      study.evidenceDigest === payload.evidenceDigest &&
      target.contextDigest === payload.contextDigest &&
      target.revision === payload.targetContextRevision
      ? null
      : "ABILITY_CONTEXT_EVIDENCE_STALE";
  } catch (error) {
    if (error instanceof AbilityContextUnavailable) return error.code;
    throw error;
  }
}

/** Owner projection exposes research results, never raw context or native request/response text. */
export async function readAbilityContextProjection(
  db: Repository,
  ownerId: string,
  abilityCode: AbilityCode,
  jobId?: string
) {
  const scope = jobScope(ownerId, abilityCode);
  const row = await db.modelFitJob.findFirst({
    where: {
      ...scope,
      ...(jobId ? { id: jobId } : {}),
      inputPayload: { path: ["stage"], equals: "forecast" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: selection
  });
  if (!row) {
    const availability = await readAbilityContextAvailability(db, { ownerId, abilityCode, asOfMs: Date.now() });
    return {
      jobId: null, modelCode: MODEL.code, modelVersion: MODEL.version, jobType: MODEL.jobType,
      subjectType: "ability" as const, subjectId: abilityCode, targetRef: null, adoptionAllowed: false as const,
      status: availability.longTerm ? "IDLE" : "UNAVAILABLE",
      reasonCodes: availability.reasonCode ? [availability.reasonCode] : [],
      longTerm: availability.longTerm, context: null, forecast: null, score: null
    };
  }
  const payload = parseAbilityContextJob(row.inputPayload);
  const base = {
    jobId: row.id,
    modelCode: MODEL.code,
    modelVersion: MODEL.version,
    jobType: MODEL.jobType,
    subjectType: "ability" as const,
    subjectId: abilityCode,
    targetRef: payload.stage === "forecast" ? targetRef(payload) : null,
    adoptionAllowed: false as const
  };
  if (row.status !== "DONE") {
    const reasonCodes = row.lastError && /^(?:ABILITY_CONTEXT_[A-Z0-9_]+|NATIVE_[A-Z0-9_]+|ASSISTANT_RESEARCH_[A-Z0-9_]+|cancelled_by_owner)$/u.test(row.lastError)
      ? [row.lastError] : [];
    return { ...base, status: row.status, longTerm: null, context: null, forecast: null, score: null, reasonCodes };
  }
  if (!await isAssistantResearchAuthorized(db, ownerId, {
    authorizedAtMs: payload.authorizedAtMs, goalRevisions: []
  })) {
    return {
      ...base, status: "UNAVAILABLE", longTerm: null, context: null, forecast: null, score: null,
      reasonCodes: ["ABILITY_CONTEXT_AUTHORIZATION_REVOKED"]
    };
  }
  if (payload.stage === "forecast") {
    const staleReason = await staleForecastReason(db, ownerId, abilityCode, payload);
    if (staleReason) {
      return {
        ...base, status: "STALE", longTerm: null, context: null, forecast: null, score: null,
        reasonCodes: [staleReason]
      };
    }
  }
  try {
    const verified = validatedResult(row);
    const { outcome, first } = verified;
    if (first.result.status !== "OK") {
      return {
        ...base, status: first.result.status, reasonCodes: first.result.reasonCodes,
        longTerm: null, context: null, forecast: null, score: null
      };
    }
    const selected = selectionProjection(first);
    const predicted = outcome.executions[1];
    if (!predicted || predicted.result.status !== "OK") {
      return {
        ...base, status: predicted?.result.status ?? "INVALID",
        reasonCodes: predicted?.result.reasonCodes ?? ["ABILITY_CONTEXT_FORECAST_UNAVAILABLE"],
        ...selected, forecast: null, score: null
      };
    }
    const frozen = frozenForecast(row, verified);
    const scoreJob = await db.modelFitJob.findFirst({
      where: { ...scope, inputPayload: { path: ["forecastJobId"], equals: frozen.jobId } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: selection
    });
    let score = null;
    if (scoreJob) {
      const scoreInput = parseAbilityContextJob(scoreJob.inputPayload);
      if (scoreInput.stage !== "score" || scoreInput.forecastJobId !== frozen.jobId ||
          scoreInput.forecastRevision !== frozen.revision || scoreInput.forecastResponseHash !== frozen.responseHash) {
        throw new AbilityContextUnavailable("ABILITY_CONTEXT_RESULT_IDENTITY_MISMATCH");
      }
      const scored = scoreJob.status === "DONE" ? validatedResult(scoreJob).first : null;
      if (scored && (
        scored.trace.engineSha256 !== frozen.engineSha256 || scored.trace.engineVersion !== frozen.engineVersion ||
        canonicalJsonText(JSON.parse(scored.trace.requestText).payload.input.predictions) !== canonicalJsonText([frozen.prediction])
      )) throw new AbilityContextUnavailable("ABILITY_CONTEXT_RESULT_IDENTITY_MISMATCH");
      const label = scored ? await readIndependentAbilityContextLabel(db, {
        ownerId, abilityCode, asOfMs: Date.now(), issuedAtMs: frozen.issuedAtMs,
        taskId: frozen.payload.taskId, taskVersion: frozen.payload.taskVersion,
        target: frozen.prediction
      }).catch((error: unknown) => {
        if (error instanceof AbilityContextUnavailable) return null;
        throw error;
      }) : null;
      const stale = scored && (!label || label.id !== scoreInput.labelId || label.revision !== scoreInput.labelRevision);
      score = {
        jobId: scoreJob.id,
        status: stale ? "STALE" : scored?.result.status ?? scoreJob.status,
        reasonCodes: stale ? ["ABILITY_CONTEXT_LABEL_STALE"] : scored?.result.reasonCodes ?? [],
        metrics: stale ? null : scored?.result.metrics ?? null
      };
    }
    return {
      ...base, status: "OK" as const, reasonCodes: first.result.reasonCodes,
      ...selected,
      forecast: {
        ...frozen.prediction, issuedAtMs: frozen.issuedAtMs,
        configHash: frozen.configHash, details: frozen.details
      },
      score
    };
  } catch (error) {
    if (error instanceof AbilityContextUnavailable ||
        (error instanceof Error && ["NATIVE_RESEARCH_OUTCOME_INVALID", "ABILITY_CONTEXT_INPUT_INVALID"].includes(error.message))) {
      return {
        ...base, status: "FAILED", longTerm: null, context: null, forecast: null, score: null,
        reasonCodes: ["ABILITY_CONTEXT_RESULT_UNVERIFIED"]
      };
    }
    throw error;
  }
}
