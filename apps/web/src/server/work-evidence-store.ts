import type { Prisma } from "@/generated/prisma/client";
import { assistantMessageDigest } from "./assistant-command";
import { canonicalJsonText } from "./evidence-trace";
import { isReportedWorkRubric, WORK_EVIDENCE_RUBRIC, type groundedWorkEvidence } from "./work-evidence";
import { enqueueAbilityEvidenceResearch, enqueueHabitAbilityResearch } from "./model-fit/enqueue";
import type { FitRequestSource } from "./model-fit/contracts";
import type { ModelFitQueueWriteDb } from "./model-fit-queue-budget";
import { HABIT_ABILITY_CODES } from "./research/habit-ability-research-repository";
import { invalidateSubjectSnapshots, markSubjectParametersPendingRefit } from "./quant-snapshots";
import { growthEvidenceFence, readGrowthEvidencePool, sameGrowthEvidenceReferences } from "./work-evidence-candidates";
import { projectGrowthMetadata, readGrowthMetadata, type GrowthMetadata } from "./work-evidence-context";
import type { GroundedGrowthChange, GroundedGrowthPlan } from "./work-evidence-proposal";
import { readPersonalModelAiConsent } from "./personal-model-ai-consent";
import { ApiError } from "./security";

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
  await lockGrowthEvidenceOwner(tx, userId);
  const existing = await tx.workEvidence.findMany({
    where: { userId, digest: { in: evidence.map((row) => row.digest) } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, digest: true, stage: true, rubric: true, domain: true, revision: true, reviewStatus: true }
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

    if (!row.outcomeQuote || !isReportedWorkRubric(match.rubric) || match.reviewStatus !== "provisional" ||
        (match.stage === 2 && match.rubric === WORK_EVIDENCE_RUBRIC)) continue;
    const enriched = await reviseWorkEvidence(tx, {
      userId, id: match.id, revision: match.revision, action: "work_evidence.enrich",
      data: { stage: 2, outcomeQuote: row.outcomeQuote, modelId, rubric: WORK_EVIDENCE_RUBRIC },
      audit: { source: "assistant" }
    });
    if (enriched) {
      affectedAbilities.add(match.domain);
      changed++;
    }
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

export async function lockGrowthEvidenceOwner(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
}

export async function reviseWorkEvidence(
  tx: Pick<Prisma.TransactionClient, "workEvidence" | "auditLog">,
  input: {
    userId: string; id: string; revision: number; action: string;
    data: Prisma.WorkEvidenceUpdateManyMutationInput; audit: Prisma.InputJsonObject;
  }
): Promise<boolean> {
  const changed = await tx.workEvidence.updateMany({
    where: { id: input.id, userId: input.userId, revision: input.revision },
    data: { ...input.data, revision: { increment: 1 } }
  });
  if (changed.count !== 1) return false;
  await tx.auditLog.create({ data: {
    userId: input.userId, action: input.action, subject: input.id,
    details: { ...input.audit, revision: input.revision + 1 }
  } });
  return true;
}

export async function refreshGrowthEvidence(
  tx: Prisma.TransactionClient, userId: string, subjects: readonly string[], source: "new_evidence" | "correction"
): Promise<void> {
  if (!subjects.length) return;
  for (const subjectId of subjects) {
    await invalidateSubjectSnapshots({ db: tx, userId, subjectType: "ability", subjectId });
    if (source === "correction") {
      await markSubjectParametersPendingRefit({ db: tx, userId, subjectType: "ability", subjectId, modelCode: "ability-dynamic-irt-v1" });
    }
  }
  await enqueueAbilityEvidenceResearch(tx, { userId, abilityCodes: [...subjects], source });
  await enqueueWorkEvidenceHabitAbilityResearch(tx, { userId, abilityCodes: subjects, source });
}

export type GrowthEvidenceEntry = {
  id: string;
  revision: number;
} & ReturnType<typeof projectGrowthMetadata>;
export type GrowthEvidenceReceipt = {
  status: "saved" | "none" | "duplicate" | "needs_confirmation";
  entries: GrowthEvidenceEntry[];
};
export type GrowthEvidenceExecution = GroundedGrowthPlan & {
  fence: string;
  contextGrantAt?: number;
  olderCandidates?: { id: string; revision: number }[];
};

function evidenceMetadata(
  proposal: GroundedGrowthChange, previous: GrowthMetadata | null, grantAt: number | undefined
): GrowthMetadata {
  const metadata: GrowthMetadata = previous ? { ...previous } : { format: "assistant-growth-v1" };
  if (proposal.timing) metadata.timing = proposal.timing;
  if (proposal.context && grantAt !== undefined &&
      (metadata.context?.grantAtMs !== grantAt ||
       canonicalJsonText(metadata.context.values) !== canonicalJsonText(proposal.context.values))) {
    metadata.context = {
      ...proposal.context, status: "pending", grantAtMs: grantAt, reportedAtMs: Date.now()
    };
  }
  return metadata;
}

function observedDay(timing: GrowthMetadata["timing"]): Date | undefined {
  return timing?.state === "grounded" && timing.precision !== "period"
    ? new Date(timing.day + "T00:00:00Z") : undefined;
}

export async function applyAssistantGrowthEvidence(
  tx: Prisma.TransactionClient,
  input: { userId: string; requestId: string; reportDay: string; model: string; plan: GrowthEvidenceExecution; signal?: AbortSignal }
): Promise<GrowthEvidenceReceipt> {
  const { userId, requestId, reportDay, plan } = input;
  const receipt: GrowthEvidenceReceipt = {
    status: plan.needsConfirmation ? "needs_confirmation" : plan.duplicate ? "duplicate" : "none", entries: []
  };
  if (!plan.changes.length) return receipt;
  await lockGrowthEvidenceOwner(tx, userId);
  if (input.signal?.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
  if (growthEvidenceFence(await readGrowthEvidencePool(tx, userId)) !== plan.fence ||
      (plan.olderCandidates && !await sameGrowthEvidenceReferences(tx, userId, plan.olderCandidates))) {
    return { ...receipt, status: "needs_confirmation" };
  }
  const consent = plan.contextGrantAt !== undefined && plan.changes.some(({ context }) => context)
    ? await readPersonalModelAiConsent(tx, userId) : undefined;
  const grantAt = consent?.granted && consent.grantedAt?.getTime() === plan.contextGrantAt
    ? plan.contextGrantAt : undefined;
  const modelId = input.model.slice(0, 100);
  const newSubjects = new Set<string>();
  const revisedSubjects = new Set<string>();
  let needsConfirmation = plan.needsConfirmation;
  for (const change of plan.changes) {
    if (change.op === "create") {
      const metadata = evidenceMetadata(change, null, grantAt);
      const observedOn = observedDay(metadata.timing);
      const row = await tx.workEvidence.create({
        data: {
          userId, reportDay, modelId, domain: change.domain, rubric: WORK_EVIDENCE_RUBRIC,
          actionQuote: change.actionQuote, outcomeQuote: change.outcomeQuote ?? null,
          stage: change.outcomeQuote ? 2 : 1, observedOn: observedOn ?? null,
          timePrecision: observedOn ? "day" : "unknown",
          digest: "v3." + Buffer.from(assistantMessageDigest(JSON.stringify([
            "work-evidence-write", userId, requestId.toLowerCase(), change.slot
          ])), "hex").toString("base64url"),
          context: metadata
        },
        select: { id: true, revision: true }
      });
      receipt.entries.push({ ...row, ...projectGrowthMetadata(metadata, grantAt) });
      newSubjects.add(change.domain);
      continue;
    }
    const row = await tx.workEvidence.findFirst({
      where: { id: change.evidenceId, userId },
      select: {
        revision: true, actionQuote: true, outcomeQuote: true, observedOn: true, reportDay: true,
        rubric: true, domain: true, abilityCode: true, reviewStatus: true, context: true
      }
    });
    if (!row || row.revision !== change.expectedRevision || !isReportedWorkRubric(row.rubric) ||
        row.reviewStatus !== "provisional") {
      needsConfirmation = true;
      continue;
    }
    const previous = readGrowthMetadata(row.context);
    if ((row.context !== null && !previous) || (change.timing && change.timing.day > row.reportDay)) {
      needsConfirmation = true;
      continue;
    }
    const metadata = evidenceMetadata(change, previous, grantAt);
    const data: Prisma.WorkEvidenceUpdateManyMutationInput = {};
    if (change.actionQuote !== undefined && change.actionQuote !== row.actionQuote) data.actionQuote = change.actionQuote;
    if (change.outcomeQuote !== undefined && change.outcomeQuote !== row.outcomeQuote) {
      if (change.op === "enrich" && row.outcomeQuote !== null) {
        needsConfirmation = true;
        continue;
      }
      data.outcomeQuote = change.outcomeQuote;
      data.stage = change.outcomeQuote ? 2 : 1;
      if (change.outcomeQuote) data.rubric = WORK_EVIDENCE_RUBRIC;
    }
    const observedOn = observedDay(change.timing);
    if (observedOn && observedOn.getTime() !== row.observedOn?.getTime() &&
        (row.observedOn === null || change.op === "correct")) {
      data.observedOn = observedOn;
      data.timePrecision = "day";
    }
    if (canonicalJsonText(metadata) !== canonicalJsonText(previous ?? { format: "assistant-growth-v1" })) {
      data.context = metadata;
    }
    if (!Object.keys(data).length) continue;
    const applied = await reviseWorkEvidence(tx, {
      userId, id: change.evidenceId, revision: change.expectedRevision,
      data, action: `work_evidence.${change.op}`,
      audit: { source: "assistant", requestId, modelId, fields: Object.keys(data) }
    });
    if (!applied) {
      needsConfirmation = true;
      continue;
    }
    receipt.entries.push({
      id: change.evidenceId, revision: change.expectedRevision + 1, ...projectGrowthMetadata(metadata, grantAt)
    });
    revisedSubjects.add(row.abilityCode ?? row.domain);
  }
  await refreshGrowthEvidence(tx, userId, [...revisedSubjects], "correction");
  await refreshGrowthEvidence(tx, userId, [...newSubjects].filter((code) => !revisedSubjects.has(code)), "new_evidence");
  receipt.status = needsConfirmation ? "needs_confirmation" : receipt.entries.length ? "saved" : receipt.status;
  return receipt;
}
