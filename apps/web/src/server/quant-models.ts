import { abilityBehaviorEvidenceVersion, abilityCodes, abilityGrowthCatalogVersion, abilityGrowthModelCode,
  abilityGrowthParameters, abilityGrowthPolicyVersion, abilityGrowthRubricVersion } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { DELIVERED_RESEARCH_MODELS } from "./research/research-job-definitions";
import { ABILITY_GROWTH_VERSION } from "./ability-growth-enqueue";

export type QuantModelDefinition = {
  code: string;
  version: string;
  kind: "habit" | "ability" | "assistant" | "learning";
  status: "RESEARCH" | "SHADOW" | "ACTIVE" | "RETIRED";
  config: Prisma.InputJsonValue;
};

export const ABILITY_GROWTH_MODEL: QuantModelDefinition = {
  code: abilityGrowthModelCode,
  version: ABILITY_GROWTH_VERSION,
  kind: "ability",
  status: "ACTIVE",
  config: { abilities: [...abilityCodes], catalogVersion: abilityGrowthCatalogVersion,
    rubricVersion: abilityGrowthRubricVersion, policyVersion: abilityGrowthPolicyVersion,
    validationLevel: "engineering_prior", calibrated: false, parameters: { ...abilityGrowthParameters } }
};

export const QUANT_MODELS: readonly QuantModelDefinition[] = [
  ABILITY_GROWTH_MODEL,
  {
    code: "habit-evidence-baseline-v1",
    version: "1",
    kind: "habit",
    status: "ACTIVE",
    config: { maxDirectRatingDays: 12, staleAfterDays: 45 }
  },
  {
    code: "habit-state-space-v1",
    version: "2",
    kind: "habit",
    status: "SHADOW",
    config: {
      alpha: 0.1,
      beta: 0.08,
      rho: 0.12,
      hMax: 4,
      hMin: 0,
      q: 0.02,
      discrimination: 1.2,
      thresholds: [-1.5, -0.5, 0.5, 1.5]
    }
  },
  {
    code: "ability-behavior-evidence-v1",
    version: abilityBehaviorEvidenceVersion,
    kind: "ability",
    status: "ACTIVE",
    config: { abilities: ["thinking", "expression", "observation", "prediction"] }
  },
  {
    code: "ability-dynamic-irt-v1",
    version: "1",
    kind: "ability",
    status: "RESEARCH",
    config: {
      calibrated: false,
      q: 0.02,
      discrimination: 1.2,
      thresholds: [-1.5, -0.5, 0.5, 1.5],
      qCandidates: [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16],
      researchModelCode: "ability-irt-research-v1",
      researchModelVersion: "0.1.0"
    }
  },
  ...DELIVERED_RESEARCH_MODELS.map((model) => ({
    code: model.code,
    version: model.version,
    kind: model.kind,
    status: model.status,
    config: {
      engine: model.engine,
      adoptionAllowed: model.adoptionAllowed,
      modes: model.researchModes.map((mode) => ({ mode: mode.mode, stages: [...mode.stages] }))
    } as Prisma.InputJsonValue
  }))
] as const;

export function selectActiveModel(kind: string): QuantModelDefinition | null {
  return QUANT_MODELS.find((model) => model.kind === kind && model.status === "ACTIVE") ?? null;
}
