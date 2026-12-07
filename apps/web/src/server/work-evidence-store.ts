import type { Prisma } from "@/generated/prisma/client";
import { abilityGrowthRubricVersion } from "@stepmark/core";
import { assistantMessageDigest } from "./assistant-command";
import { canonicalJsonText } from "./evidence-trace";
import { isReportedWorkRubric, WORK_EVIDENCE_RUBRIC, type groundedWorkEvidence } from "./work-evidence";
import { enqueueAbilityEvidenceResearch, enqueueHabitAbilityResearch } from "./model-fit/enqueue";
import { HABIT_ABILITY_CODES } from "./research/habit-ability-research-repository";
import { invalidateSubjectSnapshots, markSubjectParametersPendingRefit } from "./quant-snapshots";
import { growthEvidenceFence, readGrowthEvidencePool, sameGrowthEvidenceReferences } from "./work-evidence-candidates";
import { projectGrowthMetadata, readGrowthMetadata, type GrowthMetadata } from "./work-evidence-context";
import type { GroundedGrowthChange, GroundedGrowthPlan } from "./work-evidence-proposal";
import { readPersonalModelAiConsent } from "./personal-model-ai-consent";
import { ApiError } from "./security";
import { enqueueAbilityGrowthUpdates } from "./ability-growth-enqueue";
import { saveDerivedAbilityReview, type GroundedAbilityReview } from "./ability-assessment";
import { readOwnerPracticeAbilityCodes } from "./habit-training-evidence";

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
    select: { id: true, digest: true, stage: true, rubric: true, revision: true, reviewStatus: true }
  });
  const modelId = model.slice(0, 100);
  let changed = 0;
  for (const row of evidence) {
    const match = existing.find((item) => item.digest === row.digest);
    if (!match) {
      await tx.workEvidence.create({
        data: { ...row, userId, reportDay, modelId, rubric: WORK_EVIDENCE_RUBRIC }
      });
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
    if (enriched) changed++;
  }
  return changed;
}

