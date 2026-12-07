import type { Prisma } from "@/generated/prisma/client";
import { abilityGrowthRubricVersion } from "@stepmark/core";
import { readDerivedAssessmentContext } from "../ability-assessment";
import { workEvidenceAssessmentRevision } from "../work-evidence-assessment-revision";
import { REPORTED_WORK_RUBRICS } from "../work-evidence";
import type { EvidenceDto } from "@stepmark/core/ai-native";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { ABILITY_CODES, isAbilityCode, type AbilityCode } from "./research-capabilities";

export type TaskCalibrationInfo = Readonly<{
  version: string;
  rubricVersion: string;
  effectiveFromMs: number;
}>;

export type AbilityTaskMetadata = Readonly<{
  taskId: string;
  rubricVersion: string | null;
  calibration: TaskCalibrationInfo | null;
}>;

export type AbilityEvidenceSeries = Readonly<{
  abilityCode: AbilityCode;
  seriesKey: string;
  evidence: EvidenceDto[];
}>;

export type AbilityEvidenceSnapshot = Readonly<{
  abilities: AbilityEvidenceSeries[];
  tasks: AbilityTaskMetadata[];
  inputRevision: string;
  evidenceRevisionHash: string;
  inputRevisionText: string;
}>;

export const MEASUREMENT_MIN_INDEPENDENT_TASKS = 3;

type RepositoryDb = Pick<Prisma.TransactionClient, "workEvidence" | "task">;

const evidenceSelection = {
  id: true,
  revision: true,
  abilityCode: true,
  taskId: true,
  rubric: true,
  reportDay: true,
  observedOn: true,
  createdAt: true,
  subdimension: true,
  behaviorLevel: true,
  assistanceLevel: true,
  independentContribution: true,
  taskDifficulty: true,
  reviewStatus: true,
  confidence: true,
  context: true
} as const;

const taskSelection = {
  id: true,
  rubricVersion: true,
  skillCode: true,
  calibration: true
} as const;

type EvidenceRow = Prisma.WorkEvidenceGetPayload<{ select: typeof evidenceSelection }>;
type TaskRow = Prisma.TaskGetPayload<{ select: typeof taskSelection }>;

const ID_PATTERN = /^[a-z0-9][a-z0-9_.-]{1,79}$/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Calibration is accepted only when it is explicitly tied to the task rubric. */
export function parseTaskCalibration(
  calibration: unknown,
  rubricVersion: string | null
): TaskCalibrationInfo | null {
  if (!calibration || typeof calibration !== "object" || Array.isArray(calibration)) return null;
  const raw = calibration as Record<string, unknown>;
  if (rubricVersion === null || raw.rubricVersion !== rubricVersion) return null;
  if (typeof raw.calibrationVersion !== "string" || !ID_PATTERN.test(raw.calibrationVersion)) {
    return null;
  }
  if (typeof raw.effectiveFrom !== "string") return null;
  const effectiveFromMs = Date.parse(raw.effectiveFrom);
  if (!Number.isFinite(effectiveFromMs)) return null;
  return { version: raw.calibrationVersion, rubricVersion, effectiveFromMs };
}

function evidenceSource(reviewStatus: string): EvidenceDto["source"] {
  if (reviewStatus === "system_verified") return "task_verified";
  if (reviewStatus === "user_confirmed") return "task_user_confirmed";
  if (reviewStatus === "ai_reviewed") return "ai_interpretation";
  if (reviewStatus === "human_reviewed") return "observer_rating";
  return "self_report";
}

function toEvidenceDto(
  row: EvidenceRow,
  abilityCode: AbilityCode,
  task: TaskRow | undefined
): EvidenceDto {
  const occurredAtMs = row.observedOn!.getTime();
  const availableAtMs = Math.max(row.createdAt.getTime(), occurredAtMs);
  const dto: EvidenceDto = {
    participantKey: "owner",
    seriesKey: `ability.${abilityCode}`,
    evidenceId: row.id,
    revision: Math.max(1, row.revision + 1),
    occurredAtMs,
    availableAtMs,
    source: evidenceSource(row.reviewStatus),
    target: abilityCode,
    scale: "ordinal_0_4",
    value: row.behaviorLevel,
    taskId: row.taskId,
    rubricVersion: task?.rubricVersion ?? row.rubric,
    subdimension: row.subdimension ?? task?.skillCode ?? "unclassified",
    difficulty: row.taskDifficulty,
    assistance: row.assistanceLevel,
    independentContribution: row.independentContribution,
    reviewStatus: row.reviewStatus,
    localDate: row.observedOn!.toISOString().slice(0, 10)
  };
  if (row.confidence !== null) dto.confidence = row.confidence;
  return dto;
}

