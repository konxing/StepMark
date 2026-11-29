import { studyAbilityVolatility, type AbilityStateParameters } from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";
import { QUANT_MODELS } from "./quant-models";

/**
 * Research-only ability volatility study. Reads verified, independent, comparable
 * work evidence for one ability. Writes nothing; the caller stores the report in
 * the job result. Parameters never enter ACTIVE.
 */
export async function runAbilityVolatilityResearch(
  db: PrismaClient,
  input: { userId: string; abilityCode: string }
) {
  const definition = QUANT_MODELS.find((model) => model.code === "ability-dynamic-irt-v1");
  if (!definition) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const config = definition.config as unknown as AbilityStateParameters;
  const rows = await db.workEvidence.findMany({
    where: {
      userId: input.userId,
      abilityCode: input.abilityCode,
      behaviorLevel: { not: null },
      reviewStatus: { in: ["system_verified", "user_confirmed"] },
      independentContribution: true,
      observedOn: { not: null },
      taskId: { not: null }
    },
    orderBy: { observedOn: "asc" },
    take: 500,
    select: { id: true, behaviorLevel: true, observedOn: true, createdAt: true }
  });
  const observations = rows.flatMap((row) => {
    const level = row.behaviorLevel;
    if (level === null || !Number.isInteger(level) || level < 0 || level > 4) return [];
    return [
      {
        id: row.id,
        atMs: (row.observedOn ?? row.createdAt).getTime(),
        level: level as 0 | 1 | 2 | 3 | 4
      }
    ];
  });
  const study = studyAbilityVolatility({
    observations,
    parameters: { ...config, calibrated: true }
  });
  return {
    kind: "ability_volatility_v1",
    abilityCode: input.abilityCode,
    modelCode: definition.code,
    modelVersion: definition.version,
    evidenceRows: rows.length,
    ...study
  };
}