export async function lockGrowthEvidenceOwner(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">, userId: string
): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId}::uuid FOR NO KEY UPDATE`;
}

export async function reviseWorkEvidence(
  tx: Prisma.TransactionClient,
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
  await refreshDerivedAbilitySources(tx, input.userId, input.id, input.revision);
  return true;
}

export async function refreshDerivedAbilitySources(
  tx: Prisma.TransactionClient, userId: string, evidenceId: string, revision: number
) {
  const [derived, practices] = await Promise.all([
    tx.workEvidence.findMany({ where: { userId, rubric: abilityGrowthRubricVersion,
      context: { path: ["sourceRefs"], array_contains: [{ evidenceId, revision }] } },
      select: { abilityCode: true } }),
    tx.habitEvent.findMany({ where: { habit: { userId },
      context: { path: ["sourceRef", "evidenceId"], equals: evidenceId } },
      distinct: ["habitId"], select: { habitId: true } })
  ]);
  const abilityCodes = [...derived.flatMap(({ abilityCode }) => abilityCode ? [abilityCode] : []),
    ...(practices.length ? await readOwnerPracticeAbilityCodes(tx, userId) : [])];
  if (abilityCodes.length) await enqueueAbilityGrowthUpdates(tx, { userId, abilityCodes, source: "correction" });
}

/** Reopen calculations that can actually read the changed independent evidence. */
export async function refreshIndependentAbilityEvidence(
  tx: Prisma.TransactionClient, userId: string, subjects: readonly string[]
): Promise<void> {
  await enqueueAbilityGrowthUpdates(tx, { userId, abilityCodes: subjects, source: "correction" });
  const abilityCodes = [...new Set(subjects)].filter((code) =>
    (HABIT_ABILITY_CODES as readonly string[]).includes(code)
  );
  if (!abilityCodes.length) return;
  for (const subjectId of abilityCodes) {
    await invalidateSubjectSnapshots({ db: tx, userId, subjectType: "ability", subjectId });
    await markSubjectParametersPendingRefit({ db: tx, userId, subjectType: "ability", subjectId, modelCode: "ability-dynamic-irt-v1" });
  }
  await enqueueAbilityEvidenceResearch(tx, { userId, abilityCodes, source: "correction" });
  const habits = await tx.habit.findMany({
    where: { userId, archivedAt: null },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true }
  });
  for (const habit of habits) {
    for (const abilityCode of abilityCodes) {
      const receipt = await enqueueHabitAbilityResearch(tx, {
        userId, habitId: habit.id, abilityCode, source: "correction"
      });
      if (!receipt) throw new Error("MODEL_FIT_JOB_RECEIPT_MISSING");
    }
  }
}

export type GrowthEvidenceEntry = {
  id: string;
  revision: number;
} & ReturnType<typeof projectGrowthMetadata>;
export type GrowthEvidenceReceipt = {
  status: "saved" | "none" | "duplicate" | "needs_confirmation";
  entries: GrowthEvidenceEntry[];
  reviewRecorded?: boolean;
  reviewUnavailable?: boolean;
};
export type GrowthEvidenceExecution = GroundedGrowthPlan & {
  fence: string;
  contextGrantAt?: number;
  olderCandidates?: { id: string; revision: number }[];
  review?: GroundedAbilityReview;
  reviewUnavailable?: boolean;
  clock?: { timeZone?: string | undefined; timezoneOffsetMinutes?: number | undefined };
};
const reviewSourceSelect = {
  id: true, revision: true, reportDay: true, taskId: true, observedOn: true, domain: true, actionQuote: true, outcomeQuote: true
} satisfies Prisma.WorkEvidenceSelect;
type ReviewSource = Prisma.WorkEvidenceGetPayload<{ select: typeof reviewSourceSelect }>;

function evidenceMetadata(
  proposal: GroundedGrowthChange, previous: GrowthMetadata | null, grantAt: number | undefined
): GrowthMetadata {
  const metadata: GrowthMetadata = previous ? { ...previous } : { format: "assistant-growth-v1" };
  if (proposal.timing) metadata.timing = proposal.timing;
  if (proposal.materialQuotes?.length) {
    const prior = proposal.op === "correct" ? [] : metadata.materials ?? [];
    metadata.materials = [...new Set([...prior, ...proposal.materialQuotes])].slice(-6);
  } else if (proposal.op === "correct" && ("actionQuote" in proposal || "outcomeQuote" in proposal)) {
    delete metadata.materials;
  }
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
  let needsConfirmation = plan.needsConfirmation;
  const reviewSources = new Map<number, ReviewSource>();
  for (const [index, change] of plan.changes.entries()) {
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
        select: reviewSourceSelect
      });
      reviewSources.set(index, row);
      receipt.entries.push({ id: row.id, revision: row.revision, ...projectGrowthMetadata(metadata, grantAt) });
      continue;
    }
    const row = await tx.workEvidence.findFirst({
      where: { id: change.evidenceId, userId },
      select: { ...reviewSourceSelect, rubric: true, reviewStatus: true, context: true }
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
    if (!Object.keys(data).length) {
      reviewSources.set(index, row);
      continue;
    }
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
    if (plan.review) {
      const updatedSource = await tx.workEvidence.findFirstOrThrow({
        where: { id: row.id, userId }, select: reviewSourceSelect
      });
      reviewSources.set(index, updatedSource);
    }
  }
  if (plan.review && reviewSources.size) {
    const { abilityCodes, reviewRecorded } = await saveDerivedAbilityReview(tx, {
      userId, sources: reviewSources, review: plan.review, ...(plan.clock ? { clock: plan.clock } : {})
    });
    if (abilityCodes.length) await enqueueAbilityGrowthUpdates(tx, { userId, abilityCodes, source: "new_evidence" });
    if (reviewRecorded) receipt.reviewRecorded = true;
  }
  if (plan.reviewUnavailable && reviewSources.size) receipt.reviewUnavailable = true;
  receipt.status = needsConfirmation ? "needs_confirmation" : receipt.entries.length || receipt.reviewRecorded ? "saved" : receipt.status;
  return receipt;
}
