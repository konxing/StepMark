import { abilityCodes, abilityGrowthPolicyVersion } from "@stepmark/core";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { readNaturalAbilityAssessmentInput } from "./ability-assessment";
import { lockModelFitQueue } from "./model-fit-queue-budget";
import { readWorkerConfig } from "./model-fit-worker-config";
import { clearedJobTrace } from "./model-fit/job-store";
import { groundedWorkSource } from "./work-evidence";
import { lockGrowthEvidenceOwner } from "./work-evidence-lock";
import { currentAbilityReviewProtocol } from "./ability-assessment-protocol";

export const NATURAL_ABILITY_ASSESSMENT_JOB = "natural_ability_review";
export const NATURAL_ABILITY_ASSESSMENT_MODEL = `natural-ability-review-v${abilityGrowthPolicyVersion}`;
export const NATURAL_ABILITY_ASSESSMENT_SUBJECT = "work_evidence";
export const NATURAL_ABILITY_ASSESSMENT_DEFERRED = "ABILITY_ASSESSMENT_AWAITING_CAPACITY";
type QueueWriter = Pick<Prisma.TransactionClient, "modelFitJob" | "$executeRaw">;
type AssessmentSource = { userId: string; evidenceId: string };
const live = { status: { in: ["PENDING", "CLAIMED"] } } satisfies Prisma.ModelFitJobWhereInput;
const deferred = {
  jobType: NATURAL_ABILITY_ASSESSMENT_JOB,
  modelCode: NATURAL_ABILITY_ASSESSMENT_MODEL,
  status: "SKIPPED",
  lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED
} as const;
const interruptedReview = {
  jobType: NATURAL_ABILITY_ASSESSMENT_JOB, modelCode: NATURAL_ABILITY_ASSESSMENT_MODEL,
  subjectType: NATURAL_ABILITY_ASSESSMENT_SUBJECT, status: "CANCELLED", lastError: "cancelled_by_owner"
} as const;
const resubmitRequired = "ABILITY_ASSESSMENT_RESUBMIT_REQUIRED";

function jobIdentity({ userId, evidenceId }: AssessmentSource) {
  return {
    userId, subjectId: evidenceId, subjectType: NATURAL_ABILITY_ASSESSMENT_SUBJECT,
    jobType: NATURAL_ABILITY_ASSESSMENT_JOB, modelCode: NATURAL_ABILITY_ASSESSMENT_MODEL
  };
}

export async function cancelNaturalAbilityAssessments(tx: Pick<QueueWriter, "modelFitJob">, source: AssessmentSource,
  supersededBy?: number) {
  const where = { ...jobIdentity(source),
    ...(supersededBy === undefined ? {} : { requestedRevision: { lt: supersededBy } }) };
  await tx.modelFitJob.updateMany({ where: { ...where,
    OR: [{ status: "PENDING" }, { status: "SKIPPED", lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED }] },
    data: { status: "CANCELLED", notBefore: null, lastError: "ability_assessment_source_changed" } });
  await tx.modelFitJob.updateMany({ where: { ...where, status: "CLAIMED", cancelRequestedAt: null },
    data: { cancelRequestedAt: new Date() } });
}

