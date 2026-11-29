import type { Prisma } from "@/generated/prisma/client";

export type QuantModelDefinition = {
  code: string;
  version: string;
  kind: "habit" | "ability";
  status: "RESEARCH" | "SHADOW" | "ACTIVE" | "RETIRED";
  config: Prisma.InputJsonValue;
};

export const QUANT_MODELS: readonly QuantModelDefinition[] = [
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
    version: "1",
    kind: "ability",
    status: "ACTIVE",
    config: { abilities: ["thinking", "expression", "observation", "prediction"] }
  },
  {
    code: "ability-dynamic-irt-v1",
    version: "1",
    kind: "ability",
    status: "RESEARCH",
    config: { calibrated: false, q: 0.02, discrimination: 1.2, thresholds: [-1.5, -0.5, 0.5, 1.5] }
  }
] as const;

export function selectActiveModel(kind: string): QuantModelDefinition | null {
  return QUANT_MODELS.find((model) => model.kind === kind && model.status === "ACTIVE") ?? null;
}
