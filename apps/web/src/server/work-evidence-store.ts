import type { Prisma } from "@/generated/prisma/client";
import { abilityGrowthRubricVersion } from "@stepmark/core";
import { assistantMessageDigest, assistantObservedDay, conversationalOpportunityKey, type SafeAssistantCommand } from "./assistant-command";
import { canonicalJsonText } from "./evidence-trace";
import { isReportedWorkRubric, WORK_EVIDENCE_RUBRIC, type groundedWorkEvidence } from "./work-evidence";
import { enqueueAbilityEvidenceResearch, enqueueHabitAbilityResearch } from "./model-fit/enqueue";
import { HABIT_ABILITY_CODES } from "./research/habit-ability-research-repository";
import { invalidateSubjectSnapshots, markSubjectParametersPendingRefit } from "./quant-snapshots";
import { growthEvidenceFence, readGrowthEvidencePool, sameGrowthEvidenceReferences } from "./work-evidence-candidates";
import { projectGrowthMetadata, readGrowthAssessmentAttribution, readGrowthMetadata, type GrowthMetadata } from "./work-evidence-context";
import type { GroundedGrowthChange, GroundedGrowthPlan } from "./work-evidence-proposal";
import { readPersonalModelAiConsent } from "./personal-model-ai-consent";
import { ApiError } from "./security";
import { enqueueAbilityGrowthUpdates } from "./ability-growth-enqueue";
import { naturalAbilityCodesForSource, naturalAbilitySourceSelect, readNaturalAbilityAssessmentInput } from "./ability-assessment";
import { readHabitAbilityLinks, readOwnerPracticeAbilityCodes } from "./habit-training-evidence";
import { cancelNaturalAbilityAssessments, enqueueNaturalAbilityAssessment } from "./ability-assessment-enqueue";
import { lockGrowthEvidenceOwner } from "./work-evidence-lock";
import { workEvidenceAssessmentRevision } from "./work-evidence-assessment-revision";

export { lockGrowthEvidenceOwner } from "./work-evidence-lock";

const reviewSourceSelect = { ...naturalAbilitySourceSelect, assistanceLevel: true, independentContribution: true,
  taskDifficulty: true, timePrecision: true } satisfies Prisma.WorkEvidenceSelect;
type ReviewSource = Prisma.WorkEvidenceGetPayload<{ select: typeof reviewSourceSelect }>;

function assessmentMaterial(row: ReviewSource) {
  const metadata = readGrowthMetadata(row.context);
  const clock = metadata?.assessmentClock ?? metadata?.timing;
  return canonicalJsonText([row.actionQuote, row.outcomeQuote, row.observedOn?.toISOString() ?? null,
    row.timePrecision, row.assistanceLevel, row.independentContribution, row.taskDifficulty, row.taskId,
    row.reviewStatus === "rejected", metadata?.materials ?? [], readGrowthAssessmentAttribution(metadata),
    metadata?.assessmentHabit ?? null, clock?.timeZone ?? null, clock?.timezoneOffsetMinutes ?? null]);
}

