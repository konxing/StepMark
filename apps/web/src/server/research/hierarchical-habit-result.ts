import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText } from "../evidence-trace";
import { parseHierarchicalHabitJob } from "./hierarchical-habit-input";
import {
  HierarchicalHabitUnavailable,
  readHierarchicalStudy,
  readIndependentHierarchicalLabel
} from "./hierarchical-habit-repository";
import { validateNativeResearchBatch } from "./native-research-outcome";
import { isAssistantResearchAuthorized } from "./assistant-research-authorization";
import { HIERARCHICAL_HABIT_MODEL as MODEL } from "./research-job-definitions";

const ordinalDistribution = z.array(z.number().min(0).max(1)).length(5)
  .refine((values) => Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) <= 1e-6);
const prediction = z.strictObject({
  targetKey: z.string().min(1).max(128),
  predictAtMs: z.int().nonnegative(), targetFromMs: z.int().nonnegative(), targetThroughMs: z.int().nonnegative(),
  scale: z.literal("ordinal_0_4"), dimension: z.enum(["initiation", "execution"]),
  probabilities: ordinalDistribution, baselineProbabilities: ordinalDistribution
});

const selection = {
  id: true, status: true, subjectId: true, userId: true, result: true, inputPayload: true,
  requestedRevision: true, attempts: true, updatedAt: true, lastError: true,
  evidenceRevisionHash: true, requestHash: true, responseHash: true,
  modelVersion: true, engineVersion: true, engineSha256: true
} as const;
type StudyJob = Prisma.ModelFitJobGetPayload<{ select: typeof selection }>;
type Repository = Pick<
  Prisma.TransactionClient, "modelFitJob" | "habit" | "habitReflection" | "modelVersion" | "user" | "$queryRaw"
>;

function jobScope(ownerId: string, habitId: string) {
  return { userId: ownerId, subjectType: "habit", subjectId: habitId, jobType: MODEL.jobType, modelCode: MODEL.code };
}

function validatedResult(row: StudyJob) {
  const validated = validateNativeResearchBatch({
    ...jobScope(row.userId, row.subjectId), inputPayload: row.inputPayload,
    fence: { jobId: row.id, attempt: row.attempts, requestedRevision: row.requestedRevision, leaseToken: "" }
  }, row.result);
  const { first, outcome } = validated;
  if (
    row.requestHash !== first.trace.requestHash || row.responseHash !== first.trace.responseHash ||
    row.evidenceRevisionHash !== outcome.inputRevisionHash ||
    row.modelVersion !== `${MODEL.code}@${MODEL.version}` || row.engineVersion !== first.trace.engineVersion ||
    row.engineSha256 !== first.trace.engineSha256
  ) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_RESULT_IDENTITY_MISMATCH");
  }
  return validated;
}

function frozenForecast(row: StudyJob, verified?: ReturnType<typeof validatedResult>) {
  const payload = parseHierarchicalHabitJob(row.inputPayload);
  if (row.status !== "DONE" || payload.stage !== "forecast") {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_UNAVAILABLE");
  }
  const { first, outcome } = verified ?? validatedResult(row);
  const forecast = outcome.executions[1];
  const parsed = prediction.safeParse(forecast?.result.output.prediction);
  if (!forecast || forecast.result.status !== "OK" || !parsed.success) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_UNAVAILABLE");
  }
  const value = parsed.data;
  const issuedAtMs = row.updatedAt.getTime();
  if (
    value.targetKey !== row.id || value.dimension !== payload.dimension ||
    value.targetFromMs !== payload.target.targetFromMs || value.targetThroughMs !== payload.target.targetThroughMs ||
    !(payload.authorizedAtMs <= value.predictAtMs && value.predictAtMs <= Date.parse(forecast.trace.finishedAt) &&
      Date.parse(forecast.trace.finishedAt) <= issuedAtMs && issuedAtMs < value.targetFromMs)
  ) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_NOT_FORWARD");
  }
  return {
    jobId: row.id, revision: row.requestedRevision, issuedAtMs, payload, prediction: value,
    configHash: first.result.output.configHash as string,
    responseHash: forecast.trace.responseHash, engineSha256: forecast.trace.engineSha256,
    engineVersion: forecast.trace.engineVersion
  };
}

export async function readFrozenHierarchicalForecast(
  db: Pick<Repository, "modelFitJob">, ownerId: string, habitId: string, jobId: string
) {
  const row = await db.modelFitJob.findFirst({ where: { ...jobScope(ownerId, habitId), id: jobId }, select: selection });
  if (!row) throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_NOT_FOUND");
  return frozenForecast(row);
}

async function staleForecastReason(
  db: Repository,
  ownerId: string,
  habitId: string,
  payload: Extract<ReturnType<typeof parseHierarchicalHabitJob>, { stage: "forecast" }>
): Promise<string | null> {
  try {
    const study = await readHierarchicalStudy(db, {
      ownerId, targetId: habitId, asOfMs: payload.authorizedAtMs,
      calibrationVersion: payload.calibrationVersion, dimension: payload.dimension, topics: payload.topics
    });
    return study.calibrationDigest === payload.calibrationDigest && study.evidenceDigest === payload.evidenceDigest
      ? null
      : "HIERARCHICAL_EVIDENCE_STALE";
  } catch (error) {
    if (error instanceof HierarchicalHabitUnavailable ||
        (error instanceof Error && error.message === "RESEARCH_HABIT_NOT_FOUND")) {
      return error instanceof HierarchicalHabitUnavailable ? error.code : "HIERARCHICAL_EVIDENCE_STALE";
    }
    throw error;
  }
}

