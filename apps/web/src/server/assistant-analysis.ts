import { goalPlanPutSchema, type AssistantGoalPlanProposal } from "@stepmark/contracts";
import { listOwnHabits } from "@/server/habit-service";
import { ApiError } from "@/server/security";
import { AssistantHabitPlanCatalogError, assistantProviderConfig, parseAssistantProposalPayload, proposeAssistantCommand,
  type AssistantHabitPlanCatalogFeedback } from "@/server/assistant-provider";
import {
  executeAssistantDecision, prepareAssistantDecision,
  readAssistantResearchCatalog
} from "@/server/assistant-decision-application";
import { hasAssistantRequestAttempt } from "@/server/assistant-request-claim";
import { projectAssistantResult } from "@/server/assistant-receipt";
import { authorizeAssistantCommand, recentHabitContext, requestsHabitCreation } from "@/server/assistant-command";
import { clarifyGoalAction } from "@/server/assistant-goal-command";
import { executeAssistantCommand } from "@/server/assistant-execute";
import {
  buildAssistantEvidenceUtilityInput,
  persistAssistantFollowUpResult
} from "@/server/assistant-evidence-utility";
import { enqueueEvidenceUtilityResearch } from "@/server/model-fit/enqueue";
import {
  evaluateEvidenceUtilityFollowUp,
  evaluateFollowUp,
  hasDurableAssistantReceipt,
  respectReplyQuestionPreference
} from "@/server/assistant-follow-up-gate";
import { readEvidenceUtilityFollowUpDecision } from "@/server/research/evidence-utility-read";
import { prepareAssistantGrowth } from "@/server/assistant-growth-application";
import { readPersonalModelAiConsent } from "@/server/personal-model-ai-consent";
import { allowLinkedGoal, authorizeAccountGoal, optionalPersonalContext, readAccountGoals } from "./assistant-account-context";
import { safeAiErrorCode } from "@/server/ai-network";
import type { AiCompletionDiagnostics } from "@/server/ai-completion-contract";
import { acquireAiAdmission, AiCapacityError } from "@/server/ai-admission";
import { groundAssistantPractice, issuePracticeProof, prepareAssistantPractice } from "@/server/assistant-practice";
import { findPracticeFeedbackEvidence } from "@/server/assistant-practice-actions";
import { readConversationContext } from "./assistant-conversation-history";
import { completedConversationHabit, groundConversationDateCorrection, groundConversationReflectionEvent,
  readAssistantHabitEventContext, readPreviousConversationHabit, requireHabitRecordingConsent,
  validatedConversationRetelling } from "./assistant-habit-event-context";
import { PendingConversationDependency, readPendingHabitCreationContext, recoverHabitCreationHistory,
  waitForPendingHabitCreation, waitForPreviousGoal, waitForPreviousHabitFeedback } from "./assistant-conversation-dependency";

