import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import {
  assessResearchActions, DECISION_MAX_ACTIONS, DECISION_PROMPT_VERSION, DECISION_SCHEMA_VERSION,
  rejectResearchAction, type DecisionCandidate, type DecisionOutcome, type DecisionReceipt,
  type DecisionRequest, type ProposedDecision
} from "./assistant-decision";
import type { OwnedHabit } from "./assistant-command";
import { titleGrounded, type OwnedGoal } from "./assistant-goal-command";
import { evaluateFollowUp, hasDurableAssistantReceipt } from "./assistant-follow-up-gate";
import { canonicalJsonText, sha256Text } from "./evidence-trace";
import { readHabitPredictionDiagnostics } from "./habit-prediction-diagnostics";
import { enqueueAbilityResearchJob, enqueueDualHabitResearch } from "./model-fit-queue";
import { readWorkerConfig } from "./model-fit-worker-config";
import { readTrustedResearchDescribe } from "./native/research-runtime";
import { MEASUREMENT_MIN_INDEPENDENT_TASKS, readAbilityEvidenceSnapshot } from "./research/ability-research-repository";
import { isAssistantResearchAuthorized } from "./research/assistant-research-authorization";
import { dualHabitEvidenceRevision, readDualHabitEvidenceSnapshot } from "./research/dual-habit-research-repository";
import { assistantResearchCatalog, type AssistantResearchCapability } from "./research/research-capabilities";
import type { AssistantResearchGrant } from "./research/research-job-input";
import { ApiError, enforceRateLimit } from "./security";

const DAY_MS = 86_400_000;
const MAX_OWNER_DAILY_RESEARCH = 3;
const MAX_GLOBAL_DAILY_RESEARCH = 60;
const MIN_DUAL_SELF_REPORT_DAYS = 16;
const declined = /(?:不(?:要|必|用|想)?|别|停止)(?:再)?(?:研究|分析|安排后台)|只(?:想)?聊天/u;
const activeJob = ["PENDING", "CLAIMED"] as const;

export async function readAssistantResearchCatalog() {
  try {
    return assistantResearchCatalog(readWorkerConfig().enabled ? await readTrustedResearchDescribe() : null);
  } catch {
    return assistantResearchCatalog(null);
  }
}

async function readCandidate(
  db: Prisma.TransactionClient,
  input: {
    capability: AssistantResearchCapability; targetRef: string; ownerId: string; asOfMs: number;
    goalRevisions: DecisionRequest["goalRevisions"];
  }
): Promise<DecisionCandidate | null> {
  const { capability, targetRef, ownerId, asOfMs, goalRevisions } = input;
  let evidenceRevision: string;
  let evidenceCount: number;
  let feedback: DecisionCandidate["feedback"] = null;
  if (capability.jobType === "dual_habit_research") {
    const snapshot = await readDualHabitEvidenceSnapshot(db, {
      userId: ownerId, habitId: targetRef, asOfMs
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === "RESEARCH_HABIT_NOT_FOUND") return null;
      throw error;
    });
    if (!snapshot) return null;
    const days = ["initiation", "execution"].map((dimension) =>
      new Set(snapshot.ratings
        .filter((row) => row.target === dimension && row.source === "self_report" && row.value !== null)
        .map((row) => row.localDate)).size
    );
    evidenceCount = Math.max(...days);
    if (evidenceCount < MIN_DUAL_SELF_REPORT_DAYS) return null;
    evidenceRevision = dualHabitEvidenceRevision(snapshot);
    const closed = await readHabitPredictionDiagnostics(db, {
      userId: ownerId, habitId: targetRef, limit: 20, closedAsOf: new Date(asOfMs)
    });
    if (closed.scoredCount > 0) {
      feedback = {
        scoredDays: closed.scoredCount,
        meanLogLoss: closed.meanLogLoss,
        lastScoredThrough: closed.lastScoredThrough
      };
    }
  } else if (capability.jobType === "ability_measurement" && targetRef === "all") {
    const snapshot = await readAbilityEvidenceSnapshot(db, { userId: ownerId, asOfMs });
    const groups = new Map<string, Set<string>>();
    for (const { abilityCode, evidence } of snapshot.abilities) {
      for (const row of evidence) {
        if (!row.taskId || row.value === null || !row.independentContribution ||
            !row.subdimension || row.subdimension === "unclassified" ||
            !row.difficulty || row.difficulty === "unknown" ||
            (row.assistance !== "independent" && row.assistance !== "tool_assisted") ||
            (row.reviewStatus !== "system_verified" && row.reviewStatus !== "user_confirmed")) continue;
        const key = JSON.stringify([abilityCode, row.rubricVersion, row.subdimension, row.difficulty, row.assistance]);
        const tasks = groups.get(key) ?? new Set<string>();
        tasks.add(row.taskId);
        groups.set(key, tasks);
      }
    }
    evidenceCount = Math.max(0, ...Array.from(groups.values(), (tasks) => tasks.size));
    if (evidenceCount < MEASUREMENT_MIN_INDEPENDENT_TASKS) return null;
    evidenceRevision = snapshot.evidenceRevisionHash;
  } else {
    return null;
  }
  return {
    capabilityRef: capability.ref,
    targetRef,
    evidenceRevision,
    evidenceCount,
    feedback,
    revision: sha256Text(canonicalJsonText({
      capabilityRef: capability.ref, modelVersion: capability.modelVersion, targetRef,
      evidenceRevision, goalRevisions, feedback
    }))
  };
}

