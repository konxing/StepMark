import type { Prisma } from "@/generated/prisma/client";
import { canonicalJsonText, sha256Text } from "../evidence-trace";

export type FusionCandidateDto = Readonly<{
  candidateId: string;
  candidateVersion: string;
  generatedAtMs: number;
  probabilities: number[];
}>;

export type FusionTargetDto = Readonly<{
  targetKey: string;
  predictAtMs: number;
  targetFromMs: number;
  targetThroughMs: number;
  scale: "ordinal_0_4" | "binary";
  actual: number;
  labelAvailableAtMs: number;
  candidates: FusionCandidateDto[];
}>;

export type PredictionFusionSnapshot = Readonly<{
  targets: FusionTargetDto[];
  incumbentId: string;
  inputRevision: string;
  inputRevisionText: string;
  inputRevisionHash: string;
}>;

export function createPredictionFusionSnapshot(
  targets: readonly FusionTargetDto[],
  incumbentId: string
): PredictionFusionSnapshot {
  const frozenTargets = targets.map((target) => ({
    ...target,
    candidates: target.candidates.map((candidate) => ({
      ...candidate,
      probabilities: [...candidate.probabilities]
    }))
  }));
  const inputRevisionText = canonicalJsonText({
    format: "stepmark-frozen-prediction-fusion-v1",
    incumbentId,
    targets: frozenTargets
  });
  const inputRevisionHash = sha256Text(inputRevisionText);
  return {
    targets: frozenTargets,
    incumbentId,
    inputRevisionText,
    inputRevisionHash,
    inputRevision: `sha256:${inputRevisionHash}`
  };
}

function fusionCandidateId(modelCode: string, predictionRole: string): string {
  return `${modelCode}:${predictionRole.toLowerCase()}`;
}

/** Reads only owner-scoped, settled forward candidates issued before their targets. */
export async function readPredictionFusionSnapshot(
  db: Pick<Prisma.TransactionClient, "habit" | "predictionRecord">,
  input: Readonly<{ userId: string; habitId: string; asOfMs: number }>
): Promise<PredictionFusionSnapshot> {
  if (!Number.isSafeInteger(input.asOfMs) || input.asOfMs < 0) {
    throw new Error("RESEARCH_AS_OF_INVALID");
  }
  const asOf = new Date(input.asOfMs);
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) throw new Error("RESEARCH_HABIT_NOT_FOUND");
  const rows = await db.predictionRecord.findMany({
    where: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      targetDefinition: "habit_initiation_next_day_ordinal",
      predictionRole: { in: ["INCUMBENT", "CANDIDATE"] },
      status: "SCORED",
      issuanceKey: { not: null },
      inputHash: { not: null },
      configHash: { not: null },
      inputRevisionText: { not: null },
      modelVersion: { not: null },
      engineVersion: { not: null },
      realizedLevel: { not: null },
      resolvedAt: { not: null, lte: asOf },
      createdAt: { lte: asOf },
      predictedAt: { lt: asOf }
    },
    orderBy: [{ targetFrom: "asc" }, { id: "asc" }],
    take: 1000,
    select: {
      id: true,
      issuanceKey: true,
      inputHash: true,
      configHash: true,
      inputRevisionText: true,
      createdAt: true,
      modelCode: true,
      predictionRole: true,
      modelVersion: true,
      parameterVersion: true,
      engineVersion: true,
      predictedAt: true,
      targetFrom: true,
      targetThrough: true,
      distribution: true,
      realizedLevel: true,
      resolvedAt: true
    }
  });
  const groups = new Map<string, {
    predictAtMs: number;
    targetFromMs: number;
    targetThroughMs: number;
    actual: number;
    labelAvailableAtMs: number;
    candidates: FusionCandidateDto[];
  }>();
  for (const row of rows) {
    if (row.realizedLevel === null || row.resolvedAt === null) continue;
    const targetFromMs = row.targetFrom.getTime();
    const targetThroughMs = row.targetThrough.getTime();
    const predictAtMs = row.predictedAt.getTime();
    const labelAvailableAtMs = row.resolvedAt.getTime();
    const createdAtMs = row.createdAt.getTime();
    // A backdated predictedAt cannot turn a row created after its target into OOS evidence.
    if (createdAtMs >= targetFromMs) continue;
    if (
      row.inputRevisionText === null ||
      row.inputHash === null ||
      sha256Text(row.inputRevisionText) !== row.inputHash
    ) {
      throw new Error("FUSION_INPUT_REVISION_MISMATCH");
    }
    if (
      !(predictAtMs < targetFromMs && targetFromMs <= targetThroughMs) ||
      labelAvailableAtMs < targetFromMs ||
      labelAvailableAtMs > input.asOfMs
    ) {
      throw new Error("FUSION_TARGET_ALIGNMENT_INVALID");
    }
    const key = `${targetFromMs}:${targetThroughMs}`;
    const existing = groups.get(key);
    if (existing && (
      existing.predictAtMs !== predictAtMs ||
      existing.actual !== row.realizedLevel ||
      existing.labelAvailableAtMs !== labelAvailableAtMs
    )) {
      throw new Error("FUSION_GENERATION_TIME_MISMATCH");
    }
    const candidateVersion = sha256Text(canonicalJsonText({
      modelVersion: row.modelVersion,
      parameterVersion: row.parameterVersion,
      engineVersion: row.engineVersion
    }));
    const candidate: FusionCandidateDto = {
      candidateId: fusionCandidateId(row.modelCode, row.predictionRole!),
      candidateVersion,
      generatedAtMs: predictAtMs,
      probabilities: Array.isArray(row.distribution)
        ? row.distribution.map((value) => Number(value))
        : []
    };
    if (existing) {
      existing.candidates.push(candidate);
    } else {
      groups.set(key, {
        predictAtMs,
        targetFromMs,
        targetThroughMs,
        actual: row.realizedLevel,
        labelAvailableAtMs,
        candidates: [candidate]
      });
    }
  }
  const incumbentIds = [...new Set(rows
    .filter((row) => row.predictionRole === "INCUMBENT")
    .map((row) => fusionCandidateId(row.modelCode, row.predictionRole!)))];
  if (incumbentIds.length > 1) throw new Error("FUSION_INCUMBENT_AMBIGUOUS");
  const targets: FusionTargetDto[] = [...groups.entries()]
    .sort(([, a], [, b]) => a.targetFromMs - b.targetFromMs)
    .map(([key, target]) => ({
      targetKey: `habit-${key}`,
      predictAtMs: target.predictAtMs,
      targetFromMs: target.targetFromMs,
      targetThroughMs: target.targetThroughMs,
      scale: "ordinal_0_4",
      actual: target.actual,
      labelAvailableAtMs: target.labelAvailableAtMs,
      candidates: target.candidates
    }));
  return createPredictionFusionSnapshot(targets, incumbentIds[0] ?? "incumbent");
}