import { requireAssistantAccount, type AssistantRequest } from "./assistant-request";
import type { PrismaClient } from "@/generated/prisma/client";
export async function analyzeAssistantRequest(db: PrismaClient, ownerId: string, body: AssistantRequest, digest: string, sessionBinding: string, signal: AbortSignal, permit?: Awaited<ReturnType<typeof acquireAiAdmission>>, currentGrant?: Awaited<ReturnType<typeof readPersonalModelAiConsent>>, catalogFeedback?: AssistantHabitPlanCatalogFeedback, previousConversationRequestId?: string) {
    requireAssistantAccount(ownerId, body);
    const contextAt = new Date();
    // A queued request may run after the persistent grant was revoked or renewed.
    // Recheck at execution, before preparing any research context or provider call.
    if (body.researchGrantAt) {
      currentGrant = await readPersonalModelAiConsent(db, ownerId);
      if (!currentGrant.granted || currentGrant.grantedAt?.toISOString() !== body.researchGrantAt) {
        throw new ApiError(409, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
      }
    }
    const habits = await listOwnHabits(ownerId, db);
    // Queued conversations already carry their foreground-time snapshot. Legacy
    // requests can resolve complete originals without reading future turns.
    const savedHistory = body.responseMode === "conversation" ? await recoverHabitCreationHistory(db, ownerId, body, habits)
      : body.history?.length || body.historyRefs?.length
        ? await readConversationContext(db, ownerId, body.history, body.historyRefs,
            { asOf: contextAt, excludeRequestId: body.requestId }) : [];
    await waitForPreviousHabitFeedback(db, ownerId, { ...body, history: savedHistory }, habits,
      previousConversationRequestId, contextAt);
    const previousHabit = await readPreviousConversationHabit(db, ownerId, body, habits, previousConversationRequestId);
    const createdContext = body.responseMode === "conversation" && savedHistory.length > (body.history?.length ?? 0)
      ? recentHabitContext(savedHistory, habits) : [];
    const conversationHabit = previousHabit ?? (createdContext.length === 1 ? createdContext[0] : undefined);
    const history = previousHabit ? [...savedHistory, { role: "assistant" as const,
      text: `上一轮已核对的习惯记录：「${previousHabit.title}」。` }] : savedHistory;
    let selection = await readAccountGoals(db, ownerId, body, savedHistory, previousConversationRequestId);
    if (selection.pendingAnalysisId && previousConversationRequestId) {
      await waitForPreviousGoal(db, ownerId, previousConversationRequestId, selection.pendingAnalysisId);
      // The job may have committed since the first read.
      selection = await readAccountGoals(db, ownerId, body, savedHistory, previousConversationRequestId);
      if (selection.scope === "pending") selection = { scope: "unavailable", goals: [], truncated: false };
    }
    const { goals } = selection;
    const selectedGoalId = selection.scope === "selected" ? goals[0]?.id : undefined;
    const contextualBody = { ...body, history, selectedGoalId };
    let result;
    try {
      const decision = body.consentToResearch ? await prepareAssistantDecision(db, {
        ownerId: ownerId, message: body.message, habits, goals,
        selectedGoalId,
        ...(currentGrant?.grantedAt ? { persistentGrantAtMs: currentGrant.grantedAt.getTime() } : {})
      }) : undefined;
      const researchAuthorization = decision ? {
        authorizedAtMs: decision.startedAtMs,
        goalRevisions: decision.goalRevisions,
        ...(decision.persistentGrantAtMs !== undefined ? { persistentGrantAtMs: decision.persistentGrantAtMs } : {})
      } : undefined;
      const [growth, practice, habitEvents, pendingHabitPlans] = await Promise.all([
        prepareAssistantGrowth(db, ownerId, contextualBody, currentGrant, { habits, goals }),
        prepareAssistantPractice(db, ownerId, contextualBody),
        body.recordGrowthEvidence
          ? readAssistantHabitEventContext(db, ownerId, body.localDate, body.message, habits, history, previousHabit?.eventId)
          : [],
        readPendingHabitCreationContext(db, ownerId, contextualBody, habits)
      ]);
      const { personalGrowth, growthUnavailable } = await optionalPersonalContext(db, ownerId, contextualBody, goals, habits,
        practice ? Buffer.byteLength(JSON.stringify(practice), "utf8") : 0, history.at(-1)?.text);
      if (pendingHabitPlans.length) await waitForPendingHabitCreation(db, ownerId, contextualBody, null, habits);
      let decisionError: string | undefined;
      let providerCall: AiCompletionDiagnostics | undefined;
      const proposal = await proposeAssistantCommand(
        body.message,
        habits,
        growth.groundable,
        history,
        goals,
        decision,
        { signal: signal, ...(permit ? { admission: permit.admission } : {}), clock: {
          localDate: body.localDate, timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes
        }, ...(growth.prompt ? { growth: growth.prompt } : {}),
          goalContext: { scope: selection.scope, truncated: selection.truncated, selectedGoalId,
            readOnly: selection.readOnly, correctionEvidenceId: selection.correctionEvidenceId },
          growthUnavailable,
          ...(practice ? { practice } : {}), ...(habitEvents.length ? { habitEvents } : {}),
          ...(pendingHabitPlans.length ? { pendingHabitPlans } : {}),
          ...(conversationHabit ? { conversationHabit } : {}),
          ...(body.responseMode === "conversation" ? { backgroundConversation: true } : {}),
          ...(catalogFeedback ? { catalogFeedback } : {}),
          ...(personalGrowth ? { personalGrowth } : {}), ...(decision ? {
          onCompletion: (diagnostics) => { providerCall = diagnostics; }
        } : {}) }
      ).finally(() => permit?.release()).catch((error: unknown) => {
        if (error instanceof AiCapacityError || error instanceof AssistantHabitPlanCatalogError) throw error;
        if (!decision || signal.aborted) throw error;
        decisionError = safeAiErrorCode(error) ?? "ASSISTANT_PROPOSAL_UNAVAILABLE";
        return parseAssistantProposalPayload({
          intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
          when: null, initiationLevel: null, confidence: 0, quote: null, reply: "本次分析暂不可用。"
        }, assistantProviderConfig().model);
      });
      const retelling = validatedConversationRetelling(body.message, previousHabit, habitEvents);
      await waitForPendingHabitCreation(db, ownerId, contextualBody, proposal.plan, habits);
      // "进度呢" after a verified goal receipt has already been answered
      // from that goal. The provider's habit lookup would add a second,
      // unrelated answer (often for the only habit on this account).
      const plan = body.responseMode === "conversation" && selection.readOnly && selectedGoalId
        ? { ...proposal.plan, intent: "chat" as const, habitId: null, requestRefit: false }
        : proposal.plan;
      const grounded = groundConversationReflectionEvent(authorizeAssistantCommand(plan, body.message, habits, history,
        completedConversationHabit(habitEvents)), habitEvents);
      const allowed = requireHabitRecordingConsent(groundConversationDateCorrection(
        grounded, proposal.plan, body.message, previousHabit, habitEvents), body.recordGrowthEvidence === true, body.message);
      const retainRetelling = retelling &&
        ["chat", "clarify", "record_opportunity", "record_reflection"].includes(proposal.plan.intent) &&
        (!proposal.plan.habitId || proposal.plan.habitId === previousHabit?.id) &&
        (!proposal.plan.eventId || proposal.plan.eventId === previousHabit?.eventId) &&
        (!allowed.target || allowed.target.id === previousHabit?.id);
      if (retainRetelling) {
        // Only this already-verified habit occurrence is read-only. Independent
        // evidence, decisions, goals and practice still follow their own gates.
        Object.assign(allowed, {
          intent: "chat", reply: retelling.reply, target: null, requestRefit: false,
          habitId: null, eventId: null, reflectionEvent: undefined, opportunityRelation: null,
          when: null, occurredOn: null, status: null, initiationLevel: null, quote: null
        });
      }
      if (body.responseMode === "conversation" && proposal.plan.intent === "create_habit" &&
          allowed.intent === "clarify" && !requestsHabitCreation(body.message, proposal.plan, history)) {
        // The foreground already delivered the advice. A rejected attempt to
        // create during a proposal-only discussion must not add a second form.
        allowed.intent = "chat";
        allowed.reply = proposal.plan.reply;
      }
      const groundedPractice = groundAssistantPractice(proposal.practice, body.message, practice, body);
      if (allowed.intent === "clarify" && ["chat", "clarify"].includes(proposal.plan.intent) &&
          (groundedPractice || (body.includeGoalContext && proposal.goalAction && proposal.goalAction.op !== "none"))) {
        allowed.intent = "chat";
        allowed.reply = proposal.plan.reply;
      }
      allowed.reply = respectReplyQuestionPreference(allowed.reply, body.message);
      allowed.allowLinkedGoal = allowLinkedGoal(selection, body.message, savedHistory, allowed);
      const allowedGoal = authorizeAccountGoal(selection, body, savedHistory, proposal.goalAction);
      let goalAction = allowedGoal;
      let goalPlanProposal: AssistantGoalPlanProposal | undefined;
      if (allowedGoal?.op === "update_plan") {
        const goal = goals.find(({ id }) => id === allowedGoal.goalId);
        const draft = goalPlanPutSchema.safeParse({
          expectedRevision: allowedGoal.expectedRevision, reason: allowedGoal.planReason, stages: allowedGoal.stages
        });
        if (goal && draft.success && goal.stages?.every((stage) => stage.status !== "COMPLETED" ||
          draft.data.stages.some(({ stageKey }) => stage.stageKey === stageKey)) !== false) {
          goalPlanProposal = { goalId: goal.id, title: goal.title, ...draft.data };
          goalAction = null;
        } else {
          goalAction = clarifyGoalAction("调整方案需要包含有效阶段，并保留已完成的阶段。");
        }
      }
      const currentCapabilities = decision && proposal.decision.actions.some((action) => action.kind === "request_research")
        ? (await readAssistantResearchCatalog()).filter((row) => row.available).map((row) => row.capability)
        : [];
      if (decision && /(?:已(?:经)?(?:排队|入队|提交研究|安排后台)|(?:研究|分析)已完成)/u.test(allowed.reply)) {
        allowed.reply = "研究请求状态见本次回执。";
      }
      const groundedGrowth = growth.ground(proposal);
      if (groundedGrowth.growthEvidence?.changes.length) {
        Object.assign(groundedGrowth.growthEvidence, {
          clock: { timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes }
        });
      }
      if (signal.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
      const executed = await executeAssistantCommand({
        userId: ownerId,
        requestId: body.requestId,
        localDate: body.localDate,
        clock: { timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes },
        message: body.message,
        command: allowed,
        model: proposal.model,
        analysisIntent: allowed.intent,
        signal: signal,
        ...(retainRetelling ? { validatedRetellingContext: retelling.habitContext } : {}),
        requestFingerprint: digest,
        ...(researchAuthorization ? { researchAuthorization } : {}),
        ...groundedGrowth,
        goalAction,
        ...(decision ? {
          decide: (tx, executed) => executeAssistantDecision(tx, {
            ownerId: ownerId, request: decision, proposal: proposal.decision,
            capabilities: currentCapabilities, model: decisionError ? null : proposal.model,
            errorCode: decisionError, providerCall, reply: executed.reply, message: body.message, intent: allowed.intent,
            wrote: Boolean(executed.change || executed.progress || executed.goal || executed.workEvidenceAdded),
            followUp: allowedGoal?.followUp ?? proposal.followUp ?? null
          })
        } : {})
      });
      if (retainRetelling && !executed.change && !executed.progress) {
        Object.assign(executed, {
          conversationHabitContextSource: retelling.conversationHabitContextSource,
          habitContext: retelling.habitContext,
          ...(!executed.goal && !executed.workEvidenceAdded ? { analysisNotice: retelling.analysisNotice } : {})
        });
      }
      const entries = executed.growthEvidence?.entries ?? [];
      const linkedEvidence = body.recordGrowthEvidence && groundedPractice?.action.op === "feedback"
        ? await findPracticeFeedbackEvidence(db, ownerId, groundedPractice.action.quote,
            entries.map(({ id, revision }) => ({ id, revision }))) : undefined;
      const practiceDraft = groundedPractice && !signal.aborted
        ? issuePracticeProof(groundedPractice, ownerId, sessionBinding, linkedEvidence, researchAuthorization) : null;
      if (researchAuthorization) {
        const { receipt, authorized } = await projectAssistantResult(db, ownerId, executed, researchAuthorization);
        return { ...receipt, analysisIntent: allowed.intent,
          ...(authorized && practiceDraft ? { practiceProposal: practiceDraft } : {}),
          ...(authorized && goalPlanProposal ? { goalPlanProposal } : {})
        };
      }
      // At most one optional clarifying question per day, only when the write
      // produced a durable receipt that can carry the frequency flag.
      const wrote = Boolean(
        executed.change || executed.progress || executed.goal || executed.workEvidenceAdded
      );
      const durable = hasDurableAssistantReceipt({ intent: allowed.intent, wrote });
      const since = new Date(Date.now() - 86_400_000);
      const recentFollowUpCount = durable
        ? await db.assistantAction.count({
            where: { userId: ownerId, followUpAsked: true, createdAt: { gte: since } }
          })
        : 0;
      const fallbackFollowUp = allowedGoal?.followUp ?? proposal.followUp ?? null;
      const utilityDedupeKey = `research:${ownerId}:evidence_utility:${body.requestId}`;
      const existingUtilityJob = await db.modelFitJob.findFirst({
        where: { userId: ownerId, dedupeKey: utilityDedupeKey },
        select: { id: true }
      });
      if (!existingUtilityJob && durable && fallbackFollowUp && recentFollowUpCount === 0) {
        await enqueueEvidenceUtilityResearch(db, {
          userId: ownerId,
          requestId: body.requestId,
          input: buildAssistantEvidenceUtilityInput({
            followUp: fallbackFollowUp,
            cooldownActive: recentFollowUpCount >= 1
          })
        });
      }
      const utilityDecision = await readEvidenceUtilityFollowUpDecision(db, {
        userId: ownerId,
        requestId: body.requestId
      });
      const gateInput = {
        reply: executed.reply,
        message: body.message,
        intent: allowed.intent,
        recentFollowUpCount,
        durable
      };
      const gate = utilityDecision
        ? evaluateEvidenceUtilityFollowUp({
            ...gateInput,
            proposal: utilityDecision.decision === "ask" ? utilityDecision.proposal : null
          })
        : evaluateFollowUp({
            ...gateInput,
            followUp: fallbackFollowUp
          });
      result = { ...executed, analysisIntent: allowed.intent, followUp: gate.allowed ? gate.followUp : null };
      if (durable) {
        result = await persistAssistantFollowUpResult(db, {
          userId: ownerId,
          requestId: body.requestId,
          messageDigest: digest,
          intent: allowed.intent,
          followUpAsked: gate.allowed && Boolean(gate.followUp),
          result
        });
      }
      if (practiceDraft || goalPlanProposal) return { ...result,
        ...(practiceDraft ? { practiceProposal: practiceDraft } : {}), ...(goalPlanProposal ? { goalPlanProposal } : {})
      };
    } catch (error) {
      if (error instanceof ApiError || error instanceof AiCapacityError || error instanceof PendingConversationDependency) throw error;
      const code = safeAiErrorCode(error);
      throw new ApiError(code === "AI_TIMEOUT" ? 504 : 502, code ?? "ASSISTANT_UNAVAILABLE");
    }
    return result;
}
