import { abilityCodes, abilityGrowthModelCode, abilityGrowthModelVersion } from "@stepmark/core";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { lockModelFitQueue, type ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { readWorkerConfig } from "./model-fit-worker-config";
import { clearedJobTrace } from "./model-fit/job-store";

export const ABILITY_GROWTH_JOB = "ability_state_update";
export const ABILITY_GROWTH_VERSION = abilityGrowthModelVersion;
export const ABILITY_GROWTH_DEFERRED = "ABILITY_GROWTH_AWAITING_CAPACITY";
const live = { status: { in: ["PENDING", "CLAIMED"] } } satisfies Prisma.ModelFitJobWhereInput;

export async function enqueueAbilityGrowthUpdates(db: ModelFitQueueWriteDb, input: {
  userId: string;
  abilityCodes: readonly string[];
  source?: "new_evidence" | "correction" | "model_revision";
}) {
  const affected = abilityCodes.filter((code) => input.abilityCodes.includes(code));
  if (!affected.length) return;
  const write = async (tx: ModelFitQueueWriteDb) => {
    await lockModelFitQueue(tx);
    let slots = readWorkerConfig().maxQueueDepth - await tx.modelFitJob.count({ where: live });
    for (const subjectId of affected) {
      const dedupeKey = `ability-growth:${ABILITY_GROWTH_VERSION}:${input.userId}:${subjectId}`;
      const identity = { userId: input.userId, subjectId, subjectType: "ability",
        modelCode: abilityGrowthModelCode, jobType: ABILITY_GROWTH_JOB, dedupeKey };
      const requestSource = input.source ?? "new_evidence";
      const requested = await tx.modelFitJob.updateMany({
        where: { ...identity, ...live },
        data: { requestedRevision: { increment: 1 },
          ...(input.source === undefined || input.source === "new_evidence" ? {} : { requestSource }) }
      });
      if (requested.count) continue;
      const status = slots > 0 ? "PENDING" : "SKIPPED";
      const lastError = slots > 0 ? null : ABILITY_GROWTH_DEFERRED;
      await tx.modelFitJob.upsert({ where: { dedupeKey },
        create: { ...identity, requestedRevision: 1, status, lastError, requestSource, priority: 1,
          inputPayload: { modelVersion: ABILITY_GROWTH_VERSION } },
        update: { ...clearedJobTrace, status, lastError, requestSource, attempts: 0,
          requestedRevision: { increment: 1 } }
      });
      slots--;
    }
  };
  return db.$transaction ? db.$transaction(write) : write(db);
}

/** Re-admit deferred work through the existing queue's bounded admission. */
export async function admitDeferredAbilityGrowth(db: PrismaClient, maxDepth: number) {
  const where = { jobType: ABILITY_GROWTH_JOB, modelCode: abilityGrowthModelCode,
    subjectType: "ability", subjectId: { in: [...abilityCodes] }, user: { deletedAt: null },
    OR: [{ status: "SKIPPED", lastError: ABILITY_GROWTH_DEFERRED },
      { status: "CANCELLED", lastError: "cancelled_by_owner" }],
    dedupeKey: { startsWith: `ability-growth:${ABILITY_GROWTH_VERSION}:` } } satisfies Prisma.ModelFitJobWhereInput;
  if (!await db.modelFitJob.findFirst({ where, select: { id: true } })) return 0;
  return db.$transaction(async (tx) => {
    await lockModelFitQueue(tx);
    const slots = maxDepth - await tx.modelFitJob.count({ where: live });
    if (slots <= 0) return 0;
    const deferred = await tx.modelFitJob.findMany({ where, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true }, take: Math.min(10, slots) });
    const admitted = await tx.modelFitJob.updateMany({ where: { ...where, id: { in: deferred.map(({ id }) => id) } },
      data: { ...clearedJobTrace, status: "PENDING", attempts: 0 } });
    return admitted.count;
  });
}
