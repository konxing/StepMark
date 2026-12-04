import {
  calculateAbilityEvidenceState,
  coreAbilityCodes,
  type AbilityEvidenceState,
  type CoreAbilityCode
} from "@stepmark/core";
import { isReportedWorkRubric } from "./work-evidence";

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
