import type { Prisma } from "@/generated/prisma/client";
import { WORK_EVIDENCE_RUBRIC, type groundedWorkEvidence } from "./work-evidence";
import { enqueueAbilityEvidenceResearch, enqueueHabitAbilityResearch } from "./model-fit/enqueue";
import type { FitRequestSource } from "./model-fit/contracts";
import type { ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { HABIT_ABILITY_CODES } from "./research/habit-ability-research-repository";

/** Refresh exactly the B10 snapshots that can contain the changed owner's abilities. */
export async function enqueueWorkEvidenceHabitAbilityResearch(
  db: Pick<Prisma.TransactionClient, "habit"> & ModelFitQueueWriteDb,
  input: { userId: string; abilityCodes: readonly string[]; source?: FitRequestSource }
): Promise<void> {
  const abilityCodes = [...new Set(input.abilityCodes)].filter((code) =>
    (HABIT_ABILITY_CODES as readonly string[]).includes(code)
  );
  if (abilityCodes.length === 0) return;
  const habits = await db.habit.findMany({
    where: { userId: input.userId, archivedAt: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true }
  });
  for (const habit of habits) {
    for (const abilityCode of abilityCodes) {
      const receipt = await enqueueHabitAbilityResearch(db, {
        userId: input.userId,
        habitId: habit.id,
        abilityCode,
        source: input.source ?? "new_evidence"
      });
      if (!receipt) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    }
  }
}

export async function saveAssistantWorkEvidence(
  tx: Prisma.TransactionClient,
  userId: string,
  reportDay: string,
  model: string,
  evidence: ReturnType<typeof groundedWorkEvidence>
): Promise<number> {
  // Serialize this owner's writes so an action cannot be recorded under two domains.
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
  const existing = await tx.workEvidence.findMany({
    where: { userId, digest: { in: evidence.map((row) => row.digest) } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, digest: true, stage: true, rubric: true, domain: true }
  });
  const modelId = model.slice(0, 100);
  const affectedAbilities = new Set<string>();
  let changed = 0;
  for (const row of evidence) {
    const match = existing.find((item) => item.digest === row.digest);
    if (!match) {
      await tx.workEvidence.create({
        data: { ...row, userId, reportDay, modelId, rubric: WORK_EVIDENCE_RUBRIC }
      });
      affectedAbilities.add(row.domain);
      changed++;
      continue;
    }

    if (!row.outcomeQuote || (match.stage === 2 && match.rubric === WORK_EVIDENCE_RUBRIC)) continue;
    const enriched = await tx.workEvidence.updateMany({
      where: { id: match.id, userId },
      data: { stage: 2, outcomeQuote: row.outcomeQuote, modelId, rubric: WORK_EVIDENCE_RUBRIC }
    });
    if (enriched.count > 0) affectedAbilities.add(match.domain);
    changed += enriched.count;
  }
  if (changed > 0) {
    await enqueueAbilityEvidenceResearch(tx, {
      userId,
      abilityCodes: [...affectedAbilities],
      source: "new_evidence"
    });
    await enqueueWorkEvidenceHabitAbilityResearch(tx, {
      userId,
      abilityCodes: [...affectedAbilities],
      source: "new_evidence"
    });
  }
  return changed;
}
