import type { PrismaClient } from "@/generated/prisma/client";
import {
  prepareNativeResearchOutcomePersistence,
  type NativeResearchBatchOutcome,
  type ResearchJobFence,
  type ResearchNativeRuntime
} from "./native-research-outcome";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  parseInterventionRuleJob,
  type InterventionRuleJob
} from "./intervention-rule-input";
import {
  InterventionRuleUnavailable,
  interventionJobScope,
  lockInterventionGoal,
  lockInterventionOwner
} from "./intervention-rule-repository";
import {
  interventionJobSelection,
  readFrozenInterventionRuleDecision
} from "./intervention-rule-result";
import {
  assertInterventionDecideCurrent,
  assertInterventionScoreCurrent,
  runInterventionRule
} from "./intervention-rule-service";

type Scope = { ownerId: string; habitId: string };
type CommitInput = Scope & {
  job: InterventionRuleJob;
  fence: ResearchJobFence;
  signal?: AbortSignal;
};

async function assertCurrent(
  db: Parameters<typeof runInterventionRule>[0],
  input: Scope & { job: InterventionRuleJob; asOfMs: number }
) {
  if (input.job.stage === "decide") {
    await assertInterventionDecideCurrent(db, { ...input, job: input.job });
  } else {
    await assertInterventionScoreCurrent(db, { ...input, job: input.job });
  }
}

export async function runInterventionRuleJob(
  db: PrismaClient,
  input: Scope & {
    asOfMs: number;
    fence: ResearchJobFence;
  },
  runtime: ResearchNativeRuntime
): Promise<NativeResearchBatchOutcome> {
  const row = await db.modelFitJob.findFirst({
    where: { id: input.fence.jobId, ...interventionJobScope(input.ownerId, input.habitId) },
    select: interventionJobSelection
  });
  if (
    !row ||
    row.status !== "CLAIMED" ||
    row.leaseToken !== input.fence.leaseToken ||
    row.attempts !== input.fence.attempt ||
    row.requestedRevision !== input.fence.requestedRevision ||
    row.cancelRequestedAt !== null ||
    !row.claimExpiresAt ||
    row.claimExpiresAt.getTime() <= input.asOfMs
  )
    throw new InterventionRuleUnavailable("INTERVENTION_JOB_STALE");
  const job = parseInterventionRuleJob(row.inputPayload);
  return runInterventionRule(db, { ...input, job, jobId: row.id }, runtime);
}

/** B09 commit hook used by the shared queue; stale currentness performs no write. */
export async function commitInterventionRuleJob(
  db: PrismaClient,
  input: CommitInput,
  outcome: NativeResearchBatchOutcome
) {
  const prepared = prepareNativeResearchOutcomePersistence({
    userId: input.ownerId,
    subjectType: MODEL.subjectType,
    subjectId: input.habitId,
    jobType: MODEL.jobType,
    fence: input.fence,
    inputPayload: input.job
  }, outcome);
  return db.$transaction(async (tx) => {
    await lockInterventionOwner(tx, input.ownerId);
    const goalId = input.job.stage === "decide"
      ? input.job.goalId
      : (await readFrozenInterventionRuleDecision(
        tx,
        input.ownerId,
        input.habitId,
        input.job.decisionJobId
      )).job.goalId;
    await lockInterventionGoal(tx, input.ownerId, goalId);
    await assertCurrent(tx, { ...input, asOfMs: Date.now() });
    input.signal?.throwIfAborted();
    return tx.modelFitJob.updateMany({
      where: {
        ...prepared.where,
        claimExpiresAt: { gt: new Date() }
      },
      data: prepared.data
    });
  });
}
