import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import type { AbilityContextJob } from "./ability-context-input";
import {
  AbilityContextUnavailable,
  readAbilityContextStudy,
  readAbilityContextTarget,
  readIndependentAbilityContextLabel
} from "./ability-context-repository";
import { readFrozenAbilityContextForecast } from "./ability-context-result";
import {
  executeResearchStage,
  requireResearchCapability,
  type NativeResearchBatchOutcome,
  type NativeResearchExecution,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import { ABILITY_CONTEXT_MODEL as MODEL } from "./research-job-definitions";
import type { AbilityCode } from "./research-capabilities";

type Repository = Pick<
  Prisma.TransactionClient,
  "modelFitJob" | "workEvidence" | "task" | "modelVersion" | "quantStateSnapshot" | "$queryRaw"
>;
type StudyScope = { ownerId: string; abilityCode: AbilityCode };

const contextScales = {
  fatigue: { min: 0, max: 10, unit: "scale_0_10" },
  stress: { min: 0, max: 10, unit: "scale_0_10" },
  energy: { min: 0, max: 10, unit: "scale_0_10" }
} as const;

export async function readScorableAbilityContextForecast(
  db: Repository,
  input: StudyScope & { forecastJobId: string; asOfMs: number }
) {
  const frozen = await readFrozenAbilityContextForecast(db, input.ownerId, input.abilityCode, input.forecastJobId);
  const historical = {
    ...frozen.payload,
    ownerId: input.ownerId,
    abilityCode: input.abilityCode,
    asOfMs: frozen.payload.authorizedAtMs
  };
  const study = await readAbilityContextStudy(db, historical);
  const target = await readAbilityContextTarget(db, historical);
  if (
    study.calibrationDigest !== frozen.payload.calibrationDigest ||
    study.evidenceDigest !== frozen.payload.evidenceDigest ||
    target.contextDigest !== frozen.payload.contextDigest ||
    target.revision !== frozen.payload.targetContextRevision
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_STUDY_STALE");
  const label = await readIndependentAbilityContextLabel(db, {
    ownerId: input.ownerId,
    abilityCode: input.abilityCode,
    taskId: frozen.payload.taskId,
    taskVersion: frozen.payload.taskVersion,
    asOfMs: input.asOfMs,
    issuedAtMs: frozen.issuedAtMs,
    target: frozen.prediction
  });
  return { frozen, label, dataOrigin: study.dataOrigin };
}

export async function runAbilityContext(
  db: Repository,
  input: StudyScope & { job: AbilityContextJob; jobId: string; asOfMs: number },
  runtime: ResearchNativeRuntime
): Promise<NativeResearchBatchOutcome> {
  const { job } = input;
  if (job.authorizedAtMs > input.asOfMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_AUTHORIZATION_NOT_YET_VALID");
  }
  const version = await requireResearchCapability(runtime, {
    modelCode: MODEL.code, mode: MODEL.mode, stages: MODEL.stages
  });
  const executions: NativeResearchExecution[] = [];
  function stageContext(revision: Record<string, unknown>) {
    const inputRevisionText = canonicalJsonText({ format: "stepmark-ability-context-v1", ...revision });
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
    const { frozen, label, dataOrigin } = await readScorableAbilityContextForecast(db, {
      ...input, forecastJobId: job.forecastJobId
    });
    if (
      job.forecastRevision !== frozen.revision || job.forecastResponseHash !== frozen.responseHash ||
      job.labelId !== label.id || job.labelRevision !== label.revision
    ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_SCORE_INPUT_STALE");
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
      throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_ENGINE_MISMATCH");
    }
    executions.push(scored);
    return stage.outcome;
  }

  if (Date.now() >= job.target.targetFromMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_WINDOW_STARTED");
  }
  const scope = { ...job, ownerId: input.ownerId, abilityCode: input.abilityCode, asOfMs: job.authorizedAtMs };
  const study = await readAbilityContextStudy(db, scope);
  const targetContext = await readAbilityContextTarget(db, scope);
  if (
    study.calibrationDigest !== job.calibrationDigest || study.evidenceDigest !== job.evidenceDigest ||
    targetContext.contextDigest !== job.contextDigest || targetContext.revision !== job.targetContextRevision
  ) throw new AbilityContextUnavailable("ABILITY_CONTEXT_STUDY_STALE");
  const stage = stageContext({
    stage: "forecast", abilityCode: input.abilityCode, taskId: job.taskId, taskVersion: job.taskVersion,
    target: job.target, trainingCutoffMs: job.authorizedAtMs,
    calibrationDigest: study.calibrationDigest, evidenceDigest: study.evidenceDigest,
    contextEvidenceId: targetContext.id, contextRevision: targetContext.revision,
    contextDigest: targetContext.contextDigest
  });
  const selected = await executeResearchStage(runtime, {
    ...stage.reference, stage: "select", purpose: "select", asOfMs: job.authorizedAtMs,
    dataOrigin: study.dataOrigin,
    input: {
      participantKey: "owner", seriesKey: `ability.${input.abilityCode}`,
      taskId: job.taskId, taskVersion: job.taskVersion,
      baseline: study.profile.baseline, features: ["sleep", "fatigue"], contextScales,
      ridgeLambda: 0.1, ratings: study.ratings
    }
  });
  executions.push(selected);
  if (selected.result.status !== "OK") return stage.outcome;

  const { configHash, locked } = selected.result.output;
  if (
    selected.result.output.baselineModified !== false ||
    typeof configHash !== "string" || !/^[a-f0-9]{64}$/u.test(configHash) ||
    !locked || typeof locked !== "object" || Array.isArray(locked) ||
    (locked as Record<string, unknown>).configHash !== configHash ||
    (locked as Record<string, unknown>).theta !== study.profile.baseline.theta ||
    (locked as Record<string, unknown>).taskId !== job.taskId ||
    (locked as Record<string, unknown>).taskVersion !== job.taskVersion ||
    (locked as Record<string, unknown>).calibrationVersion !== study.profile.baseline.calibrationVersion
  ) throw new Error("ABILITY_CONTEXT_SELECT_LOCK_INVALID");

  const predictAtMs = Date.now();
  if (predictAtMs >= job.target.targetFromMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_WINDOW_STARTED");
  }
  const predicted = await executeResearchStage(runtime, {
    ...stage.reference, stage: "predict", purpose: "forecast", asOfMs: predictAtMs,
    dataOrigin: study.dataOrigin, lockedFrom: selected.trace,
    input: {
      participantKey: "owner", seriesKey: `ability.${input.abilityCode}`,
      taskId: job.taskId, taskVersion: job.taskVersion,
      target: {
        targetKey: input.jobId, participantKey: "owner", seriesKey: `ability.${input.abilityCode}`,
        predictAtMs, targetFromMs: job.target.targetFromMs,
        targetThroughMs: job.target.targetThroughMs, scale: "ordinal_0_4"
      },
      context: targetContext.context, marginalizeMissing: true, locked
    }
  });
  executions.push(predicted);
  if (Date.now() >= job.target.targetFromMs) {
    throw new AbilityContextUnavailable("ABILITY_CONTEXT_FORECAST_WINDOW_STARTED");
  }
  if (predicted.result.status === "OK") {
    const details = predicted.result.output.details;
    if (
      predicted.result.output.configHash !== configHash || !details || typeof details !== "object" ||
      (details as Record<string, unknown>).longTermThetaModified !== false ||
      (details as Record<string, unknown>).longTermTheta !== study.profile.baseline.theta
    ) throw new Error("ABILITY_CONTEXT_PREDICTION_IDENTITY_MISMATCH");
  }
  return stage.outcome;
}
