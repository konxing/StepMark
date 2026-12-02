import type { Prisma } from "@/generated/prisma/client";
import type { DataOrigin } from "@stepmark/core/ai-native";
import {
  executeResearchStage,
  persistNativeResearchOutcome,
  requireResearchCapability,
  type NativeResearchBatchOutcome,
  type NativeResearchExecution,
  type ResearchJobFence,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import {
  readPredictionFusionSnapshot,
  type PredictionFusionSnapshot
} from "./prediction-fusion-repository";

export const PREDICTION_FUSION_MODEL_CODE = "stacking-time-v1" as const;

export type PredictionFusionResearchInput = Readonly<{
  userId: string;
  habitId: string;
  jobId: string;
  asOfMs: number;
  dataOrigin?: DataOrigin;
}>;

export type PredictionFusionRunInput = Readonly<{
  jobId: string;
  asOfMs: number;
  dataOrigin?: DataOrigin;
}>;

export type PredictionFusionOutcome = NativeResearchBatchOutcome & Readonly<{
  modelCode: typeof PREDICTION_FUSION_MODEL_CODE;
  mode: "fusion";
}>;

function lockedConfig(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  const configHash = (value as Record<string, unknown>).configHash;
  if (typeof configHash !== "string" || !/^[0-9a-f]{64}$/u.test(configHash)) {
    throw new Error("NATIVE_INVALID_RESPONSE");
  }
  return value as Record<string, unknown>;
}

/** Executes all three stages without modifying the source PredictionRecords. */
export async function runPredictionFusionSnapshot(
  snapshot: PredictionFusionSnapshot,
  input: PredictionFusionRunInput,
  runtime: ResearchNativeRuntime
): Promise<PredictionFusionOutcome> {
  const modelVersion = await requireResearchCapability(runtime, {
    modelCode: PREDICTION_FUSION_MODEL_CODE,
    mode: "fusion",
    stages: ["select", "predict", "score"]
  });
  const common = {
    jobId: input.jobId,
    modelCode: PREDICTION_FUSION_MODEL_CODE,
    mode: "fusion",
    inputRevision: snapshot.inputRevision,
    asOfMs: input.asOfMs,
    dataOrigin: input.dataOrigin ?? "authorized_product_sample"
  } as const;
  const executions: NativeResearchExecution[] = [];
  const selected = await executeResearchStage(runtime, {
    ...common,
    purpose: "select",
    stage: "select",
    input: {
      targets: snapshot.targets,
      incumbentId: snapshot.incumbentId,
      split: { trainFraction: 0.5 },
      ridgeStrength: 0.01
    }
  });
  executions.push(selected);
  if (selected.result.status !== "OK") {
    return {
      kind: "native_research_batch",
      modelCode: PREDICTION_FUSION_MODEL_CODE,
      modelVersion,
      mode: "fusion",
      inputRevision: snapshot.inputRevision,
      inputRevisionText: snapshot.inputRevisionText,
      inputRevisionHash: snapshot.inputRevisionHash,
      adoptionAllowed: false,
      executions
    };
  }
  const locked = lockedConfig(selected.result.output.locked);
  const unlabeledTargets = snapshot.targets.map((target) => ({
    targetKey: target.targetKey,
    predictAtMs: target.predictAtMs,
    targetFromMs: target.targetFromMs,
    targetThroughMs: target.targetThroughMs,
    scale: target.scale,
    candidates: target.candidates
  }));
  executions.push(await executeResearchStage(runtime, {
    ...common,
    purpose: "predict",
    stage: "predict",
    input: { targets: unlabeledTargets, locked }
  }));
  executions.push(await executeResearchStage(runtime, {
    ...common,
    purpose: "score",
    stage: "score",
    input: { targets: snapshot.targets, locked }
  }));
  return {
    kind: "native_research_batch",
    modelCode: PREDICTION_FUSION_MODEL_CODE,
    modelVersion,
    mode: "fusion",
    inputRevision: snapshot.inputRevision,
    inputRevisionText: snapshot.inputRevisionText,
    inputRevisionHash: snapshot.inputRevisionHash,
    adoptionAllowed: false,
    executions
  };
}

export async function runPredictionFusionResearch(
  db: Pick<Prisma.TransactionClient, "habit" | "predictionRecord">,
  input: PredictionFusionResearchInput,
  runtime: ResearchNativeRuntime
): Promise<PredictionFusionOutcome> {
  const snapshot = await readPredictionFusionSnapshot(db, input);
  return runPredictionFusionSnapshot(snapshot, input, runtime);
}

export async function persistPredictionFusionOutcome(
  db: Pick<Prisma.TransactionClient, "modelFitJob">,
  input: Readonly<{ userId: string; habitId: string; fence: ResearchJobFence }>,
  outcome: PredictionFusionOutcome
): Promise<Readonly<{ persisted: boolean }>> {
  return persistNativeResearchOutcome(db, {
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId,
    jobType: "prediction_fusion",
    fence: input.fence
  }, outcome);
}