/** Owner projection reads the persisted envelopes and does not expose research inputs. */
export async function readHierarchicalHabitProjection(
  db: Repository & Pick<Prisma.TransactionClient, "habit" | "habitReflection">,
  ownerId: string,
  habitId: string,
  jobId?: string
) {
  const scope = jobScope(ownerId, habitId);
  const row = await db.modelFitJob.findFirst({
    where: {
      ...scope,
      ...(jobId ? { id: jobId } : {}),
      inputPayload: { path: ["stage"], equals: "forecast" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: selection
  });
  if (!row) return null;
  const base = { jobId: row.id, modelCode: MODEL.code, adoptionAllowed: false as const };
  if (row.status !== "DONE") {
    const reasonCodes = row.lastError && /^(?:HIERARCHICAL_[A-Z0-9_]+|NATIVE_[A-Z0-9_]+|cancelled_by_owner)$/u.test(row.lastError)
      ? [row.lastError] : [];
    return { ...base, status: row.status, forecast: null, score: null, reasonCodes };
  }
  const payload = parseHierarchicalHabitJob(row.inputPayload);
  if (!await isAssistantResearchAuthorized(db, ownerId, {
    authorizedAtMs: payload.authorizedAtMs, goalRevisions: []
  })) {
    return {
      ...base, status: "UNAVAILABLE", forecast: null, score: null,
      reasonCodes: ["HIERARCHICAL_AUTHORIZATION_REVOKED"]
    };
  }
  if (payload.stage === "forecast") {
    const staleReason = await staleForecastReason(db, ownerId, habitId, payload);
    if (staleReason) {
      return { ...base, status: "STALE", forecast: null, score: null, reasonCodes: [staleReason] };
    }
  }
  try {
    const verified = validatedResult(row);
    const { outcome, first } = verified;
    if (outcome.executions.length === 1) {
      const status = first.result.status === "OK" ? "INSUFFICIENT" : first.result.status;
      const reasonCodes = first.result.status === "OK" ? ["HIERARCHICAL_TRANSFER_NOT_SUPPORTED"] : first.result.reasonCodes;
      return { ...base, status, forecast: null, score: null, reasonCodes };
    }
    const frozen = frozenForecast(row, verified);
    const scoreJob = await db.modelFitJob.findFirst({
      where: { ...scope, inputPayload: { path: ["forecastJobId"], equals: frozen.jobId } },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }], select: selection
    });
    let score = null;
    if (scoreJob) {
      const scoreInput = parseHierarchicalHabitJob(scoreJob.inputPayload);
      if (scoreInput.stage !== "score" || scoreInput.forecastJobId !== frozen.jobId ||
          scoreInput.forecastRevision !== frozen.revision || scoreInput.forecastResponseHash !== frozen.responseHash) {
        throw new HierarchicalHabitUnavailable("HIERARCHICAL_RESULT_IDENTITY_MISMATCH");
      }
      const scored = scoreJob.status === "DONE" ? validatedResult(scoreJob).first : null;
      if (scored && (
        scored.trace.engineSha256 !== frozen.engineSha256 ||
        canonicalJsonText(JSON.parse(scored.trace.requestText).payload.input.predictions) !== canonicalJsonText([frozen.prediction])
      )) throw new HierarchicalHabitUnavailable("HIERARCHICAL_RESULT_IDENTITY_MISMATCH");
      const label = scored ? await readIndependentHierarchicalLabel(db, {
        ownerId, habitId, asOfMs: Date.now(), issuedAtMs: frozen.issuedAtMs,
        dimension: frozen.payload.dimension, target: frozen.prediction
      }).catch((error: unknown) => {
        if (error instanceof HierarchicalHabitUnavailable ||
            (error instanceof Error && error.message === "RESEARCH_HABIT_NOT_FOUND")) return null;
        throw error;
      }) : null;
      const stale = scored && (!label || label.id !== scoreInput.labelId || label.revision !== scoreInput.labelRevision);
      score = {
        jobId: scoreJob.id, status: stale ? "STALE" : scored?.result.status ?? scoreJob.status,
        metrics: stale ? null : scored?.result.metrics ?? null
      };
    }
    return {
      ...base, status: "OK", reasonCodes: first.result.reasonCodes,
      forecast: { ...frozen.prediction, issuedAtMs: frozen.issuedAtMs, configHash: frozen.configHash },
      score
    };
  } catch (error) {
    if (error instanceof HierarchicalHabitUnavailable ||
        (error instanceof Error && ["NATIVE_RESEARCH_OUTCOME_INVALID", "HIERARCHICAL_INPUT_INVALID"].includes(error.message))) {
      return { ...base, status: "FAILED", forecast: null, score: null, reasonCodes: ["HIERARCHICAL_RESULT_UNVERIFIED"] };
    }
    throw error;
  }
}
