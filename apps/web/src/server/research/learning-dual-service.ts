import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { LearningDualJob } from "./learning-dual-input";
import {
  LearningDualUnavailable,
  readIndependentLearningLabel,
  readLearningDualStudy
} from "./learning-dual-repository";
import { readFrozenLearningForecast } from "./learning-dual-result";
import {
  executeResearchStage,
  requireResearchCapability,
  type NativeResearchBatchOutcome,
  type NativeResearchExecution,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import { LEARNING_DUAL_MODEL as MODEL } from "./research-job-definitions";

type Repository = Pick<Prisma.TransactionClient, "modelFitJob" | "workEvidence" | "task" | "$queryRaw">;
type StudyScope = { ownerId: string; seriesKey: string };

export async function readScorableLearningForecast(
  db: Repository,
  input: StudyScope & { forecastJobId: string; asOfMs: number }
) {
  const frozen = await readFrozenLearningForecast(db, input.ownerId, input.seriesKey, input.forecastJobId);
  const historical = {
    ...frozen.payload,
    ownerId: input.ownerId,
    seriesKey: input.seriesKey,
    asOfMs: frozen.payload.authorizedAtMs
  };
  const study = await readLearningDualStudy(db, historical);
  if (study.evidenceDigest !== frozen.payload.evidenceDigest) {
    throw new LearningDualUnavailable("LEARNING_STUDY_STALE");
  }
  const label = await readIndependentLearningLabel(db, {
    ownerId: input.ownerId,
    seriesKey: input.seriesKey,
    taskId: frozen.payload.taskId,
    taskVersion: frozen.payload.taskVersion,
    asOfMs: input.asOfMs,
    issuedAtMs: frozen.issuedAtMs,
    target: frozen.prediction
  });
  if (label.dataOrigin !== study.dataOrigin) throw new LearningDualUnavailable("LEARNING_DATA_ORIGIN_MIXED");
  return { frozen, label, dataOrigin: study.dataOrigin };
}

function selectedLock(
  selected: NativeResearchExecution,
  job: Extract<LearningDualJob, { stage: "forecast" }>
) {
  const output = selected.result.output;
  const { configHash, locked, chosenModel, dualIdentifiable } = output;
  if (selected.result.status === "INSUFFICIENT" && locked === null && configHash === null) return null;
  const lock = locked && typeof locked === "object" && !Array.isArray(locked)
    ? locked as Record<string, unknown>
    : null;
  const continuingStatus = selected.result.status === "OK" || (
    selected.result.status === "INSUFFICIENT" && chosenModel === "single" &&
    selected.result.reasonCodes.some((code) =>
      code === "DUAL_SCALE_NOT_IDENTIFIABLE" || code === "DUAL_NOT_BETTER_THAN_SINGLE"
    )
  );
  if (
    !continuingStatus || (chosenModel !== "single" && chosenModel !== "dual") ||
    typeof dualIdentifiable !== "boolean" || typeof configHash !== "string" ||
    !/^[a-f0-9]{64}$/u.test(configHash) || !lock || lock.configHash !== configHash ||
    lock.configHashAlgorithm !== "sha256" || lock.model !== MODEL.code || lock.stateModel !== chosenModel ||
    lock.taskId !== job.taskId || lock.taskVersion !== job.taskVersion ||
    lock.trainingCutoffMs !== job.authorizedAtMs
  ) throw new Error("LEARNING_SELECT_LOCK_INVALID");
  return { configHash, locked, chosenModel };
}

export async function runLearningDual(
  db: Repository,
  input: StudyScope & { job: LearningDualJob; jobId: string; asOfMs: number },
  runtime: ResearchNativeRuntime
): Promise<NativeResearchBatchOutcome> {
  const { job } = input;
  if (job.authorizedAtMs > input.asOfMs) {
    throw new LearningDualUnavailable("LEARNING_AUTHORIZATION_NOT_YET_VALID");
  }
  const version = await requireResearchCapability(runtime, {
    modelCode: MODEL.code,
    mode: MODEL.mode,
    stages: MODEL.stages
  });
  const executions: NativeResearchExecution[] = [];
  function stageContext(revision: Record<string, unknown>) {
    const inputRevisionText = canonicalJsonText({ format: "stepmark-learning-dual-v1", ...revision });
    const inputRevisionHash = sha256Text(inputRevisionText);
    const inputRevision = `sha256:${inputRevisionHash}`;
    return {
      reference: { jobId: input.jobId, modelCode: MODEL.code, mode: MODEL.mode, inputRevision },
      outcome: {
        kind: "native_research_batch",
        modelCode: MODEL.code,
        mode: MODEL.mode,
        modelVersion: version,
        adoptionAllowed: false,
        inputRevision,
        inputRevisionHash,
        inputRevisionText,
        executions
      } as const
    };
  }

  if (job.stage === "score") {
    const { frozen, label, dataOrigin } = await readScorableLearningForecast(db, {
      ...input,
      forecastJobId: job.forecastJobId
    });
    if (
      job.forecastRevision !== frozen.revision || job.forecastResponseHash !== frozen.responseHash ||
      job.labelId !== label.id || job.labelRevision !== label.revision
    ) throw new LearningDualUnavailable("LEARNING_SCORE_INPUT_STALE");
    const stage = stageContext({
      stage: "score",
      forecastJobId: frozen.jobId,
      forecastRevision: frozen.revision,
      forecastResponseHash: frozen.responseHash,
      configHash: frozen.configHash,
      labelId: label.id,
      labelRevision: label.revision,
      label: label.dto
    });
    const scored = await executeResearchStage(runtime, {
      ...stage.reference,
      stage: "score",
      purpose: "score",
      asOfMs: input.asOfMs,
      dataOrigin,
      input: {
        predictions: [frozen.prediction],
        labels: [label.dto],
        taskId: frozen.payload.taskId,
        taskVersion: frozen.payload.taskVersion
      }
    });
    if (scored.result.status !== "OK") throw new LearningDualUnavailable("LEARNING_SCORE_FAILED");
    if (scored.trace.engineSha256 !== frozen.engineSha256 || scored.trace.engineVersion !== frozen.engineVersion) {
      throw new LearningDualUnavailable("LEARNING_FORECAST_ENGINE_MISMATCH");
    }
    executions.push(scored);
    return stage.outcome;
  }

  if (Date.now() >= job.target.targetFromMs) {
    throw new LearningDualUnavailable("LEARNING_FORECAST_WINDOW_STARTED");
  }
  const scope = { ...job, ownerId: input.ownerId, seriesKey: input.seriesKey, asOfMs: job.authorizedAtMs };
  const study = await readLearningDualStudy(db, scope);
  if (study.evidenceDigest !== job.evidenceDigest) throw new LearningDualUnavailable("LEARNING_STUDY_STALE");
  const stage = stageContext({
    stage: "forecast",
    seriesKey: input.seriesKey,
    taskId: job.taskId,
    taskVersion: job.taskVersion,
    target: job.target,
    trainingCutoffMs: job.authorizedAtMs,
    evidenceDigest: study.evidenceDigest
  });
  const selected = await executeResearchStage(runtime, {
    ...stage.reference,
    stage: "select",
    purpose: "select",
    asOfMs: job.authorizedAtMs,
    dataOrigin: study.dataOrigin,
    input: {
      participantKey: "owner",
      seriesKey: input.seriesKey,
      taskId: job.taskId,
      taskVersion: job.taskVersion,
      events: study.events,
      initial: { f: 0, s: 0 },
      fixed: { guess: 0.1, lapse: 0.1 }
    }
  });
  executions.push(selected);
  const selection = selectedLock(selected, job);
  if (!selection) return stage.outcome;

  const predictAtMs = Date.now();
  if (predictAtMs >= job.target.targetFromMs) {
    throw new LearningDualUnavailable("LEARNING_FORECAST_WINDOW_STARTED");
  }
  const transfer = job.target.transfer === true;
  const predicted = await executeResearchStage(runtime, {
    ...stage.reference,
    stage: "predict",
    purpose: "forecast",
    asOfMs: predictAtMs,
    dataOrigin: study.dataOrigin,
    lockedFrom: selected.trace,
    input: {
      participantKey: "owner",
      seriesKey: input.seriesKey,
      taskId: job.taskId,
      taskVersion: job.taskVersion,
      events: study.events,
      target: {
        targetKey: input.jobId,
        participantKey: "owner",
        seriesKey: input.seriesKey,
        predictAtMs,
        targetFromMs: job.target.targetFromMs,
        targetThroughMs: job.target.targetThroughMs,
        scale: "binary",
        ...(transfer ? {
          transfer: true,
          taskId: job.target.taskId!,
          taskVersion: job.target.taskVersion!
        } : {
          taskId: job.taskId,
          taskVersion: job.taskVersion
        })
      },
      locked: selection.locked
    }
  });
  executions.push(predicted);
  if (Date.now() >= job.target.targetFromMs) {
    throw new LearningDualUnavailable("LEARNING_FORECAST_WINDOW_STARTED");
  }
  const details = predicted.result.output.details;
  if (predicted.result.status === "OK") {
    if (
      transfer || predicted.result.output.configHash !== selection.configHash ||
      !details || typeof details !== "object" || Array.isArray(details) ||
      (details as Record<string, unknown>).configHash !== selection.configHash ||
      (details as Record<string, unknown>).stateModel !== selection.chosenModel ||
      (details as Record<string, unknown>).transfer !== "trained_task_only"
    ) throw new Error("LEARNING_PREDICTION_IDENTITY_MISMATCH");
  } else if (
    !transfer || predicted.result.status !== "INSUFFICIENT" ||
    !predicted.result.reasonCodes.includes("NO_INDEPENDENT_TRANSFER_EVIDENCE") ||
    predicted.result.output.prediction !== null || !details || typeof details !== "object" ||
    Array.isArray(details) || (details as Record<string, unknown>).transfer !== "unknown"
  ) throw new Error("LEARNING_PREDICTION_FAILED");
  return stage.outcome;
}
