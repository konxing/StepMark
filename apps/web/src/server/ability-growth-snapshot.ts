import { abilityGrowthCatalogVersion, type AbilityGrowthState } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { ABILITY_GROWTH_VERSION } from "./ability-growth-enqueue";
import type { GrowthClock } from "./ability-growth-date";

export type GrowthSnapshot = {
  formatVersion: 1;
  modelVersion: string;
  catalogVersion: string;
  parameterVersion: string;
  practiceBudgetVersion?: 2;
  assessmentProtocolId: string | null;
  inputRevisionHash: string;
  performanceRevisionHash: string;
  evidenceThrough: string | null;
  jobRevision: number;
  clock: GrowthClock;
  reason: "new_performance" | "practice_prediction" | "source_correction" | "model_revision" | null;
  growth: AbilityGrowthState;
  recentEvidence: { id: string; revision: number; key: string }[];
};

// Older snapshots shared a daily cap across assessors. Single-series histories
// already used the same limit, so avoid requeueing them on the read path.
export function needsPracticeBudgetReplay(snapshot: {
  practiceBudgetVersion?: number;
  growth: { tracks: readonly { assessmentProtocolId?: string }[] };
}) {
  return snapshot.practiceBudgetVersion !== 2 &&
    new Set(snapshot.growth.tracks.map(track => track.assessmentProtocolId)).size > 1;
}

export function readGrowthSnapshot(value: Prisma.JsonValue): GrowthSnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || value.formatVersion !== 1 ||
    value.modelVersion !== ABILITY_GROWTH_VERSION || value.catalogVersion !== abilityGrowthCatalogVersion ||
    !(value.assessmentProtocolId === null || typeof value.assessmentProtocolId === "string") ||
    !value.growth || typeof value.growth !== "object") return null;
  return value as unknown as GrowthSnapshot;
}
