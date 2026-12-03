import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { AiCompletionDiagnostics } from "./ai-completion-contract";
import {
  assessResearchActions,
  DECISION_MAX_ACTIONS,
  DECISION_PROMPT_VERSION,
  DECISION_SCHEMA_VERSION,
  rejectResearchAction,
  type DecisionCandidate,
  type DecisionOutcome,
  type DecisionReceipt,
  type DecisionRequest,
  type ProposedDecision
} from "./assistant-decision";
import type { OwnedHabit } from "./assistant-command";
import { titleGrounded, type OwnedGoal } from "./assistant-goal-command";
import { evaluateFollowUp, hasDurableAssistantReceipt } from "./assistant-follow-up-gate";
import { ModelFitQueueFullError } from "./model-fit-queue";
import { lockModelFitQueue } from "./model-fit-queue-budget";
import { readWorkerConfig } from "./model-fit-worker-config";
import { readTrustedResearchDescribe } from "./native/research-runtime";
import { abilityContextAssistantHandler } from "./research/ability-context-assistant";
import { abilityMeasurementAssistantHandler } from "./research/ability-measurement-assistant";
import { isAssistantResearchAuthorized } from "./research/assistant-research-authorization";
import { dualHabitAssistantHandler } from "./research/dual-habit-assistant";
import { hierarchicalHabitAssistantHandler } from "./research/hierarchical-habit-assistant";
import { interventionRuleAssistantHandler } from "./research/intervention-rule-assistant";
import { learningDualAssistantHandler } from "./research/learning-dual-assistant";
import { assistantResearchCatalog, isAbilityCode, type AssistantResearchCapability } from "./research/research-capabilities";
import type { AssistantResearchGrant } from "./research/research-job-input";
import {
  feedbackResultSummary,
  prepareHandlerCandidates,
  type AssistantHandlerContext,
  type AssistantResearchHandler
} from "./research/shared-assistant";
import { ApiError, enforceRateLimit } from "./security";

const DAY_MS = 86_400_000;
const DECISION_REQUEST_RETENTION_MS = 30 * DAY_MS;
const MAX_OWNER_DAILY_RESEARCH = 3;
const MAX_GLOBAL_DAILY_RESEARCH = 60;
const declined = /(?:不(?:要|必|用|想)?|别|停止)(?:再)?(?:研究|分析|安排后台)|只(?:想)?聊天/u;
const activeJob = ["PENDING", "CLAIMED"] as const;

/** Exact jobType dispatch is closed: registering metadata alone is never executable. */
export const ASSISTANT_RESEARCH_HANDLERS: ReadonlyMap<string, AssistantResearchHandler> = new Map([
  dualHabitAssistantHandler,
  abilityMeasurementAssistantHandler,
  hierarchicalHabitAssistantHandler,
  abilityContextAssistantHandler,
  learningDualAssistantHandler,
  interventionRuleAssistantHandler
].map((handler) => [handler.jobType, handler]));

function handlerFor(capability: AssistantResearchCapability) {
  const handler = ASSISTANT_RESEARCH_HANDLERS.get(capability.jobType);
  return handler?.jobType === capability.jobType ? handler : undefined;
}

export async function readAssistantResearchCatalog() {
  try {
    return assistantResearchCatalog(readWorkerConfig().enabled ? await readTrustedResearchDescribe() : null);
  } catch {
    return assistantResearchCatalog(null);
  }
}

async function linkedTargets(
  db: Pick<Prisma.TransactionClient, "goalLink">,
  goalRevisions: DecisionRequest["goalRevisions"]
) {
  if (goalRevisions.length === 0) return [];
  return db.goalLink.findMany({
    where: {
      goalId: { in: goalRevisions.map(({ id }) => id) },
      targetType: { in: ["habit", "ability", "work_evidence"] }
    },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: 12,
    select: { targetType: true, targetId: true }
  });
}

async function preparationTargets(
  db: Prisma.TransactionClient,
  input: { message: string; habits: readonly OwnedHabit[] },
  goalRevisions: DecisionRequest["goalRevisions"]
) {
  const links = await linkedTargets(db, goalRevisions);
  const owned = new Set(input.habits.map(({ id }) => id));
  const habitIds = [...new Set([
    ...input.habits.filter((habit) => titleGrounded(habit.title, input.message)).map(({ id }) => id),
    ...links.filter((link) => link.targetType === "habit" && owned.has(link.targetId)).map(({ targetId }) => targetId)
  ])].slice(0, 3);
  const abilityCodes = [...new Set(links
    .filter((link) => link.targetType === "ability" && isAbilityCode(link.targetId))
    .map(({ targetId }) => targetId))].slice(0, 4);
  const evidenceIds = [...new Set(links
    .filter((link) => link.targetType === "work_evidence")
    .map(({ targetId }) => targetId))].slice(0, 8);
  return { habitIds, abilityCodes, evidenceIds };
}

