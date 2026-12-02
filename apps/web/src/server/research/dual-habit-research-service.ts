import type { Prisma } from "@/generated/prisma/client";
import type {
  DataOrigin,
  EvidenceDto,
  FrozenPredictionDto,
  LabelDto,
  RunResult
} from "@stepmark/core/ai-native";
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
  dualHabitEvidenceRevision,
  readDualHabitEvidenceSnapshot,
  type DualHabitEvidenceSnapshot
} from "./dual-habit-research-repository";

export const DUAL_HABIT_MODEL_CODE = "habit-dual-v1" as const;
const DAY = 86_400_000;
const DIMENSIONS = ["initiation", "execution"] as const;
type Dimension = (typeof DIMENSIONS)[number];
type LockedDimension = Record<string, unknown>;

export type DualHabitResearchInput = Readonly<{
  userId: string;
  habitId: string;
  jobId: string;
  asOfMs: number;
  backtestDays?: number;
  dataOrigin?: DataOrigin;
  expectedDecisionEvidenceRevision?: string;
}>;

export type DualHabitResearchOutcome = NativeResearchBatchOutcome & Readonly<{
  modelCode: typeof DUAL_HABIT_MODEL_CODE;
  mode: "dual";
}>;

type DualResearchDb = Pick<
  Prisma.TransactionClient,
  "habit" | "habitReflection" | "modelFitJob"
>;

