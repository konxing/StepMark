import { goalPlanPutSchema, type AssistantGoalPlanProposal } from "@stepmark/contracts";
import { listOwnHabits } from "@/server/habit-service";
import { ApiError } from "@/server/security";
import { assistantProviderConfig, parseAssistantProposalPayload, proposeAssistantCommand } from "@/server/assistant-provider";
import {
  executeAssistantDecision, prepareAssistantDecision,
  readAssistantResearchCatalog
} from "@/server/assistant-decision-application";
import { hasAssistantRequestAttempt } from "@/server/assistant-request-claim";
import { projectAssistantResult } from "@/server/assistant-receipt";
import { authorizeAssistantCommand } from "@/server/assistant-command";
import { authorizeConversationalGoalAction } from "@/server/assistant-goal-command";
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
import { listAssistantGoals } from "@/server/goal-service";
import { safeAiErrorCode } from "@/server/ai-network";
import type { AiCompletionDiagnostics } from "@/server/ai-completion-contract";
import { acquireAiAdmission, AiCapacityError } from "@/server/ai-admission";
import { groundAssistantPractice, issuePracticeProof, prepareAssistantPractice } from "@/server/assistant-practice";
import { findPracticeFeedbackEvidence } from "@/server/assistant-practice-actions";
import { readAssistantPersonalContext } from "@/server/assistant-personal-context";

import type { AssistantRequest } from "./assistant-request";
import type { PrismaClient } from "@/generated/prisma/client";
export async function analyzeAssistantRequest(db: PrismaClient, ownerId: string, body: AssistantRequest, digest: string, sessionBinding: string, signal: AbortSignal, permit?: Awaited<ReturnType<typeof acquireAiAdmission>>, currentGrant?: Awaited<ReturnType<typeof readPersonalModelAiConsent>>) {
    // A queued request may run after the persistent grant was revoked or renewed.
    // Recheck at execution, before preparing any research context or provider call.
    if (body.researchGrantAt) {
      currentGrant = await readPersonalModelAiConsent(db, ownerId);
      if (!currentGrant.granted || currentGrant.grantedAt?.toISOString() !== body.researchGrantAt) {
        throw new ApiError(409, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
      }
    }
    const habits = await listOwnHabits(ownerId);
    const history = body.history ?? [];
    const goals = body.includeGoalContext
      ? await listAssistantGoals(db, ownerId, {
          message: body.message,
          previousTurn: history.at(-1)?.text,
          goalId: body.selectedGoalId
        })
      : [];
    let result;
    try {
      const decision = body.consentToResearch ? await prepareAssistantDecision(db, {
        ownerId: ownerId, message: body.message, habits, goals,
        selectedGoalId: body.includeGoalContext ? body.selectedGoalId : undefined,
        ...(currentGrant?.grantedAt ? { persistentGrantAtMs: currentGrant.grantedAt.getTime() } : {})
      }) : undefined;
      const researchAuthorization = decision ? {
        authorizedAtMs: decision.startedAtMs,
        goalRevisions: decision.goalRevisions,
        ...(decision.persistentGrantAtMs !== undefined ? { persistentGrantAtMs: decision.persistentGrantAtMs } : {})
      } : undefined;
      const [growth, practice] = await Promise.all([
        prepareAssistantGrowth(db, ownerId, body, currentGrant, { habits, goals }),
        prepareAssistantPractice(db, ownerId, body)
      ]);
      const personalGrowth = await readAssistantPersonalContext(db, ownerId, body, goals, habits,
        practice ? Buffer.byteLength(JSON.stringify(practice), "utf8") : 0, history.at(-1)?.text);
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
          ...(practice ? { practice } : {}), ...(personalGrowth ? { personalGrowth } : {}), ...(decision ? {
          onCompletion: (diagnostics) => { providerCall = diagnostics; }
        } : {}) }
      ).finally(() => permit?.release()).catch((error: unknown) => {
        if (error instanceof AiCapacityError) throw error;
        if (!decision || signal.aborted) throw error;
        decisionError = safeAiErrorCode(error) ?? "ASSISTANT_PROPOSAL_UNAVAILABLE";
        return parseAssistantProposalPayload({
          intent: "chat", habitId: null, title: null, action: null, cue: null, status: null,
          when: null, initiationLevel: null, confidence: 0, quote: null, reply: "本次分析暂不可用。"
        }, assistantProviderConfig().model);
      });
      const allowed = authorizeAssistantCommand(proposal.plan, body.message, habits, history);
      const groundedPractice = groundAssistantPractice(proposal.practice, body.message, practice, body);
      if (allowed.intent === "clarify" && (groundedPractice || (body.includeGoalContext && proposal.goalAction))) {
        allowed.intent = "chat";
        allowed.reply = proposal.plan.reply;
      }
      allowed.reply = respectReplyQuestionPreference(allowed.reply, body.message);
      const allowedGoal = authorizeConversationalGoalAction(
        proposal.goalAction,
        body.message,
        goals,
        history,
        body.localDate
      );
      let goalPlanProposal: AssistantGoalPlanProposal | undefined;
      if (allowedGoal?.op === "update_plan") {
        const goal = goals.find(({ id }) => id === allowedGoal.goalId);
        const draft = goalPlanPutSchema.safeParse({
          expectedRevision: allowedGoal.expectedRevision, reason: allowedGoal.planReason, stages: allowedGoal.stages
        });
        if (goal && draft.success && goal.stages?.every((stage) => stage.status !== "COMPLETED" ||
          draft.data.stages.some(({ stageKey }) => stage.stageKey === stageKey)) !== false) {
          goalPlanProposal = { goalId: goal.id, title: goal.title, ...draft.data };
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
        message: body.message,
        command: allowed,
        model: proposal.model,
        analysisIntent: allowed.intent,
        signal: signal,
        requestFingerprint: digest,
        ...(researchAuthorization ? { researchAuthorization } : {}),
        ...groundedGrowth,
        goalAction: allowedGoal?.op === "update_plan" ? null : allowedGoal,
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
      if (error instanceof ApiError || error instanceof AiCapacityError) throw error;
      const code = safeAiErrorCode(error);
      throw new ApiError(code === "AI_TIMEOUT" ? 504 : 502, code ?? "ASSISTANT_UNAVAILABLE");
    }
    return result;
}