export async function prepareAssistantDecision(
  db: Prisma.TransactionClient,
  input: {
    ownerId: string; message: string; habits: readonly OwnedHabit[]; goals: readonly OwnedGoal[];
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
  const capabilities = catalog.filter((row) => row.available).map((row) => row.capability);
  const candidates = authorized ? (await Promise.all(capabilities.flatMap((capability) => {
    const targets = capability.subjectType === "habit"
      ? input.habits.filter((habit) => titleGrounded(habit.title, input.message)).slice(0, 3).map((habit) => habit.id)
      : ["all"];
    return targets.map((targetRef) => readCandidate(db, {
      capability, targetRef, ownerId: input.ownerId, goalRevisions, asOfMs: Date.now()
    }));
  }))).filter((candidate): candidate is DecisionCandidate => candidate !== null) : [];
  const stillAuthorized = authorized && await isAssistantResearchAuthorized(db, input.ownerId, {
    authorizedAtMs: startedAtMs, goalRevisions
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
        reason: available ? "insufficient_evidence" as const : "native_unavailable" as const
      }]
    ),
    budget: { maxResearchActions: Math.min(DECISION_MAX_ACTIONS, disclosed.length), maxQuestions: 1 }
  };
}

/** Job IDs are only projected through the owner's receipt and exact queued revision. */
export async function readAssistantDecisionReceipt(
  db: Pick<Prisma.TransactionClient, "assistantAction" | "modelFitJob">,
  ownerId: string,
  requestId: string
) {
  const row = await db.assistantAction.findUnique({
    where: { userId_requestId: { userId: ownerId, requestId } }, select: { result: true }
  });
  const receipt = (row?.result as { decision?: DecisionReceipt } | null)?.decision;
  if (receipt?.schemaVersion !== DECISION_SCHEMA_VERSION) return null;
  const jobs = receipt.outcomes.flatMap((outcome) =>
    outcome.status === "queued" ? [outcome.jobId] : []
  );
  const states = jobs.length === 0 ? [] : await db.modelFitJob.findMany({
    where: { userId: ownerId, id: { in: jobs }, requestSource: "assistant_decision" },
    select: { id: true, status: true, requestedRevision: true, lastError: true }
  });
  return {
    ...receipt,
    outcomes: receipt.outcomes.map((outcome) => {
      if (outcome.status !== "queued") return outcome;
      const state = states.find((item) => item.id === outcome.jobId && item.requestedRevision === outcome.jobRevision);
      const errorCode = state?.lastError;
      return {
        ...outcome, jobStatus: state?.status ?? "SUPERSEDED",
        ...(errorCode && /^(?:NATIVE_[A-Z_]+|RESEARCH_[A-Z_]+|ASSISTANT_RESEARCH_[A-Z_]+|cancelled_by_owner)$/u.test(errorCode)
          ? { errorCode } : {})
      };
    })
  };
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
    ownerId: string; request: DecisionRequest; proposal: ProposedDecision;
    capabilities: readonly AssistantResearchCapability[]; model: string | null; errorCode?: string | undefined;
    reply: string; message: string; intent: string; wrote: boolean; followUp: string | null;
  }
): Promise<{ decision: DecisionReceipt; followUp: string | null }> {
  const { request, proposal, ownerId, capabilities } = input;
  const authorized = ownerId === request.ownerId && !declined.test(input.message) &&
    await isAssistantResearchAuthorized(tx, ownerId, {
      authorizedAtMs: request.startedAtMs, goalRevisions: request.goalRevisions
    });
  const requested = new Set(proposal.actions.flatMap((action) =>
    action.kind === "request_research" ? [`${action.capabilityRef}:${action.targetRef}`] : []
  ));
  const refreshed: DecisionCandidate[] = [];
  if (authorized && requested.size > 0) {
    for (const candidate of request.candidates) {
      if (!requested.has(`${candidate.capabilityRef}:${candidate.targetRef}`)) continue;
      const capability = capabilities.find(({ ref }) => ref === candidate.capabilityRef);
      if (!capability) continue;
      const latest = await readCandidate(tx, {
        capability, targetRef: candidate.targetRef, ownerId, asOfMs: Date.now(),
        goalRevisions: request.goalRevisions
      });
      if (latest) refreshed.push(latest);
    }
  }
  const budget = requested.size
    ? Math.max(0, readWorkerConfig().maxQueueDepth - await tx.modelFitJob.count({ where: { status: { in: [...activeJob] } } }))
    : 0;
  const outcomes: DecisionOutcome[] = [];
  for (const evaluated of assessResearchActions(request, proposal, {
    ownerId, nowMs: Date.now(), authorized, candidates: refreshed, capabilities, budget
  })) {
    const { action } = evaluated;
    if (evaluated.rejection !== null) {
      outcomes.push(rejectResearchAction(action, evaluated.rejection));
      continue;
    }
    if (!await claimResearchBudget(tx, ownerId)) {
      outcomes.push(rejectResearchAction(action, "budget_exceeded"));
      continue;
    }
    const grant: AssistantResearchGrant = {
      decisionId: request.decisionId, authorizedAtMs: request.startedAtMs,
      triggerRevision: evaluated.candidate.revision,
      evidenceRevision: evaluated.candidate.evidenceRevision, goalRevisions: [...request.goalRevisions]
    };
    const job = evaluated.capability.jobType === "dual_habit_research"
      ? await enqueueDualHabitResearch(tx, { userId: ownerId, habitId: action.targetRef, assistantDecision: grant })
      : await enqueueAbilityResearchJob(tx, { userId: ownerId, abilityCode: action.targetRef, assistantDecision: grant });
    if (!job || job.deduplicated) {
      outcomes.push(rejectResearchAction(action, job ? "duplicate" : "target_unavailable"));
      continue;
    }
    outcomes.push({
      kind: action.kind, status: "queued", capabilityRef: action.capabilityRef,
      targetRef: action.targetRef, reason: action.reason, jobId: job.jobId, jobRevision: job.jobRevision
    });
  }
  const question = proposal.actions.some((action) => action.kind === "ask_clarification");
  const durable = hasDurableAssistantReceipt(input);
  const gate = authorized && durable && (question || proposal.status === "legacy") && input.followUp
    ? evaluateFollowUp({
        ...input, durable,
        recentFollowUpCount: await tx.assistantAction.count({
          where: { userId: ownerId, followUpAsked: true, createdAt: { gte: new Date(Date.now() - DAY_MS) } }
        })
      })
    : null;
  if (question) outcomes.push({
    kind: "ask_clarification", status: gate?.allowed ? "executed" : "rejected", reason: "follow_up_gate"
  });
  if (outcomes.length === 0) {
    const noAction = proposal.actions.find((action) => action.kind === "no_action");
    outcomes.push({
      kind: "no_action", status: "no_action",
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
      model: input.model, schemaVersion: DECISION_SCHEMA_VERSION, promptVersion: DECISION_PROMPT_VERSION,
      ...(input.errorCode ? { errorCode: input.errorCode } : {}),
      outcomes
    },
    followUp: gate?.followUp ?? null
  };
}
