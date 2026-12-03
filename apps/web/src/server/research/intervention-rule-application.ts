import type { PrismaClient } from "@/generated/prisma/client";
import { requireModelFitQueueCapacity } from "../model-fit-queue-budget";
import { readWorkerConfig } from "../model-fit-worker-config";
import { readTrustedResearchDescribe } from "../native/research-runtime";
import { canonicalJsonText, sha256Text } from "../evidence-trace";
import { supportsResearchCapability } from "./research-capabilities";
import type { AssistantResearchAuthorization } from "./assistant-research-authorization";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  type InterventionRuleJob,
  type InterventionRuleRequest,
  type InterventionRuleWrite,
  type InterventionRuleScoreJob
} from "./intervention-rule-input";
import {
  assertInterventionDecideCurrent,
  readInterventionRuleScoreFeedback,
  readInterventionRuleStudy,
  readScorableInterventionRuleDecision
} from "./intervention-rule-service";
import { readFrozenInterventionRuleDecision } from "./intervention-rule-result";
import {
  createInterventionControl as writeControl,
  createInterventionFeedback as writeFeedback,
  enqueueInterventionRuleResearch as enqueueJob,
  interventionFeedbackDto as feedbackDto,
  lockInterventionGoal as lockGoal,
  lockInterventionOwner as lockOwner,
  readInterventionFeedback as readFeedback,
  readInterventionGoal as readGoal,
  requireInterventionAuthorization as requireAuthorization,
  requireInterventionHabit as requireHabit,
  InterventionRuleUnavailable as Unavailable,
  type InterventionEvidenceRow
} from "./intervention-rule-repository";

async function requireEngine() {
  const worker = readWorkerConfig();
  const described = worker.enabled ? await readTrustedResearchDescribe() : null;
  if (
    !described ||
    !supportsResearchCapability(described, {
      modelCode: MODEL.code,
      modelVersion: MODEL.version,
      mode: MODEL.mode,
      stages: MODEL.stages
    })
  )
    throw new Unavailable("INTERVENTION_ENGINE_UNAVAILABLE");
}

export async function writeInterventionRuleControl(
  db: PrismaClient,
  ownerId: string,
  habitId: string,
  request: Extract<InterventionRuleWrite, { operation: "control" }>
) {
  const authorizedAtMs = Date.now();
  return db.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    await requireHabit(tx, { ownerId, habitId });
    await requireAuthorization(tx, ownerId, authorizedAtMs);
    await lockGoal(tx, ownerId, request.goalId);
    const goal = await readGoal(tx, { ownerId, habitId, goalId: request.goalId });
    if (goal.revision !== request.expectedGoalRevision)
      throw new Unavailable("INTERVENTION_GOAL_STALE");
    const control = await writeControl(tx, { ownerId, habitId, request, authorizedAtMs });
    return {
      ...control,
      goalId: goal.id,
      goalRevision: goal.revision,
      adoptionAllowed: false as const
    };
  });
}

