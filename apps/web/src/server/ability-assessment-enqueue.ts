import { abilityCodes, abilityGrowthPolicyVersion } from "@stepmark/core";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { lockModelFitQueue } from "./model-fit-queue-budget";
import { readWorkerConfig } from "./model-fit-worker-config";
import { clearedJobTrace } from "./model-fit/job-store";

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
}) {
  const { userId, evidenceId, revision } = input;
  const identity = jobIdentity(input);
  const dedupeKey = `${NATURAL_ABILITY_ASSESSMENT_MODEL}:${userId}:${evidenceId}:${revision}`;
  await lockModelFitQueue(tx);
  const existing = await tx.modelFitJob.findUnique({ where: { dedupeKey }, select: { status: true } });
  // Let a repeated, authorized request recover a terminal provider failure using the same job.
  if (existing && existing.status !== "FAILED") return;

  if (revision > 0) await cancelNaturalAbilityAssessments(tx, input, revision);
  const full = await tx.modelFitJob.count({ where: live }) >= readWorkerConfig().maxQueueDepth;
  const state = full ? { status: "SKIPPED", lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED } as const :
    { status: "PENDING", lastError: null } as const;
  const inputPayload = { abilityCodes: abilityCodes.filter((code) => input.abilityCodes?.includes(code)) };
  await tx.modelFitJob.upsert({
    where: { dedupeKey },
    create: { ...identity, ...state, dedupeKey, requestedRevision: revision, requestSource: input.source ?? "new_evidence", inputPayload },
    update: { ...clearedJobTrace, ...state, attempts: 0, inputPayload }
  });
}

/** Promote preserved assessment requests after the bounded queue has room. */
export async function admitDeferredNaturalAbilityAssessments(db: PrismaClient, maxDepth: number) {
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