async function scheduleNaturalAssessment(tx: Prisma.TransactionClient, userId: string, row: ReviewSource,
  source: "new_evidence" | "correction", resumeCancelledOnly = false) {
  const metadata = readGrowthMetadata(row.context);
  const attribution = readGrowthAssessmentAttribution(metadata);
  if (!row.observedOn || row.reviewStatus === "rejected" || attribution.contribution === false || attribution.assistance === "delegated") {
    await cancelNaturalAbilityAssessments(tx, { userId, evidenceId: row.id });
    return false;
  }
  const habitId = metadata?.assessmentHabit?.id;
  const links = habitId ? await readHabitAbilityLinks(tx, userId, habitId) : [];
  const queued = await enqueueNaturalAbilityAssessment(tx, { userId, evidenceId: row.id, revision: workEvidenceAssessmentRevision(row), source, resumeCancelledOnly,
    abilityCodes: [...new Set([...naturalAbilityCodesForSource(row.domain), ...links.map(({ abilityCode }) => abilityCode)])] });
  return !resumeCancelledOnly || queued;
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

export async function reviseWorkEvidence(
  tx: Prisma.TransactionClient,
  input: {
    userId: string; id: string; revision: number; action: string;
    data: Prisma.WorkEvidenceUpdateManyMutationInput; audit: Prisma.InputJsonObject;
  }
): Promise<boolean> {
  const where = { id: input.id, userId: input.userId };
  const previous = await tx.workEvidence.findFirst({ where: { ...where, revision: input.revision }, select: reviewSourceSelect });
  if (!previous) return false;
  const changed = await tx.workEvidence.updateMany({
    where: { ...where, revision: input.revision },
    data: { ...input.data, revision: { increment: 1 } }
  });
  if (changed.count !== 1) return false;
  await tx.auditLog.create({ data: {
    userId: input.userId, action: input.action, subject: input.id,
    details: { ...input.audit, revision: input.revision + 1 }
  } });
  if (isReportedWorkRubric(previous.rubric)) {
    const updated = await tx.workEvidence.findFirstOrThrow({ where, select: reviewSourceSelect });
    const previousAssessment = workEvidenceAssessmentRevision(previous);
    const materialChanged = assessmentMaterial(previous) !== assessmentMaterial(updated);
    const assessmentRevision = materialChanged ? null : previousAssessment;
    if (updated.assessmentRevision !== assessmentRevision) {
      await tx.workEvidence.updateMany({ where: { ...where, revision: updated.revision }, data: { assessmentRevision } });
    }
    if (materialChanged) {
      await refreshDerivedAbilitySources(tx, input.userId, input.id, previousAssessment);
      await scheduleNaturalAssessment(tx, input.userId, { ...updated, assessmentRevision }, "correction");
    }
  }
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
  reviewPending?: boolean;
};
export type GrowthEvidenceExecution = GroundedGrowthPlan & {
  fence: string;
  contextGrantAt?: number;
  olderCandidates?: { id: string; revision: number }[];
  clock?: { timeZone?: string | undefined; timezoneOffsetMinutes?: number | undefined };
  reviewResubmission?: { id: string; revision: number };
};

function evidenceMetadata(
  proposal: GroundedGrowthChange, previous: GrowthMetadata | null, grantAt: number | undefined,
  oldOutcome: string | null, replacesAction: boolean
): GrowthMetadata {
  const metadata: GrowthMetadata = previous ? { ...previous } : { format: "assistant-growth-v1" };
  if (proposal.timing) metadata.timing = proposal.timing;
  if (proposal.op === "create" && proposal.materialKey) metadata.materialKey = proposal.materialKey;
  if (proposal.materialQuotes?.length || proposal.op === "correct") {
    const replacesMaterials = proposal.op === "correct" &&
      (replacesAction || (proposal.outcomeQuote === undefined && Boolean(proposal.materialQuotes?.length)));
    if (replacesMaterials) {
      if (proposal.materialKey) metadata.materialKey = proposal.materialKey;
      else delete metadata.materialKey;
    }
    const removesOutcome = proposal.op === "correct" && proposal.outcomeQuote !== undefined && proposal.outcomeQuote !== oldOutcome;
    const prior = replacesMaterials ? [] : (metadata.materials ?? []).filter((quote) => !removesOutcome || !oldOutcome || !quote.includes(oldOutcome));
    const material = [...new Set([...prior, ...(proposal.materialQuotes ?? [])])].slice(0, 12);
    if (material.length) metadata.materials = material;
    else delete metadata.materials;
  }
  if (proposal.statedAssistance) {
    metadata.assessmentAttribution = { ...metadata.assessmentAttribution, assistance: proposal.statedAssistance.assistance };
    metadata.materials = [...new Set([...(metadata.materials ?? []), proposal.statedAssistance.quote])].slice(0, 12);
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
  input: { userId: string; requestId: string; reportDay: string; model: string; plan: GrowthEvidenceExecution; message?: string;
    command?: SafeAssistantCommand; signal?: AbortSignal }
): Promise<GrowthEvidenceReceipt> {
  const { userId, requestId, reportDay, plan } = input;
  const receipt: GrowthEvidenceReceipt = {
    status: plan.needsConfirmation ? "needs_confirmation" : plan.duplicate ? "duplicate" : "none", entries: []
  };
  if (!plan.changes.length && !plan.reviewResubmission) return receipt;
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
  const { command } = input;
  if (plan.reviewResubmission) {
    const { id, revision } = plan.reviewResubmission;
    const row = await tx.workEvidence.findFirst({ where: { id, userId, revision }, select: reviewSourceSelect });
    if (row && await readNaturalAbilityAssessmentInput(tx, { userId, evidenceId: id, revision: workEvidenceAssessmentRevision(row) }) &&
        await scheduleNaturalAssessment(tx, userId, row, "correction", true)) receipt.reviewPending = true;
  }
  const practiceDay = command ? assistantObservedDay(reportDay, command) : reportDay;
  const practiceTarget = command?.intent === "record_opportunity" && command.status === "done" && command.target && (command.when || command.occurredOn)
    ? { id: command.target.id, day: practiceDay,
      opportunityKey: conversationalOpportunityKey(practiceDay, input.message ?? "") } : null;
  const clock = {
    ...(plan.clock?.timeZone === undefined ? {} : { timeZone: plan.clock.timeZone }),
    ...(plan.clock?.timezoneOffsetMinutes === undefined ? {} : { timezoneOffsetMinutes: plan.clock.timezoneOffsetMinutes })
  };
  for (const change of plan.changes) {
    if (change.op === "create") {
      const metadata = evidenceMetadata(change, null, grantAt, null, false);
      const observedOn = observedDay(metadata.timing);
      if (Object.keys(clock).length) metadata.assessmentClock = clock;
      if (practiceTarget && observedOn?.toISOString().slice(0, 10) === practiceTarget.day) metadata.assessmentHabit = practiceTarget;
      const row = await tx.workEvidence.create({
        data: {
          userId, reportDay, modelId, domain: change.domain, rubric: WORK_EVIDENCE_RUBRIC,
          // Multiple excerpts from one report are evidence of one task, not
          // several independent performances. A named practice keeps its event identity.
          taskId: practiceTarget
            ? `practice:${assistantMessageDigest(JSON.stringify([practiceTarget.id, practiceTarget.opportunityKey]))}`
            : `conversation:${requestId.toLowerCase()}:${observedOn?.toISOString().slice(0, 10) ?? "unknown"}`,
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
      if (await scheduleNaturalAssessment(tx, userId, row, "new_evidence")) receipt.reviewPending = true;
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
    const metadata = evidenceMetadata(change, previous, grantAt, row.outcomeQuote,
      change.actionQuote !== undefined && change.actionQuote !== row.actionQuote);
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
      if (Object.keys(clock).length) metadata.assessmentClock = clock;
    }
    const eventDate = (data.observedOn instanceof Date ? data.observedOn : row.observedOn)?.toISOString().slice(0, 10);
    if (practiceTarget && eventDate === practiceTarget.day) metadata.assessmentHabit = practiceTarget;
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
    const updated = await tx.workEvidence.findFirstOrThrow({ where: { id: row.id, userId }, select: reviewSourceSelect });
    if (workEvidenceAssessmentRevision(updated) !== workEvidenceAssessmentRevision(row) && updated.observedOn) receipt.reviewPending = true;
  }
  receipt.status = needsConfirmation ? "needs_confirmation" : receipt.entries.length || receipt.reviewRecorded ? "saved" : receipt.status;
  return receipt;
}
