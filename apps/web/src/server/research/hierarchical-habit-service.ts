import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { HierarchicalHabitJob } from "./hierarchical-habit-input";
import {
  HierarchicalHabitUnavailable, readHierarchicalStudy, readIndependentHierarchicalLabel
} from "./hierarchical-habit-repository";
import { readFrozenHierarchicalForecast } from "./hierarchical-habit-result";
import {
  executeResearchStage, requireResearchCapability,
  type NativeResearchBatchOutcome, type NativeResearchExecution, type ResearchNativeRuntime
} from "./native-research-outcome";
import { HIERARCHICAL_HABIT_MODEL as MODEL } from "./research-job-definitions";

type Repository = Pick<Prisma.TransactionClient, "habit" | "habitReflection" | "modelVersion" | "modelFitJob" | "$queryRaw">;
type StudyScope = { ownerId: string; targetId: string };

export async function readScorableHierarchicalForecast(
  db: Repository,
  input: StudyScope & { forecastJobId: string; asOfMs: number }
) {
  const frozen = await readFrozenHierarchicalForecast(db, input.ownerId, input.targetId, input.forecastJobId);
  const study = await readHierarchicalStudy(db, { ...frozen.payload, ...input, asOfMs: frozen.payload.authorizedAtMs });
  if (study.calibrationDigest !== frozen.payload.calibrationDigest || study.evidenceDigest !== frozen.payload.evidenceDigest) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_STUDY_STALE");
  }
  const label = await readIndependentHierarchicalLabel(db, {
    ownerId: input.ownerId, habitId: input.targetId, asOfMs: input.asOfMs,
    dimension: frozen.payload.dimension, issuedAtMs: frozen.issuedAtMs, target: frozen.prediction
  });
  return { frozen, label, dataOrigin: study.profile.dataOrigin };
}

export async function runHierarchicalHabit(
  db: Repository,
  input: StudyScope & { job: HierarchicalHabitJob; jobId: string; asOfMs: number },
  runtime: ResearchNativeRuntime
): Promise<NativeResearchBatchOutcome> {
  const { job } = input;
  if (job.authorizedAtMs > input.asOfMs) throw new HierarchicalHabitUnavailable("HIERARCHICAL_AUTHORIZATION_NOT_YET_VALID");
  const version = await requireResearchCapability(runtime, { modelCode: MODEL.code, mode: MODEL.mode, stages: MODEL.stages });
  const executions: NativeResearchExecution[] = [];
  function stageContext(revision: Record<string, unknown>) {
    const inputRevisionText = canonicalJsonText({ format: "stepmark-hierarchical-habit-v1", ...revision });
    const inputRevisionHash = sha256Text(inputRevisionText);
    const inputRevision = `sha256:${inputRevisionHash}`;
    return {
      reference: { jobId: input.jobId, modelCode: MODEL.code, mode: MODEL.mode, inputRevision },
      outcome: {
        kind: "native_research_batch", modelCode: MODEL.code, mode: MODEL.mode, modelVersion: version,
        adoptionAllowed: false, inputRevision, inputRevisionHash, inputRevisionText, executions
      } as const
    };
  }
  if (job.stage === "score") {
    const { frozen, label, dataOrigin } = await readScorableHierarchicalForecast(db, {
      ...input, forecastJobId: job.forecastJobId
    });
    if (job.forecastRevision !== frozen.revision || job.forecastResponseHash !== frozen.responseHash ||
        job.labelId !== label.id || job.labelRevision !== label.revision) {
      throw new HierarchicalHabitUnavailable("HIERARCHICAL_SCORE_INPUT_STALE");
    }
    const stage = stageContext({
      stage: "score", forecastJobId: frozen.jobId, forecastRevision: frozen.revision,
      forecastResponseHash: frozen.responseHash, configHash: frozen.configHash,
      labelId: label.id, labelRevision: label.revision, label: label.dto
    });
    const scored = await executeResearchStage(runtime, {
      ...stage.reference, stage: "score", purpose: "score", asOfMs: input.asOfMs, dataOrigin,
      input: { predictions: [frozen.prediction], labels: [label.dto] }
    });
    if (scored.trace.engineSha256 !== frozen.engineSha256 || scored.trace.engineVersion !== frozen.engineVersion) {
      throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_ENGINE_MISMATCH");
    }
    executions.push(scored);
    return stage.outcome;
  }

  if (Date.now() >= job.target.targetFromMs) throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_WINDOW_STARTED");
  const study = await readHierarchicalStudy(db, { ...job, ...input, asOfMs: job.authorizedAtMs });
  if (study.calibrationDigest !== job.calibrationDigest || study.evidenceDigest !== job.evidenceDigest) {
    throw new HierarchicalHabitUnavailable("HIERARCHICAL_STUDY_STALE");
  }
  const stage = stageContext({
    stage: "forecast", targetId: input.targetId, window: job.target, trainingCutoffMs: job.authorizedAtMs,
    calibrationDigest: study.calibrationDigest, evidenceDigest: study.evidenceDigest, dimension: job.dimension
  });
  const dataOrigin = study.profile.dataOrigin;
  const selected = await executeResearchStage(runtime, {
    ...stage.reference, stage: "select", purpose: "select", asOfMs: job.authorizedAtMs, dataOrigin,
    input: { participantKey: "owner", targetTopicKey: input.targetId, topics: study.topics }
  });
  executions.push(selected);
  if (selected.result.status !== "OK") return stage.outcome;
  const transfer = selected.result.output.transferEvaluation as { improvesBaseline?: boolean; ratesSource?: string } | undefined;
  if (transfer?.improvesBaseline !== true || transfer.ratesSource !== "transfer") return stage.outcome;
  const { configHash, locked } = selected.result.output;
  if (typeof configHash !== "string" || !/^[a-f0-9]{64}$/u.test(configHash) ||
      !locked || typeof locked !== "object" || Array.isArray(locked) ||
      (locked as Record<string, unknown>).configHash !== configHash) throw new Error("HIERARCHICAL_SELECT_LOCK_INVALID");

  const predictAtMs = Date.now();
  const { plannedTransition, targetFromMs, targetThroughMs } = job.target;
  if (predictAtMs >= targetFromMs) throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_WINDOW_STARTED");
  const predicted = await executeResearchStage(runtime, {
    ...stage.reference, stage: "predict", purpose: "forecast", asOfMs: predictAtMs, dataOrigin,
    lockedFrom: selected.trace,
    input: {
      participantKey: "owner", seriesKey: study.target.seriesKey, topicKey: input.targetId, dimension: job.dimension,
      ratings: study.target.ratings, plannedTransition, locked,
      target: { targetKey: input.jobId, predictAtMs, targetFromMs, targetThroughMs, scale: "ordinal_0_4" }
    }
  });
  if (Date.now() >= targetFromMs) throw new HierarchicalHabitUnavailable("HIERARCHICAL_FORECAST_WINDOW_STARTED");
  if (predicted.result.status !== "OK" || predicted.result.output.configHash !== configHash) {
    throw new Error("HIERARCHICAL_PREDICTION_FAILED");
  }
  executions.push(predicted);
  return stage.outcome;
}
