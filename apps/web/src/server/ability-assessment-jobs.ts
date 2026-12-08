import { abilityGrowthPolicyVersion } from "@stepmark/core";
import { AiCapacityError } from "./ai-admission";
import { naturalAssessmentRetryDelay, readNaturalAbilityAssessmentInput, reviewNaturalAbilityAssessment, saveNaturalAbilityAssessment } from "./ability-assessment";
import { NATURAL_ABILITY_ASSESSMENT_JOB, NATURAL_ABILITY_ASSESSMENT_MODEL,
  NATURAL_ABILITY_ASSESSMENT_SUBJECT } from "./ability-assessment-enqueue";
import { enqueueAbilityGrowthUpdates } from "./ability-growth-enqueue";
import type { JobHandler, JobLease, QueueAttempt } from "./model-fit/contracts";
import { finishClaim } from "./model-fit/job-store";
import { lockGrowthEvidenceOwner } from "./work-evidence-lock";
import { ASSESSMENT_PROTOCOL_CHANGED } from "./ability-assessment-protocol";

const sourceWithdrawn = "ABILITY_ASSESSMENT_SOURCE_UNAVAILABLE";
const leaseLost = "JOB_LEASE_LOST";
const inputChanged = "ABILITY_ASSESSMENT_INPUT_CHANGED";
const providerUnavailable = "ABILITY_ASSESSMENT_PROVIDER_UNAVAILABLE";

function prepareAssessment({ db, job, fence }: QueueAttempt, review: typeof reviewNaturalAbilityAssessment) {
  const scope = { userId: job.userId, evidenceId: job.subjectId, revision: job.requestedRevision };
  const lease: JobLease = { id: job.id, status: "CLAIMED", attempts: fence.attempt, leaseToken: fence.leaseToken };
  const payload = job.inputPayload;
  const expectedProtocolId = payload && typeof payload === "object" && !Array.isArray(payload) &&
    typeof payload.assessmentProtocolId === "string" ? payload.assessmentProtocolId : undefined;

  async function run() {
    const input = await readNaturalAbilityAssessmentInput(db, scope);
    if (!input) throw new Error(sourceWithdrawn);
    const inputText = JSON.stringify(input);
    const beforeSend = async () => {
      fence.signal.throwIfAborted();
      const held = await db.modelFitJob.findFirst({ where: { ...lease, requestedRevision: job.requestedRevision,
        claimExpiresAt: { gt: new Date() }, cancelRequestedAt: null, user: { deletedAt: null } }, select: { id: true } });
      if (!held) throw new Error(leaseLost);
      const current = await readNaturalAbilityAssessmentInput(db, scope);
      if (!current) throw new Error(sourceWithdrawn);
      if (JSON.stringify(current) !== inputText) throw new Error(inputChanged);
    };
    const result = await review(db, input, { signal: fence.signal, beforeSend,
      ...(expectedProtocolId ? { expectedProtocolId } : {}) });
    if (!result) {
      await beforeSend();
      throw new Error(providerUnavailable);
    }
    return { inputText, result };
  }

  return {
    run,
    completion(value, now) {
      const { inputText, result } = value as Awaited<ReturnType<typeof run>>;
      const data = { modelVersion: abilityGrowthPolicyVersion };
      return { data, commit: () => db.$transaction(async (tx) => {
        await lockGrowthEvidenceOwner(tx, job.userId);
        fence.signal.throwIfAborted();
        const current = await readNaturalAbilityAssessmentInput(tx, scope);
        if (!current) throw new Error(sourceWithdrawn);
        if (JSON.stringify(current) !== inputText) throw new Error(inputChanged);
        const finished = await finishClaim(tx, { job, lease }, { data, requireJobIdentity: true,
          authorizedOwner: { deletedAt: null } }, now);
        if (finished.count !== 1) return finished;

        const saved = await saveNaturalAbilityAssessment(tx, current, result);
        if (saved.abilityCodes.length) await enqueueAbilityGrowthUpdates(tx, {
          userId: job.userId, abilityCodes: saved.abilityCodes,
          source: job.requestSource === "correction" ? "correction" : "new_evidence"
        });
        await tx.modelFitJob.update({ where: { id: job.id }, data: { result: { reviewRecorded: saved.reviewRecorded,
          assessmentCount: result.assessments.length, practiceRecorded: Boolean(result.practice),
          canonicalContributionCount: result.assessments.filter(({ modelContribution }) => modelContribution !== undefined).length,
          assessmentIssues: result.assessmentIssues ?? [],
          assessmentNotice: result.assessmentNotice ?? null } } });
        return finished;
      }) };
    }
  } satisfies ReturnType<JobHandler["prepare"]>;
}

export function createNaturalAbilityAssessmentHandler(review = reviewNaturalAbilityAssessment): JobHandler {
  return {
    matches: (job) => job.jobType === NATURAL_ABILITY_ASSESSMENT_JOB && job.modelCode === NATURAL_ABILITY_ASSESSMENT_MODEL &&
      job.subjectType === NATURAL_ABILITY_ASSESSMENT_SUBJECT && job.requestedRevision >= 0,
    available: true,
    terminalStatus: (error) => error instanceof Error && [sourceWithdrawn, ASSESSMENT_PROTOCOL_CHANGED].includes(error.message)
      ? "CANCELLED" : undefined,
    deferUntil: (error, now) => {
      if (error instanceof AiCapacityError) return new Date(now.getTime() + error.retryAfter * 1000);
      const delay = naturalAssessmentRetryDelay(error);
      if (delay !== null) return new Date(now.getTime() + delay);
    },
    prepare: (attempt) => prepareAssessment(attempt, review)
  };
}
