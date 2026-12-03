import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText } from "../evidence-trace";
import { parseLearningDualJob } from "./learning-dual-input";
import {
  LearningDualUnavailable,
  readIndependentLearningLabel,
  readLearningDualStudy
} from "./learning-dual-repository";
import { validateNativeResearchBatch } from "./native-research-outcome";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { LEARNING_DUAL_MODEL as MODEL } from "./research-job-definitions";

const binaryDistribution = z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)])
  .refine((values) => Math.abs(values[0] + values[1] - 1) <= 1e-6);
const prediction = z.strictObject({
  targetKey: z.string().min(1).max(128),
  predictAtMs: z.int().nonnegative(),
  targetFromMs: z.int().nonnegative(),
  targetThroughMs: z.int().nonnegative(),
  scale: z.literal("binary"),
  probabilities: binaryDistribution,
  baselineProbabilities: binaryDistribution
});
const predictionDetails = z.strictObject({
  stateModel: z.enum(["single", "dual"]),
  fastState: z.number().nullable(),
  slowState: z.number().nullable(),
  recallProbability: z.number().min(0).max(1),
  baselineRecallProbability: z.number().min(0).max(1),
  probabilityInterval95: z.tuple([z.number().min(0).max(1), z.number().min(0).max(1)]).nullable(),
  transfer: z.literal("trained_task_only"),
  configHash: z.string().regex(/^[0-9a-f]{64}$/u)
});

const selection = {
  id: true,
  status: true,
  subjectId: true,
  userId: true,
  result: true,
  inputPayload: true,
  requestedRevision: true,
  attempts: true,
  updatedAt: true,
  lastError: true,
  evidenceRevisionHash: true,
  requestHash: true,
  responseHash: true,
  modelVersion: true,
  engineVersion: true,
  engineSha256: true
} as const;
type StudyJob = Prisma.ModelFitJobGetPayload<{ select: typeof selection }>;
type Repository = Pick<Prisma.TransactionClient, "modelFitJob" | "workEvidence" | "task" | "user" | "$queryRaw">;

function jobScope(ownerId: string, seriesKey: string) {
  return {
    userId: ownerId,
    subjectType: "learning",
    subjectId: seriesKey,
    jobType: MODEL.jobType,
    modelCode: MODEL.code
  };
}

function targetRef(payload: Extract<ReturnType<typeof parseLearningDualJob>, { stage: "forecast" }>) {
  return payload.target.transfer
    ? `${payload.target.taskId}@${payload.target.taskVersion}`
    : `${payload.taskId}@${payload.taskVersion}`;
}

function validatedResult(row: StudyJob) {
  const validated = validateNativeResearchBatch({
    ...jobScope(row.userId, row.subjectId),
    inputPayload: row.inputPayload,
    fence: {
      jobId: row.id,
      attempt: row.attempts,
      requestedRevision: row.requestedRevision,
      leaseToken: ""
    }
  }, row.result);
  const { first, outcome } = validated;
  if (
    row.requestHash !== first.trace.requestHash || row.responseHash !== first.trace.responseHash ||
    row.evidenceRevisionHash !== outcome.inputRevisionHash ||
    row.modelVersion !== `${MODEL.code}@${MODEL.version}` ||
    row.engineVersion !== first.trace.engineVersion || row.engineSha256 !== first.trace.engineSha256
  ) throw new LearningDualUnavailable("LEARNING_RESULT_IDENTITY_MISMATCH");
  return validated;
}

function selectionProjection(first: ReturnType<typeof validatedResult>["first"]) {
  const output = first.result.output;
  if (first.result.status === "INSUFFICIENT" && output.locked === null && output.configHash === null) return null;
  const locked = output.locked && typeof output.locked === "object" && !Array.isArray(output.locked)
    ? output.locked as Record<string, unknown>
    : null;
  if (
    (first.result.status !== "OK" && first.result.status !== "INSUFFICIENT") ||
    (output.chosenModel !== "single" && output.chosenModel !== "dual") ||
    typeof output.dualIdentifiable !== "boolean" ||
    (output.chosenModel === "dual" && output.dualIdentifiable !== true) ||
    typeof output.configHash !== "string" || !/^[0-9a-f]{64}$/u.test(output.configHash) ||
    !locked || locked.configHash !== output.configHash || locked.stateModel !== output.chosenModel ||
    typeof locked.baselineHalfLifeDays !== "number" || typeof locked.uncertaintyAvailable !== "boolean"
  ) throw new LearningDualUnavailable("LEARNING_SELECTION_INVALID");
  return {
    chosenModel: output.chosenModel,
    dualIdentifiable: output.dualIdentifiable,
    parameters: output.parameters ?? null,
    comparison: output.comparison ?? null,
    fit: output.fit ?? null,
    baselineHalfLifeDays: locked.baselineHalfLifeDays,
    uncertaintyAvailable: locked.uncertaintyAvailable,
    configHash: output.configHash
  };
}

