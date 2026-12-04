import {
  calculateAbilityEvidenceState,
  coreAbilityCodes,
  type AbilityEvidenceState,
  type CoreAbilityCode
} from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { isReportedWorkRubric, REPORTED_WORK_RUBRICS } from "./work-evidence";

export type WorkEvidenceRow = {
  id: string;
  domain: string;
  abilityCode: string | null;
  taskId: string | null;
  subdimension: string | null;
  behaviorLevel: number | null;
  assistanceLevel: string;
  independentContribution: boolean;
  taskDifficulty: string;
  reviewStatus: string;
  confidence: number | null;
  rubric: string;
  observedOn: Date | null;
};

const abilityCodes = new Set<string>(coreAbilityCodes);
const assistance = new Set(["independent", "ai_assisted", "tool_assisted", "delegated", "unknown"]);
const reviewStatuses = new Set(["provisional", "user_confirmed", "system_verified", "rejected"]);
const difficulties = new Set(["easy", "moderate", "hard", "unknown"]);

const measurementSelect = {
  id: true, domain: true, abilityCode: true, taskId: true, subdimension: true, behaviorLevel: true,
  assistanceLevel: true, independentContribution: true, taskDifficulty: true, reviewStatus: true,
  confidence: true, rubric: true, observedOn: true
} satisfies Prisma.WorkEvidenceSelect;

export const comparableAbilityWhere = {
  reviewStatus: { in: ["system_verified", "user_confirmed"] }, independentContribution: true,
  assistanceLevel: { in: ["independent", "tool_assisted"] }, taskDifficulty: { in: ["easy", "moderate", "hard"] },
  behaviorLevel: { gte: 0, lte: 4 }, taskId: { not: null, notIn: [""] },
  subdimension: { not: null, notIn: ["", "unclassified"] }
} satisfies Prisma.WorkEvidenceWhereInput;

export async function readAbilityEvidenceStates(
  db: Pick<Prisma.TransactionClient, "workEvidence">, userId: string, nowMs: number
) {
  const asOf = new Date(nowMs);
  const codes = [...coreAbilityCodes];
  const view = {
    userId, rubric: { notIn: [...REPORTED_WORK_RUBRICS] }, createdAt: { lte: asOf }, reviewStatus: { not: "rejected" },
    AND: [
      { OR: [{ abilityCode: { in: codes } }, { abilityCode: null, domain: { in: codes } }] },
      { OR: [{ observedOn: null }, { observedOn: { lte: asOf } }] },
      { OR: [{ confidence: null }, { confidence: { gte: 0, lte: 1 } }] }
    ]
  } satisfies Prisma.WorkEvidenceWhereInput;
  const [rows, provisional, assisted] = await Promise.all([
    db.workEvidence.findMany({ where: { ...view, ...comparableAbilityWhere }, select: measurementSelect,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 500 }),
    db.workEvidence.groupBy({ by: ["abilityCode", "domain"], where: { ...view, reviewStatus: "provisional" }, _count: { _all: true } }),
    db.workEvidence.groupBy({ by: ["abilityCode", "domain"], where: { ...view, assistanceLevel: { in: ["ai_assisted", "delegated"] } }, _count: { _all: true } })
  ]);
  const count = (records: typeof provisional, abilityCode: string) => records.reduce((sum, row) =>
    sum + ((row.abilityCode ?? row.domain) === abilityCode ? row._count._all : 0), 0);
  return buildAbilityEvidenceStates(rows, nowMs).map((state) => ({
    ...state, provisionalCount: count(provisional, state.abilityCode), assistedCount: count(assisted, state.abilityCode)
  }));
}

export function buildAbilityEvidenceStates(
  rows: readonly WorkEvidenceRow[],
  nowMs: number
): AbilityEvidenceState[] {
  return coreAbilityCodes.map((abilityCode) => {
    const evidence = rows.flatMap((row) => {
      if (isReportedWorkRubric(row.rubric)) return [];
      const code = row.abilityCode ?? row.domain;
      if (code !== abilityCode || !abilityCodes.has(code)) return [];
      return [
        {
          id: row.id,
          atMs: row.observedOn?.getTime() ?? null,
          taskId: row.taskId,
          rubricVersion: row.rubric,
          subdimension: row.subdimension ?? "unclassified",
          level: row.behaviorLevel as 0 | 1 | 2 | 3 | 4 | null,
          difficulty: (difficulties.has(row.taskDifficulty) ? row.taskDifficulty : "unknown") as
            | "easy"
            | "moderate"
            | "hard"
            | "unknown",
          assistance: (assistance.has(row.assistanceLevel) ? row.assistanceLevel : "unknown") as
            | "independent"
            | "ai_assisted"
            | "tool_assisted"
            | "delegated"
            | "unknown",
          independentContribution: row.independentContribution,
          reviewStatus: (reviewStatuses.has(row.reviewStatus)
            ? row.reviewStatus
            : "provisional") as "provisional" | "user_confirmed" | "system_verified" | "rejected",
          confidence: row.confidence ?? 0.5
        }
      ];
    });
    return calculateAbilityEvidenceState({
      abilityCode: abilityCode as CoreAbilityCode,
      evidence,
      nowMs
    });
  });
}