export async function recordInterventionRuleFeedback(
  db: PrismaClient,
  ownerId: string,
  habitId: string,
  request: Extract<InterventionRuleWrite, { operation: "feedback" }>
) {
  const authorizedAtMs = Date.now();
  return db.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    await requireHabit(tx, { ownerId, habitId });
    await requireAuthorization(tx, ownerId, authorizedAtMs);
    const initial = await readFrozenInterventionRuleDecision(
      tx,
      ownerId,
      habitId,
      request.decisionJobId
    );
    await lockGoal(tx, ownerId, initial.job.goalId);
    const frozen = await readFrozenInterventionRuleDecision(
      tx,
      ownerId,
      habitId,
      request.decisionJobId
    );
    if (frozen.row.requestedRevision !== request.expectedDecisionRevision) {
      throw new Unavailable("INTERVENTION_DECISION_STALE");
    }
    await assertInterventionDecideCurrent(tx, { ownerId, habitId, job: frozen.job });
    if (
      authorizedAtMs <= frozen.issuedAtMs ||
      authorizedAtMs < frozen.decision.windowStartMs ||
      authorizedAtMs > frozen.decision.windowEndMs
    )
      throw new Unavailable("INTERVENTION_FEEDBACK_OUTSIDE_WINDOW");
    const saved = await writeFeedback(tx, {
      ownerId,
      habitId,
      request,
      authorizedAtMs,
      dataOrigin: frozen.dataOrigin,
      context: {
        workflowId: frozen.job.workflowId,
        workflowRevision: frozen.job.workflowRevision,
        decisionJobId: frozen.jobId,
        decisionRevision: frozen.row.requestedRevision,
        decisionId: frozen.decision.decisionId,
        goalId: frozen.job.goalId,
        goalVersion: frozen.job.goalVersion,
        candidateId: frozen.decision.selectedCandidateId,
        ...(request.kind === "progress" ? { value: request.value } : {}),
        ...(request.kind === "burden" ? { burden: request.burden } : {}),
        ...(request.kind === "refusal" ? { refusal: true as const } : {})
      }
    });
    return {
      ...saved,
      decisionJobId: frozen.jobId,
      workflowId: frozen.job.workflowId,
      workflowRevision: frozen.job.workflowRevision,
      adoptionAllowed: false as const,
      causalClaim: false as const
    };
  });
}

function assertFeedbackIdentity(
  row: InterventionEvidenceRow,
  feedback: import("./intervention-rule-input").InterventionFeedbackContext,
  frozen: Awaited<ReturnType<typeof readScorableInterventionRuleDecision>>
) {
  if (
    feedback.decisionJobId !== frozen.jobId ||
    feedback.decisionRevision !== frozen.row.requestedRevision ||
    feedback.workflowId !== frozen.job.workflowId ||
    feedback.workflowRevision !== frozen.job.workflowRevision ||
    feedback.decisionId !== frozen.decision.decisionId ||
    feedback.candidateId !== frozen.decision.selectedCandidateId ||
    feedback.goalId !== frozen.job.goalId ||
    feedback.goalVersion !== frozen.job.goalVersion ||
    row.createdAt.getTime() !== feedback.availableAtMs ||
    feedback.availableAtMs <= frozen.issuedAtMs ||
    feedback.availableAtMs < frozen.decision.windowStartMs ||
    feedback.availableAtMs > frozen.decision.windowEndMs
  )
    throw new Unavailable("INTERVENTION_FEEDBACK_MISMATCH");
}