function frozenForecast(row: StudyJob, verified?: ReturnType<typeof validatedResult>) {
  const payload = parseLearningDualJob(row.inputPayload);
  if (row.status !== "DONE" || payload.stage !== "forecast" || payload.target.transfer) {
    throw new LearningDualUnavailable("LEARNING_FORECAST_UNAVAILABLE");
  }
  const checked = verified ?? validatedResult(row);
  const { first, outcome } = checked;
  const forecast = outcome.executions[1];
  const parsed = prediction.safeParse(forecast?.result.output.prediction);
  const details = predictionDetails.safeParse(forecast?.result.output.details);
  if (!forecast || forecast.result.status !== "OK" || !parsed.success || !details.success) {
    throw new LearningDualUnavailable("LEARNING_FORECAST_UNAVAILABLE");
  }
  const selected = selectionProjection(first);
  const value = parsed.data;
  const issuedAtMs = row.updatedAt.getTime();
  const selectRequest = JSON.parse(first.trace.requestText);
  const predictRequest = JSON.parse(forecast.trace.requestText);
  if (
    !selected || value.targetKey !== row.id || details.data.stateModel !== selected.chosenModel ||
    details.data.configHash !== selected.configHash || forecast.result.output.configHash !== selected.configHash ||
    value.targetFromMs !== payload.target.targetFromMs || value.targetThroughMs !== payload.target.targetThroughMs ||
    canonicalJsonText(predictRequest.payload.input.locked) !== canonicalJsonText(first.result.output.locked) ||
    canonicalJsonText(predictRequest.payload.input.events) !== canonicalJsonText(selectRequest.payload.input.events) ||
    !(payload.authorizedAtMs <= value.predictAtMs &&
      value.predictAtMs <= Date.parse(forecast.trace.finishedAt) &&
      Date.parse(forecast.trace.finishedAt) <= issuedAtMs && issuedAtMs < value.targetFromMs)
  ) throw new LearningDualUnavailable("LEARNING_FORECAST_NOT_FORWARD");
  return {
    jobId: row.id,
    revision: row.requestedRevision,
    issuedAtMs,
    payload,
    prediction: value,
    details: details.data,
    configHash: selected.configHash,
    responseHash: forecast.trace.responseHash,
    engineSha256: forecast.trace.engineSha256,
    engineVersion: forecast.trace.engineVersion
  };
}

export async function readFrozenLearningForecast(
  db: Pick<Repository, "modelFitJob">,
  ownerId: string,
  seriesKey: string,
  jobId: string
) {
  const row = await db.modelFitJob.findFirst({
    where: { ...jobScope(ownerId, seriesKey), id: jobId },
    select: selection
  });
  if (!row) throw new LearningDualUnavailable("LEARNING_FORECAST_NOT_FOUND");
  return frozenForecast(row);
}

async function staleForecastReason(
  db: Repository,
  ownerId: string,
  seriesKey: string,
  payload: Extract<ReturnType<typeof parseLearningDualJob>, { stage: "forecast" }>
): Promise<string | null> {
  try {
    const study = await readLearningDualStudy(db, {
      ownerId, seriesKey, asOfMs: payload.authorizedAtMs,
      taskId: payload.taskId, taskVersion: payload.taskVersion
    });
    return study.evidenceDigest === payload.evidenceDigest ? null : "LEARNING_EVIDENCE_STALE";
  } catch (error) {
    if (error instanceof LearningDualUnavailable) return error.code;
    throw error;
  }
}