async function executionTargets(
  db: Prisma.TransactionClient,
  request: DecisionRequest
): Promise<Pick<AssistantHandlerContext, "habitIds" | "abilityCodes" | "evidenceIds">> {
  const links = await linkedTargets(db, request.goalRevisions);
  const habitIds = [...new Set(request.candidates.flatMap((candidate) => {
    const capability = request.capabilities.find(({ ref }) => ref === candidate.capabilityRef);
    return capability?.subjectType === "habit" ? [candidate.targetRef] : [];
  }))].slice(0, 3);
  return {
    habitIds,
    abilityCodes: [...new Set(links
      .filter((link) => link.targetType === "ability" && isAbilityCode(link.targetId))
      .map(({ targetId }) => targetId))].slice(0, 4),
    evidenceIds: [...new Set(links
      .filter((link) => link.targetType === "work_evidence")
      .map(({ targetId }) => targetId))].slice(0, 8)
  };
}

export async function prepareAssistantDecision(
  db: Prisma.TransactionClient,
  input: {
    ownerId: string;
    message: string;
    habits: readonly OwnedHabit[];
    goals: readonly OwnedGoal[];
    selectedGoalId?: string | undefined;
  }
): Promise<DecisionRequest> {
  const startedAtMs = Date.now();
  const goalRevisions = input.goals
    .filter((goal) => (goal.status === "ACTIVE" || goal.status === "PENDING") &&
      (goal.id === input.selectedGoalId || titleGrounded(goal.title, input.message)))
    .slice(0, 3)
    .map((goal) => ({ id: goal.id, revision: goal.revision ?? 0 }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const catalog = await readAssistantResearchCatalog();
  const authorized = !declined.test(input.message) &&
    (!input.selectedGoalId || goalRevisions.some(({ id }) => id === input.selectedGoalId)) &&
    await isAssistantResearchAuthorized(db, input.ownerId, { authorizedAtMs: startedAtMs, goalRevisions });
  const capabilities = catalog
    .filter((row) => row.available && handlerFor(row.capability))
    .map((row) => row.capability);
  let candidates: DecisionCandidate[] = [];
  const reasons = new Map<string, "insufficient_evidence" | "calibration_unavailable">();
  if (authorized && capabilities.length > 0) {
    const targets = await preparationTargets(db, input, goalRevisions);
    const prepared = await prepareHandlerCandidates(capabilities, ASSISTANT_RESEARCH_HANDLERS, {
      db,
      ownerId: input.ownerId,
      asOfMs: startedAtMs,
      message: input.message,
      goalRevisions,
      ...targets
    });
    candidates = prepared.batches.flatMap((batch) => batch.candidates);
    for (const [ref, reason] of prepared.reasons) reasons.set(ref, reason);
  }
  const stillAuthorized = authorized && await isAssistantResearchAuthorized(db, input.ownerId, {
    authorizedAtMs: startedAtMs,
    goalRevisions
  });
  const disclosed = stillAuthorized ? candidates : [];
  return {
    ownerId: input.ownerId,
    decisionId: randomUUID(),
    startedAtMs,
    goalRevisions,
    capabilities,
    candidates: disclosed,
    unavailable: catalog.flatMap(({ available, capability }) =>
      disclosed.some((item) => item.capabilityRef === capability.ref) ? [] : [{
        capabilityRef: capability.ref,
        reason: available && handlerFor(capability)
          ? reasons.get(capability.ref) ?? "insufficient_evidence" as const
          : "native_unavailable" as const
      }]
    ),
    budget: { maxResearchActions: Math.min(DECISION_MAX_ACTIONS, disclosed.length), maxQuestions: 1 }
  };
}

/** Job IDs are projected only through owner, exact revision and typed domain summaries. */
export async function readAssistantDecisionReceipt(
  db: Prisma.TransactionClient,
  ownerId: string,
  requestId: string
) {
  const row = await db.assistantAction.findUnique({
    where: { userId_requestId: { userId: ownerId, requestId } },
    select: { result: true, createdAt: true }
  });
  const receipt = (row?.result as { decision?: DecisionReceipt } | null)?.decision;
  if (!row || receipt?.schemaVersion !== DECISION_SCHEMA_VERSION) return null;
  const receiptAuthorized = await isAssistantResearchAuthorized(db, ownerId, {
    authorizedAtMs: row.createdAt.getTime(),
    goalRevisions: []
  });
  const jobs = receipt.outcomes.flatMap((outcome) => outcome.status === "queued" ? [outcome.jobId] : []);
  const states = jobs.length === 0 ? [] : await db.modelFitJob.findMany({
    where: { userId: ownerId, id: { in: jobs } },
    select: {
      id: true,
      status: true,
      requestedRevision: true,
      lastError: true,
      jobType: true,
      subjectId: true
    }
  });
  const capabilities = assistantResearchCatalog(null).map(({ capability }) => capability);
  const outcomes = [];
  for (const outcome of receipt.outcomes) {
    if (outcome.status !== "queued") {
      outcomes.push(outcome);
      continue;
    }
    const capability = capabilities.find(({ ref }) => ref === outcome.capabilityRef);
    const handler = capability ? handlerFor(capability) : undefined;
    const state = states.find((item) => item.id === outcome.jobId &&
      item.requestedRevision === outcome.jobRevision &&
      item.jobType === capability?.jobType && item.subjectId === outcome.targetRef);
    const jobStatus = state?.status ?? "SUPERSEDED";
    const errorCode = state?.lastError;
    const safeError = errorCode &&
      /^(?:NATIVE_[A-Z_]+|RESEARCH_[A-Z_]+|ASSISTANT_RESEARCH_[A-Z_]+|cancelled_by_owner)$/u.test(errorCode)
      ? errorCode
      : undefined;
    const feedback = receiptAuthorized && state?.status === "DONE" && capability && handler
      ? await handler.projectFeedback({
          db,
          capability,
          ownerId,
          targetRef: outcome.targetRef,
          asOfMs: Date.now(),
          jobId: outcome.jobId
        })
      : null;
    outcomes.push({
      ...outcome,
      jobStatus,
      ...(safeError ? { errorCode: safeError } : {}),
      resultSummary: feedbackResultSummary({
        jobStatus,
        modelCode: capability?.modelCode ?? "unknown",
        modelVersion: capability?.modelVersion ?? "unknown",
        feedback,
        errorCode: safeError ?? (!receiptAuthorized ? "ASSISTANT_RESEARCH_REVOKED" : undefined),
        available: receiptAuthorized
      })
    });
  }
  return { ...receipt, outcomes };
}

async function claimResearchBudget(tx: Prisma.TransactionClient, ownerId: string): Promise<boolean> {
  try {
    await enforceRateLimit("assistant-research-owner", ownerId, MAX_OWNER_DAILY_RESEARCH, DAY_MS, tx);
    await enforceRateLimit("assistant-research-global", "all", MAX_GLOBAL_DAILY_RESEARCH, DAY_MS, tx);
    return true;
  } catch (error) {
    if (error instanceof ApiError && error.status === 429) return false;
    throw error;
  }
}

export async function executeAssistantDecision(
  tx: Prisma.TransactionClient,
  input: {
    ownerId: string;
    request: DecisionRequest;
    proposal: ProposedDecision;
    capabilities: readonly AssistantResearchCapability[];
    model: string | null;
    providerCall?: AiCompletionDiagnostics | undefined;
    errorCode?: string | undefined;
    reply: string;
    message: string;
    intent: string;
    wrote: boolean;
    followUp: string | null;
  }
): Promise<{ decision: DecisionReceipt; followUp: string | null }> {
  const { request, proposal, ownerId, capabilities } = input;
  const nowMs = Date.now();
  const authorized = ownerId === request.ownerId && !declined.test(input.message) &&
    await isAssistantResearchAuthorized(tx, ownerId, {
      authorizedAtMs: request.startedAtMs,
      goalRevisions: request.goalRevisions
    });
  const requested = new Set(proposal.actions.flatMap((action) =>
    action.kind === "request_research" ? [`${action.capabilityRef}:${action.targetRef}`] : []
  ));
  const targets = await executionTargets(tx, request);
  const refreshed: DecisionCandidate[] = [];
  if (authorized && requested.size > 0) {
    for (const candidate of request.candidates) {
      if (!requested.has(`${candidate.capabilityRef}:${candidate.targetRef}`)) continue;
      const capability = capabilities.find(({ ref }) => ref === candidate.capabilityRef);
      const handler = capability ? handlerFor(capability) : undefined;
      if (!capability || !handler) continue;
      const latest = await handler.revalidate({
        db: tx,
        capability,
        ownerId,
        asOfMs: nowMs,
        message: input.message,
        goalRevisions: request.goalRevisions,
        ...targets,
        targetRef: candidate.targetRef
      });
      if (latest) refreshed.push(latest);
    }
  }
  if (requested.size > 0) await lockModelFitQueue(tx);
  const budget = requested.size
    ? Math.max(0, readWorkerConfig().maxQueueDepth - await tx.modelFitJob.count({ where: { status: { in: [...activeJob] } } }))
    : 0;
  const outcomes: DecisionOutcome[] = [];
  for (const evaluated of assessResearchActions(request, proposal, {
    ownerId,
    nowMs,
    authorized,
    candidates: refreshed,
    capabilities,
    budget
  })) {
    const { action } = evaluated;
    if (evaluated.rejection !== null) {
      outcomes.push(rejectResearchAction(action, evaluated.rejection));
      continue;
    }
    const handler = handlerFor(evaluated.capability);
    if (!handler) {
      outcomes.push(rejectResearchAction(action, "capability_unavailable"));
      continue;
    }
    if (!await claimResearchBudget(tx, ownerId)) {
      outcomes.push(rejectResearchAction(action, "budget_exceeded"));
      continue;
    }
    const grant: AssistantResearchGrant = {
      decisionId: request.decisionId,
      authorizedAtMs: request.startedAtMs,
      triggerRevision: evaluated.candidate.revision,
      evidenceRevision: evaluated.candidate.evidenceRevision,
      goalRevisions: [...request.goalRevisions]
    };
    try {
      const job = await handler.enqueue({
        db: tx,
        capability: evaluated.capability,
        ownerId,
        asOfMs: nowMs,
        message: input.message,
        goalRevisions: request.goalRevisions,
        ...targets,
        candidate: evaluated.candidate,
        grant
      });
      if (!job || job.deduplicated) {
        outcomes.push(rejectResearchAction(action, job ? "duplicate" : "target_unavailable"));
        continue;
      }
      outcomes.push({
        kind: action.kind,
        status: "queued",
        capabilityRef: action.capabilityRef,
        targetRef: action.targetRef,
        reason: action.reason,
        jobId: job.jobId,
        jobRevision: job.jobRevision
      });
    } catch (error) {
      if (error instanceof ModelFitQueueFullError) {
        outcomes.push(rejectResearchAction(action, "budget_exceeded"));
        continue;
      }
      throw error;
    }
  }
  const question = proposal.actions.some((action) => action.kind === "ask_clarification");
  const durable = hasDurableAssistantReceipt(input);
  const gate = authorized && durable && (question || proposal.status === "legacy") && input.followUp
    ? evaluateFollowUp({
        ...input,
        durable,
        recentFollowUpCount: await tx.assistantAction.count({
          where: { userId: ownerId, followUpAsked: true, createdAt: { gte: new Date(nowMs - DAY_MS) } }
        })
      })
    : null;
  if (question) outcomes.push({
    kind: "ask_clarification",
    status: gate?.allowed ? "executed" : "rejected",
    reason: "follow_up_gate"
  });
  if (outcomes.length === 0) {
    const noAction = proposal.actions.find((action) => action.kind === "no_action");
    outcomes.push({
      kind: "no_action",
      status: "no_action",
      reason: input.errorCode ? "provider_unavailable"
        : proposal.status === "invalid" ? "invalid_proposal"
        : proposal.status === "legacy" ? "legacy_proposal"
        : noAction?.reason ?? "no_relevant_work"
    });
  }
  return {
    decision: {
      decisionId: request.decisionId,
      source: proposal.status === "valid" ? "api_llm" : "deterministic",
      model: input.model,
      schemaVersion: DECISION_SCHEMA_VERSION,
      promptVersion: DECISION_PROMPT_VERSION,
      ...(input.providerCall ? { providerCall: input.providerCall } : {}),
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      outcomes
    },
    followUp: gate?.followUp ?? null
  };
}

/** Reserve one paid attempt per opted-in request across Web processes, outside the write transaction. */
export async function claimAssistantDecisionRequest(
  db: Pick<Prisma.TransactionClient, "rateLimitBucket">,
  ownerId: string,
  requestId: string
) {
  const key = createHash("sha256").update(`assistant-decision-request:${ownerId}:${requestId}`).digest("hex");
  const inserted = await db.rateLimitBucket.createMany({
    data: { key, hits: 1, expiresAt: new Date(Date.now() + DECISION_REQUEST_RETENTION_MS) },
    skipDuplicates: true
  });
  return inserted.count === 1;
}