function object(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function lockedDimensions(result: RunResult): Partial<Record<Dimension, LockedDimension>> {
  const dimensions = object(result.output.dimensions);
  if (!dimensions) throw new Error("NATIVE_INVALID_RESPONSE");
  const locked: Partial<Record<Dimension, LockedDimension>> = {};
  for (const dimension of DIMENSIONS) {
    const study = object(dimensions[dimension]);
    const parameters = object(study?.locked);
    if (!parameters) continue;
    const configHash = study?.configHash;
    if (typeof configHash !== "string" || !/^[0-9a-f]{64}$/u.test(configHash)) {
      throw new Error("NATIVE_INVALID_RESPONSE");
    }
    locked[dimension] = { ...parameters, configHash };
  }
  return locked;
}

function predictionTarget(
  snapshot: DualHabitEvidenceSnapshot,
  targetKey: string,
  predictAtMs: number,
  targetFromMs: number
) {
  return {
    targetKey,
    participantKey: snapshot.participantKey,
    seriesKey: snapshot.seriesKey,
    predictAtMs,
    targetFromMs,
    targetThroughMs: targetFromMs + DAY - 1,
    scale: "ordinal_0_4" as const
  };
}

function latestLabel(
  ratings: readonly EvidenceDto[],
  dimension: Dimension,
  localDate: string,
  asOfMs: number
): EvidenceDto | null {
  const candidates = ratings.filter((row) =>
    row.target === dimension &&
    row.localDate === localDate &&
    row.value !== null &&
    row.availableAtMs <= asOfMs &&
    row.deleted !== true &&
    row.source === "self_report"
  );
  candidates.sort((a, b) =>
    b.occurredAtMs - a.occurredAtMs || a.evidenceId.localeCompare(b.evidenceId)
  );
  return candidates[0] ?? null;
}

function forecastDistributions(
  result: RunResult,
  targetKey: string,
  targetFromMs: number,
  predictAtMs: number
): { predictions: FrozenPredictionDto[]; labels: LabelDto[]; dimensions: Dimension[] } {
  const rows = object(result.output.predictions);
  if (!rows) throw new Error("NATIVE_INVALID_RESPONSE");
  const predictions: FrozenPredictionDto[] = [];
  const dimensions: Dimension[] = [];
  for (const dimension of DIMENSIONS) {
    const prediction = object(rows[dimension]);
    if (prediction?.status !== "OK" || !Array.isArray(prediction.distribution)) continue;
    predictions.push({
      targetKey: `${targetKey}.${dimension}`,
      predictAtMs,
      targetFromMs,
      targetThroughMs: targetFromMs + DAY - 1,
      scale: "ordinal_0_4",
      dimension,
      probabilities: prediction.distribution.map((value) => Number(value))
    });
    dimensions.push(dimension);
  }
  return { predictions, labels: [], dimensions };
}

/**
 * Runs selection, a genuine next-day forecast, rolling-origin backtests and score.
 * The backtest labels are later self-reports unavailable at each prediction time.
 */
export async function runDualHabitResearch(
  db: DualResearchDb,
  input: DualHabitResearchInput,
  runtime: ResearchNativeRuntime
): Promise<DualHabitResearchOutcome> {
  const snapshot = await readDualHabitEvidenceSnapshot(db, input);
  if (input.expectedDecisionEvidenceRevision !== undefined &&
      dualHabitEvidenceRevision(snapshot) !== input.expectedDecisionEvidenceRevision) {
    throw new Error("ASSISTANT_RESEARCH_STALE");
  }
  const modelVersion = await requireResearchCapability(runtime, {
    modelCode: DUAL_HABIT_MODEL_CODE,
    mode: "dual",
    stages: ["select", "predict", "score"]
  });
  const common = {
    jobId: input.jobId,
    modelCode: DUAL_HABIT_MODEL_CODE,
    mode: "dual",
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
      participantKey: snapshot.participantKey,
      seriesKey: snapshot.seriesKey,
      ratings: snapshot.ratings,
      parameters: {
        discrimination: 1.2,
        thresholds: [-1.5, -0.5, 0.5, 1.5],
        calibrated: true,
        baselineRate: 0.05
      },
      calibration: {
        scaleVersion: "habit-self-report-ordinal-0-4-v1",
        calibrationVersion: "habit-dual-research-0.1.0",
        effectiveFromMs: 0,
        status: "active"
      },
      rateCandidates: [0.02, 0.04, 0.08, 0.12, 0.16, 0.24, 0.35]
    }
  });
  executions.push(selected);
  const locked = lockedDimensions(selected.result);
  const forecastFrom = (Math.floor(input.asOfMs / DAY) + 1) * DAY;
  const forecast = await executeResearchStage(runtime, {
    ...common,
    purpose: "forecast",
    stage: "predict",
    input: {
      participantKey: snapshot.participantKey,
      seriesKey: snapshot.seriesKey,
      ratings: snapshot.ratings,
      target: predictionTarget(snapshot, "dual-next-day", input.asOfMs, forecastFrom),
      locked
    }
  });
  executions.push(forecast);

  const backtestDayCount = Math.max(0, Math.min(30, Math.trunc(input.backtestDays ?? 8)));
  const days = backtestDayCount === 0 ? [] : [...new Set(snapshot.ratings.map((row) =>
    row.localDate ?? new Date(row.occurredAtMs).toISOString().slice(0, 10)
  ))].sort().slice(-backtestDayCount);
  const scoringPredictions: FrozenPredictionDto[] = [];
  const scoringLabels: LabelDto[] = [];
  if (Object.keys(locked).length > 0) {
    for (const localDate of days) {
      const targetFromMs = Date.parse(`${localDate}T00:00:00.000Z`);
      const predictAtMs = targetFromMs - 1;
      const targetKey = `dual-backtest-${localDate}`;
      const backtest = await executeResearchStage(runtime, {
        ...common,
        purpose: "backtest",
        stage: "predict",
        input: {
          participantKey: snapshot.participantKey,
          seriesKey: snapshot.seriesKey,
          ratings: snapshot.ratings,
          target: predictionTarget(snapshot, targetKey, predictAtMs, targetFromMs),
          locked
        }
      });
      executions.push(backtest);
      const generated = forecastDistributions(backtest.result, targetKey, targetFromMs, predictAtMs);
      for (const [index, prediction] of generated.predictions.entries()) {
        const dimension = generated.dimensions[index]!;
        const label = latestLabel(snapshot.ratings, dimension, localDate, input.asOfMs);
        if (!label || label.value === null) continue;
        scoringPredictions.push(prediction);
        scoringLabels.push({
          targetKey: prediction.targetKey,
          actual: label.value,
          labelAvailableAtMs: Math.max(targetFromMs, label.availableAtMs)
        });
      }
    }
  }
  if (scoringPredictions.length > 0) {
    executions.push(await executeResearchStage(runtime, {
      ...common,
      purpose: "score",
      stage: "score",
      input: { predictions: scoringPredictions, labels: scoringLabels }
    }));
  }
  return {
    kind: "native_research_batch",
    modelCode: DUAL_HABIT_MODEL_CODE,
    modelVersion,
    mode: "dual",
    inputRevision: snapshot.inputRevision,
    inputRevisionText: snapshot.inputRevisionText,
    inputRevisionHash: snapshot.inputRevisionHash,
    adoptionAllowed: false,
    executions
  };
}

export async function persistDualHabitResearchOutcome(
  db: Pick<Prisma.TransactionClient, "modelFitJob">,
  input: Readonly<{ userId: string; habitId: string; fence: ResearchJobFence }>,
  outcome: DualHabitResearchOutcome
): Promise<Readonly<{ persisted: boolean }>> {
  return persistNativeResearchOutcome(db, {
    userId: input.userId,
    subjectType: "habit",
    subjectId: input.habitId,
    jobType: "dual_habit_research",
    fence: input.fence
  }, outcome);
}