/**
 * Owner-scoped product-evidence snapshot. Raw action/outcome quotes are never
 * selected, and neither future availability nor future occurrence crosses asOf.
 */
export async function readAbilityEvidenceSnapshot(
  db: RepositoryDb,
  input: { userId: string; asOfMs: number }
): Promise<AbilityEvidenceSnapshot> {
  if (!Number.isSafeInteger(input.asOfMs) || input.asOfMs < 0) {
    throw new Error("RESEARCH_AS_OF_INVALID");
  }
  const asOf = new Date(input.asOfMs);
  const eligible = {
      userId: input.userId,
      abilityCode: { in: [...ABILITY_CODES] },
      rubric: { notIn: [...REPORTED_WORK_RUBRICS] },
      reviewStatus: { in: ["system_verified", "user_confirmed"] },
      createdAt: { lte: asOf },
      observedOn: { not: null, lte: asOf },
      taskId: { not: null, notIn: [""] }, behaviorLevel: { gte: 0, lte: 4 },
      taskDifficulty: { in: ["easy", "moderate", "hard"] }
  } satisfies Prisma.WorkEvidenceWhereInput;
  const orderBy = [{ createdAt: "asc" }, { id: "asc" }] satisfies Prisma.WorkEvidenceOrderByWithRelationInput[];
  const primary = await db.workEvidence.findMany({
    where: { ...eligible, independentContribution: true, assistanceLevel: { in: ["independent", "tool_assisted"] } },
    orderBy,
    take: 1000,
    select: evidenceSelection
  });
  const auxiliary = primary.length < 1000 ? await db.workEvidence.findMany({
    where: { ...eligible, assistanceLevel: { in: ["ai_assisted", "delegated"] } },
    orderBy, take: 1000 - primary.length, select: evidenceSelection
  }) : [];
  const remaining = 1000 - primary.length - auxiliary.length;
  const aiReviewed = remaining > 0 ? await db.workEvidence.findMany({
    where: { ...eligible, rubric: abilityGrowthRubricVersion, reviewStatus: "ai_reviewed", independentContribution: true,
      assistanceLevel: { in: ["independent", "tool_assisted", "ai_assisted"] } },
    orderBy, take: remaining, select: evidenceSelection
  }) : [];
  const derivations = aiReviewed.flatMap((row) => {
    const context = readDerivedAssessmentContext(row.context);
    return context?.rubricVersion === row.rubric ? [{ row, refs: context.sourceRefs }] : [];
  });
  const sourceIds = [...new Set(derivations.flatMap(({ refs }) => refs.map(({ evidenceId }) => evidenceId)))];
  const sources = sourceIds.length ? await db.workEvidence.findMany({
    where: { id: { in: sourceIds }, userId: input.userId, reviewStatus: { not: "rejected" }, createdAt: { lte: asOf } },
    select: { id: true, revision: true, assessmentRevision: true }
  }) : [];
  const revisionById = new Map(sources.map((row) => [row.id, workEvidenceAssessmentRevision(row)]));
  const activeDerivations = derivations.filter(({ refs }) =>
    refs.every(({ evidenceId, revision }) => revision === revisionById.get(evidenceId)));
  const byId = new Map([...primary, ...auxiliary, ...activeDerivations.map(({ row }) => row)].map((row) => [row.id, row]));
  const rows = [...byId.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  const taskIds = [
    ...new Set(
      rows
        .map((row) => row.taskId)
        .filter((taskId): taskId is string => taskId !== null && UUID_PATTERN.test(taskId))
    )
  ];
  const taskRows = taskIds.length
    ? await db.task.findMany({
        where: { id: { in: taskIds } },
        select: taskSelection
      })
    : [];
  const taskById = new Map(taskRows.map((task) => [task.id, task]));
  const abilities = ABILITY_CODES.map((abilityCode) => ({
    abilityCode,
    seriesKey: `ability.${abilityCode}`,
    evidence: rows
      .filter((row) => row.abilityCode === abilityCode && isAbilityCode(row.abilityCode))
      .map((row) => toEvidenceDto(row, abilityCode, row.taskId ? taskById.get(row.taskId) : undefined))
  }));
  const tasks = taskRows
    .map((task) => ({
      taskId: task.id,
      rubricVersion: task.rubricVersion,
      calibration: parseTaskCalibration(task.calibration, task.rubricVersion)
    }))
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  const inputRevisionText = canonicalJsonText({
    format: "stepmark-ability-evidence-snapshot-v1",
    abilities,
    tasks
  });
  const evidenceRevisionHash = sha256Text(inputRevisionText);
  return {
    abilities,
    tasks,
    inputRevisionText,
    evidenceRevisionHash,
    inputRevision: `sha256:${evidenceRevisionHash}`
  };
}