export async function enqueueNaturalAbilityAssessment(tx: QueueWriter, input: AssessmentSource & {
  revision: number;
  source?: "new_evidence" | "correction";
  abilityCodes?: readonly string[];
  resumeCancelledOnly?: boolean;
}) {
  const { userId, evidenceId, revision } = input;
  const identity = jobIdentity(input);
  const requestedAbilities = abilityCodes.filter((code) => input.abilityCodes?.includes(code));
  const protocol = currentAbilityReviewProtocol();
  const dedupeKey = `${NATURAL_ABILITY_ASSESSMENT_MODEL}:${userId}:${evidenceId}:${revision}:${protocol?.id ?? "unconfigured"}`;
  await lockModelFitQueue(tx);
  const existing = await tx.modelFitJob.findUnique({ where: { dedupeKey, ...identity }, select: { dedupeKey: true, status: true, lastError: true } });
  const cancelledWhere = { ...identity, requestedRevision: revision, status: "CANCELLED",
    lastError: { in: [interruptedReview.lastError, resubmitRequired] } } satisfies Prisma.ModelFitJobWhereInput;
  const barrier = await tx.modelFitJob.findFirst({ where: cancelledWhere,
    orderBy: { updatedAt: "desc" }, select: { dedupeKey: true, status: true, lastError: true } });
  const resume = existing ?? barrier;
  if (input.resumeCancelledOnly) {
    if (resume?.status !== "CANCELLED" ||
        (resume.lastError !== interruptedReview.lastError && resume.lastError !== resubmitRequired)) return false;
  } else if (barrier || (existing && existing.status !== "FAILED")) return false;

  if (revision > 0) await cancelNaturalAbilityAssessments(tx, input, revision);
  const full = await tx.modelFitJob.count({ where: live }) >= readWorkerConfig().maxQueueDepth;
  const state = full ? { status: "SKIPPED", lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED } as const :
    { status: "PENDING", lastError: null } as const;
  const inputPayload = { abilityCodes: requestedAbilities,
    ...(protocol ? { assessmentProtocolId: protocol.id } : {}) };
  // A new scorer key must not bypass an old source's explicit resubmission
  // barrier. Only the existing consent-checked resubmission path can reopen it.
  if (input.resumeCancelledOnly) await tx.modelFitJob.updateMany({ where: cancelledWhere,
    data: { lastError: "ABILITY_ASSESSMENT_SUPERSEDED_BY_RESUBMISSION" } });
  await tx.modelFitJob.upsert({
    where: { dedupeKey: input.resumeCancelledOnly ? resume!.dedupeKey : dedupeKey },
    create: { ...identity, ...state, dedupeKey, requestedRevision: revision, requestSource: input.source ?? "new_evidence", inputPayload },
    update: { ...clearedJobTrace, ...state, attempts: 0, inputPayload, dedupeKey }
  });
  return true;
}

async function recoverInterruptedNaturalAbilityAssessments(db: PrismaClient) {
  const candidates = await db.modelFitJob.findMany({ where: interruptedReview, orderBy: [{ updatedAt: "asc" }, { id: "asc" }],
    take: 10, select: { id: true, userId: true, subjectId: true, requestedRevision: true } });
  for (const job of candidates) {
    await db.$transaction(async (tx) => {
      await lockGrowthEvidenceOwner(tx, job.userId);
      const scope = { userId: job.userId, evidenceId: job.subjectId, revision: job.requestedRevision };
      const input = await readNaturalAbilityAssessmentInput(tx, scope);
      // A saved assistant receipt ties consentToAI to this material version. A
      // placeholder job or a research consent timestamp alone cannot establish it.
      const receipt = input?.source.actionQuote && groundedWorkSource(input.source.actionQuote, input.source.actionQuote, "action") &&
        await tx.assistantAction.findFirst({ where: { userId: job.userId, AND: [
          { result: { path: ["growthEvidence", "reviewPending"], equals: true } },
          { result: { path: ["growthEvidence", "entries"], array_contains: [{ id: job.subjectId, revision: job.requestedRevision }] } }
        ] }, select: { id: true } });
      await tx.modelFitJob.updateMany({ where: { ...interruptedReview, ...job }, data: receipt
        ? { ...clearedJobTrace, status: "SKIPPED", lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED, attempts: 0 }
        : { lastError: input ? resubmitRequired : "ability_assessment_source_changed" } });
    });
  }
}

/** Promote preserved assessment requests after the bounded queue has room. */
export async function admitDeferredNaturalAbilityAssessments(db: PrismaClient, maxDepth: number) {
  await recoverInterruptedNaturalAbilityAssessments(db);
  if (!await db.modelFitJob.findFirst({ where: deferred, select: { id: true } })) return 0;
  return db.$transaction(async (tx) => {
    await lockModelFitQueue(tx);
    const slots = maxDepth - await tx.modelFitJob.count({ where: live });
    if (slots <= 0) return 0;
    const pending = await tx.modelFitJob.findMany({ where: deferred, orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true }, take: Math.min(10, slots) });
    const admitted = await tx.modelFitJob.updateMany({ where: { ...deferred, id: { in: pending.map(({ id }) => id) } },
      data: { status: "PENDING", lastError: null } });
    return admitted.count;
  });
}