export async function requestInterventionRuleStudy(
  db: PrismaClient,
  ownerId: string,
  habitId: string,
  request: InterventionRuleRequest,
  assistantAuthorization?: AssistantResearchAuthorization
) {
  const authorizedAtMs = Date.now();
  await requireEngine();
  const { consentToResearch: _consentToResearch, ...study } = request;
  return db.$transaction(async (tx) => {
    await lockOwner(tx, ownerId);
    await requireHabit(tx, { ownerId, habitId });
    if (assistantAuthorization) {
      if (assistantAuthorization.authorizedAtMs > authorizedAtMs)
        throw new Unavailable("INTERVENTION_AUTHORIZATION_NOT_YET_VALID");
      await requireAuthorization(
        tx, ownerId, assistantAuthorization.authorizedAtMs, assistantAuthorization.goalRevisions
      );
      if (study.stage === "decide" && (!study.goalId ||
        !assistantAuthorization.goalRevisions.some(({ id }) => id === study.goalId)))
        throw new Unavailable("INTERVENTION_GOAL_NOT_FOUND");
    } else {
      await requireAuthorization(tx, ownerId);
    }
    await requireModelFitQueueCapacity(tx, readWorkerConfig().maxQueueDepth);
    let job: InterventionRuleJob;
    if (study.stage === "decide") {
      await lockGoal(tx, ownerId, study.goalId);
      const prepared = await readInterventionRuleStudy(tx, {
        ownerId,
        habitId,
        goalId: study.goalId,
        controlEvidenceId: study.controlEvidenceId,
        decisionWindowDays: study.decisionWindowDays,
        asOfMs: authorizedAtMs
      });
      if (prepared.goal.revision !== study.expectedGoalRevision)
        throw new Unavailable("INTERVENTION_GOAL_STALE");
      job = {
        ...study,
        schemaVersion: 1,
        authorizedAtMs,
        workflowId: study.requestId,
        workflowRevision: 1,
        goalRevision: prepared.goal.revision,
        goalStatus: prepared.goal.status,
        goalVersion: prepared.goal.version,
        controlRevision: prepared.control.revision,
        evidenceDigest: prepared.evidenceDigest,
        historyDigest: prepared.historyDigest
      };
    } else {
      const initial = await readFrozenInterventionRuleDecision(
        tx,
        ownerId,
        habitId,
        study.decisionJobId
      );
      await lockGoal(tx, ownerId, initial.job.goalId);
      const frozen = await readScorableInterventionRuleDecision(tx, {
        ownerId,
        habitId,
        decisionJobId: study.decisionJobId,
        asOfMs: authorizedAtMs
      });
      if (frozen.row.requestedRevision !== study.expectedDecisionRevision) {
        throw new Unavailable("INTERVENTION_DECISION_STALE");
      }
      const ids = study.feedback.map((entry) => entry.evidenceId);
      const rows = await readFeedback(tx, { ownerId, habitId, feedbackIds: ids });
      const closedContexts = rows.map(({ feedback }) => ({ ...feedback, closed: true }));
      const desiredFeedback = rows.map(({ row }, index) => ({
        evidenceId: row.id,
        revision: study.feedback[index]!.expectedRevision + 1
      }));
      const closedRows = rows.map(({ row }, index) => ({
        ...row,
        revision: desiredFeedback[index]!.revision
      }));
      const dto = closedRows.map((row, index) => feedbackDto(row, ownerId, closedContexts[index]));
      const scoreJob: InterventionRuleScoreJob = {
        ...study,
        schemaVersion: 1,
        authorizedAtMs,
        workflowId: frozen.job.workflowId,
        workflowRevision: frozen.job.workflowRevision,
        decisionRevision: frozen.row.requestedRevision,
        decisionResponseHash: frozen.responseHash,
        decisionEngineSha256: frozen.engineSha256,
        decisionEngineVersion: frozen.engineVersion,
        feedback: desiredFeedback,
        feedbackDigest: sha256Text(canonicalJsonText(dto))
      };
      let hasAlreadyClosed = false;
      rows.forEach(({ row, feedback }, index) => {
        assertFeedbackIdentity(row, feedback, frozen);
        const expectedRevision = study.feedback[index]!.expectedRevision;
        if (row.revision === expectedRevision && !feedback.closed) return;
        if (row.revision === expectedRevision + 1 && feedback.closed) {
          hasAlreadyClosed = true;
          return;
        }
        throw new Unavailable("INTERVENTION_FEEDBACK_STALE");
      });
      if (hasAlreadyClosed) {
        const existing = await tx.modelFitJob.findUnique({
          where: { dedupeKey: `intervention:${ownerId}:score:${study.requestId}` },
          select: { id: true }
        });
        if (!existing) throw new Unavailable("INTERVENTION_FEEDBACK_STALE");
      }
      job = scoreJob;
      for (const [index, { row, feedback }] of rows.entries()) {
        const expectedRevision = study.feedback[index]!.expectedRevision;
        if (row.revision !== expectedRevision) continue;
        const updated = await tx.workEvidence.updateMany({
          where: { id: row.id, userId: ownerId, revision: expectedRevision },
          data: { context: closedContexts[index]!, revision: { increment: 1 } }
        });
        if (updated.count !== 1) throw new Unavailable("INTERVENTION_FEEDBACK_STALE");
      }
      // Verify the exact closed native DTO against the same workflow before enqueue.
      const verified = await readInterventionRuleScoreFeedback(tx, {
        ownerId,
        habitId,
        frozen,
        feedback: scoreJob.feedback
      });
      if (sha256Text(canonicalJsonText(verified)) !== scoreJob.feedbackDigest) {
        throw new Unavailable("INTERVENTION_SCORE_INPUT_STALE");
      }
    }
    return enqueueJob(tx, { ownerId, habitId, job });
  });
}