/** Owner projection excludes event payloads, raw traces and private evidence text. */
export async function readLearningDualProjection(
  db: Repository,
  ownerId: string,
  seriesKey: string,
  jobId?: string
) {
  const scope = jobScope(ownerId, seriesKey);
  const row = await db.modelFitJob.findFirst({
    where: {
      ...scope,
      ...(jobId ? { id: jobId } : {}),
      inputPayload: { path: ["stage"], equals: "forecast" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }],
    select: selection
  });
  if (!row) return null;
  const payload = parseLearningDualJob(row.inputPayload);
  const base = {
    jobId: row.id,
    modelCode: MODEL.code,
    modelVersion: MODEL.version,
    jobType: MODEL.jobType,
    subjectType: "learning" as const,
    subjectId: seriesKey,
    targetRef: payload.stage === "forecast" ? targetRef(payload) : null,
    adoptionAllowed: false as const,
    transfer: "unknown" as const
  };
  if (row.status !== "DONE") {
    const reasonCodes = row.lastError && /^(?:LEARNING_[A-Z0-9_]+|NATIVE_[A-Z0-9_]+|ASSISTANT_RESEARCH_[A-Z0-9_]+|cancelled_by_owner)$/u.test(row.lastError)
      ? [row.lastError]
      : [];
    return {
      ...base,
      status: row.status,
      reasonCodes,
      selection: null,
      forecast: null,
      score: null
    };
  }
  if (!await isAssistantResearchAuthorized(db, ownerId, {
    authorizedAtMs: payload.authorizedAtMs, goalRevisions: []
  })) {
    return {
      ...base, status: "UNAVAILABLE", reasonCodes: ["LEARNING_AUTHORIZATION_REVOKED"],
      selection: null, forecast: null, score: null
    };
  }
  if (payload.stage === "forecast") {
    const staleReason = await staleForecastReason(db, ownerId, seriesKey, payload);
    if (staleReason) {
      return {
        ...base, status: "STALE", reasonCodes: [staleReason],
        selection: null, forecast: null, score: null
      };
    }
  }
  try {
    const verified = validatedResult(row);
    const { outcome, first } = verified;
    const selected = selectionProjection(first);
    if (!selected) {
      if (outcome.executions.length !== 1) throw new LearningDualUnavailable("LEARNING_SELECTION_INVALID");
      return {
        ...base,
        status: first.result.status,
        reasonCodes: first.result.reasonCodes,
        selection: null,
        forecast: null,
        score: null
      };
    }
    const predicted = outcome.executions[1];
    if (!predicted) throw new LearningDualUnavailable("LEARNING_FORECAST_UNAVAILABLE");
    if (predicted.result.status !== "OK") {
      const details = predicted.result.output.details;
      if (
        payload.stage !== "forecast" || !payload.target.transfer ||
        predicted.result.status !== "INSUFFICIENT" ||
        !predicted.result.reasonCodes.includes("NO_INDEPENDENT_TRANSFER_EVIDENCE") ||
        predicted.result.output.prediction !== null || !details || typeof details !== "object" ||
        Array.isArray(details) || (details as Record<string, unknown>).transfer !== "unknown"
      ) throw new LearningDualUnavailable("LEARNING_FORECAST_UNAVAILABLE");
      return {
        ...base,
        status: "INSUFFICIENT" as const,
        reasonCodes: [...new Set([...first.result.reasonCodes, ...predicted.result.reasonCodes])],
        selection: selected,
        forecast: null,
        score: null
      };
    }
    const frozen = frozenForecast(row, verified);
    const scoreJob = await db.modelFitJob.findFirst({
      where: { ...scope, inputPayload: { path: ["forecastJobId"], equals: frozen.jobId } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      select: selection
    });
    let score = null;
    if (scoreJob) {
      const scoreInput = parseLearningDualJob(scoreJob.inputPayload);
      if (
        scoreInput.stage !== "score" || scoreInput.forecastJobId !== frozen.jobId ||
        scoreInput.forecastRevision !== frozen.revision ||
        scoreInput.forecastResponseHash !== frozen.responseHash
      ) throw new LearningDualUnavailable("LEARNING_RESULT_IDENTITY_MISMATCH");
      const scored = scoreJob.status === "DONE" ? validatedResult(scoreJob).first : null;
      if (scored) {
        const request = JSON.parse(scored.trace.requestText).payload.input;
        if (
          scored.trace.engineSha256 !== frozen.engineSha256 || scored.trace.engineVersion !== frozen.engineVersion ||
          canonicalJsonText(request.predictions) !== canonicalJsonText([frozen.prediction]) ||
          request.taskId !== frozen.payload.taskId || request.taskVersion !== frozen.payload.taskVersion
        ) throw new LearningDualUnavailable("LEARNING_RESULT_IDENTITY_MISMATCH");
      }
      const label = scored ? await readIndependentLearningLabel(db, {
        ownerId,
        seriesKey,
        asOfMs: Date.now(),
        issuedAtMs: frozen.issuedAtMs,
        taskId: frozen.payload.taskId,
        taskVersion: frozen.payload.taskVersion,
        target: frozen.prediction
      }).catch((error: unknown) => {
        if (error instanceof LearningDualUnavailable) return null;
        throw error;
      }) : null;
      const stale = scored && (!label || label.id !== scoreInput.labelId || label.revision !== scoreInput.labelRevision);
      score = {
        jobId: scoreJob.id,
        status: stale ? "STALE" : scored?.result.status ?? scoreJob.status,
        reasonCodes: stale ? ["LEARNING_LABEL_STALE"] : scored?.result.reasonCodes ?? [],
        metrics: stale ? null : scored?.result.metrics ?? null
      };
    }
    return {
      ...base,
      status: first.result.status,
      reasonCodes: first.result.reasonCodes,
      selection: selected,
      forecast: {
        ...frozen.prediction,
        issuedAtMs: frozen.issuedAtMs,
        configHash: frozen.configHash,
        details: frozen.details
      },
      score
    };
  } catch (error) {
    if (
      error instanceof LearningDualUnavailable ||
      (error instanceof Error && ["NATIVE_RESEARCH_OUTCOME_INVALID", "LEARNING_INPUT_INVALID"].includes(error.message))
    ) {
      return {
        ...base,
        status: "FAILED",
        reasonCodes: ["LEARNING_RESULT_UNVERIFIED"],
        selection: null,
        forecast: null,
        score: null
      };
    }
    throw error;
  }
}
