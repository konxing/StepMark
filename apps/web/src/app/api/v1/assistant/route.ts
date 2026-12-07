import { getDb } from "@/server/db";
import { NextRequest, NextResponse } from "next/server";
import { goalPlanPutSchema, type AssistantGoalPlanProposal } from "@stepmark/contracts";
import { z } from "zod";
import { listOwnHabits } from "@/server/habit-service";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
import { assistantProviderConfig, parseAssistantProposalPayload, proposeAssistantCommand } from "@/server/assistant-provider";
import {
  executeAssistantDecision, prepareAssistantDecision,
  readAssistantResearchCatalog
} from "@/server/assistant-decision-application";
import { claimAssistantRequest, hasAssistantRequestAttempt } from "@/server/assistant-request-claim";
import { assistantRequestFingerprint, assistantRequestSchema } from "@/server/assistant-request";
import {
  findAssistantReceipt, projectAssistantReceipt, projectAssistantResult, requireMatchingAssistantRequest
} from "@/server/assistant-receipt";
import {
  authorizeAssistantCommand,
  validateClientLocalDate
} from "@/server/assistant-command";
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
import { confirmPracticeRequest, groundAssistantPractice, issuePracticeProof, prepareAssistantPractice } from "@/server/assistant-practice";
import { confirmAssistantPractice, findPracticeFeedbackEvidence, practiceSessionBinding } from "@/server/assistant-practice-actions";
import { readAssistantPersonalContext } from "@/server/assistant-personal-context";
import { evaluateAssistantGrowth } from "@/server/ability-assessment";
export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest) {
  try {
    const { userId } = await principalFromRequest(request);
    let configured = false;
    try {
      assistantProviderConfig();
      configured = true;
    } catch {
      // Manual recording remains available when the server has no AI provider.
    }
    const requestId = request.nextUrl.searchParams.get("requestId") ?? undefined;
    if (requestId !== undefined && !z.uuid().safeParse(requestId).success) {
      throw new ApiError(400, "INVALID_REQUEST_ID");
    }
    if (!requestId) return NextResponse.json({ configured, userId }, { headers });
    const db = getDb();
    const row = await findAssistantReceipt(db, userId, requestId);
    if (!row) {
      const attempted = await hasAssistantRequestAttempt(db, userId, requestId);
      return NextResponse.json({
        configured, userId, evidenceUtility: null,
        receiptState: attempted ? "attempted_without_receipt" : "not_found"
      }, { headers });
    }
    const { receipt, decision, authorized } = await projectAssistantReceipt(db, userId, row);
    const evidenceUtility = authorized
      ? await readEvidenceUtilityFollowUpDecision(db, { userId, requestId })
      : null;
    return NextResponse.json({
      configured, userId, evidenceUtility, receiptState: "committed", receipt,
      ...(decision ? { decision } : {})
    }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  const startedAt = performance.now();
  let permit: Awaited<ReturnType<typeof acquireAiAdmission>> | undefined;
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const body = await boundedJson(request, z.union([assistantRequestSchema, confirmPracticeRequest]), 16 * 1024);
    if ("confirmPractice" in body) {
      await enforceRateLimit("assistant-practice-confirm", principal.userId, 35, 60 * 60 * 1000);
      const result = await confirmAssistantPractice(getDb(), principal, practiceSessionBinding(request), body, request.signal);
      return NextResponse.json(result, { headers });
    }
    if ((body.consentUserId !== undefined || principal.kind === "DESKTOP") &&
        body.consentUserId?.toLowerCase() !== principal.userId) {
      throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    }
    const digest = assistantRequestFingerprint(principal.userId, body);
    const db = getDb();
    const findReceipt = () => findAssistantReceipt(db, principal.userId, body.requestId);
    const replay = async (row: NonNullable<Awaited<ReturnType<typeof findReceipt>>>) => {
      requireMatchingAssistantRequest(row, digest);
      const { receipt } = await projectAssistantReceipt(db, principal.userId, row);
      return NextResponse.json(receipt, { headers });
    };
    const earlier = await findReceipt();
    if (earlier) return await replay(earlier);
    const currentGrant = body.researchGrantAt || (body.consentToResearch && principal.kind === "DESKTOP")
      ? await readPersonalModelAiConsent(db, principal.userId) : undefined;
    if (currentGrant && (!currentGrant.granted || currentGrant.grantedAt?.toISOString() !== body.researchGrantAt)) {
      throw new ApiError(409, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
    }
    try {
      validateClientLocalDate(body.localDate);
    } catch {
      throw new ApiError(400, "INVALID_LOCAL_DATE");
    }
    // Fail safely BEFORE using any external provider when consent or server
    // configuration is missing. No raw user text is logged.
    try {
      assistantProviderConfig();
    } catch {
      throw new ApiError(503, "ASSISTANT_NOT_CONFIGURED");
    }
    await enforceRateLimit("assistant-chat", principal.userId, 30, 60 * 60 * 1000);
    try {
      permit = await acquireAiAdmission(db, "foreground", request.signal);
    } catch (error) {
      if (!(error instanceof AiCapacityError)) throw error;
      const receipt = await findReceipt();
      if (receipt) return await replay(receipt);
      if (await hasAssistantRequestAttempt(db, principal.userId, body.requestId)) {
        throw new ApiError(409, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
      }
      throw error;
    }
    if (!await claimAssistantRequest(db, principal.userId, body.requestId)) {
      const receipt = await findReceipt();
      if (receipt) return await replay(receipt);
      throw new ApiError(409, "ASSISTANT_REQUEST_ALREADY_ATTEMPTED");
    }
    const habits = await listOwnHabits(principal.userId);
    const history = body.history ?? [];
    const goals = body.includeGoalContext
      ? await listAssistantGoals(db, principal.userId, {
          message: body.message,
          previousTurn: history.at(-1)?.text,
          goalId: body.selectedGoalId
        })
      : [];
    let result;
    try {
      const decision = body.consentToResearch ? await prepareAssistantDecision(db, {
        ownerId: principal.userId, message: body.message, habits, goals,
        selectedGoalId: body.includeGoalContext ? body.selectedGoalId : undefined,
        ...(currentGrant?.grantedAt ? { persistentGrantAtMs: currentGrant.grantedAt.getTime() } : {})
      }) : undefined;
      const researchAuthorization = decision ? {
        authorizedAtMs: decision.startedAtMs,
        goalRevisions: decision.goalRevisions,
        ...(decision.persistentGrantAtMs !== undefined ? { persistentGrantAtMs: decision.persistentGrantAtMs } : {})
      } : undefined;
      const [growth, practice] = await Promise.all([
        prepareAssistantGrowth(db, principal.userId, body, currentGrant, { habits, goals }),
        prepareAssistantPractice(db, principal.userId, body)
      ]);
      const personalGrowth = await readAssistantPersonalContext(db, principal.userId, body, goals, habits,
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
        { signal: request.signal, admission: permit.admission, clock: {
          localDate: body.localDate, timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes
        }, ...(growth.prompt ? { growth: growth.prompt } : {}),
          ...(practice ? { practice } : {}), ...(personalGrowth ? { personalGrowth } : {}), ...(decision ? {
          onCompletion: (diagnostics) => { providerCall = diagnostics; }
        } : {}) }
      ).finally(() => permit?.release()).catch((error: unknown) => {
        if (error instanceof AiCapacityError) throw error;
        if (!decision || request.signal.aborted) throw error;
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
          draft.data.stages.some(({ stageKey }) => stage.stageKey === stage.stageKey)) !== false) {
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
        const assessmentBudgetMs = Math.min(5_000, Math.floor(startedAt + 14_000 - performance.now()));
        const review = await evaluateAssistantGrowth(db, principal.userId, body.localDate, body.message,
          allowed, groundedGrowth.growthEvidence, growth.candidates, request.signal, assessmentBudgetMs);
        if (review === "unavailable") Object.assign(groundedGrowth.growthEvidence, { reviewUnavailable: true });
        else if (review) Object.assign(groundedGrowth.growthEvidence, {
          review, clock: { timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes }
        });
      }
      if (request.signal.aborted) throw new ApiError(408, "ASSISTANT_REQUEST_CANCELLED");
      const executed = await executeAssistantCommand({
        userId: principal.userId,
        requestId: body.requestId,
        localDate: body.localDate,
        message: body.message,
        command: allowed,
        model: proposal.model,
        signal: request.signal,
        requestFingerprint: digest,
        ...(researchAuthorization ? { researchAuthorization } : {}),
        ...groundedGrowth,
        goalAction: allowedGoal?.op === "update_plan" ? null : allowedGoal,
        ...(decision ? {
          decide: (tx, executed) => executeAssistantDecision(tx, {
            ownerId: principal.userId, request: decision, proposal: proposal.decision,
            capabilities: currentCapabilities, model: decisionError ? null : proposal.model,
            errorCode: decisionError, providerCall, reply: executed.reply, message: body.message, intent: allowed.intent,
            wrote: Boolean(executed.change || executed.progress || executed.goal || executed.workEvidenceAdded),
            followUp: allowedGoal?.followUp ?? proposal.followUp ?? null
          })
        } : {})
      });
      const entries = executed.growthEvidence?.entries ?? [];
      const linkedEvidence = body.recordGrowthEvidence && groundedPractice?.action.op === "feedback"
        ? await findPracticeFeedbackEvidence(db, principal.userId, groundedPractice.action.quote,
            entries.map(({ id, revision }) => ({ id, revision }))) : undefined;
      const practiceDraft = groundedPractice && !request.signal.aborted
        ? issuePracticeProof(groundedPractice, principal.userId, practiceSessionBinding(request), linkedEvidence, researchAuthorization) : null;
      if (researchAuthorization) {
        const { receipt, authorized } = await projectAssistantResult(db, principal.userId, executed, researchAuthorization);
        return NextResponse.json({ ...receipt,
          ...(authorized && practiceDraft ? { practiceProposal: practiceDraft } : {}),
          ...(authorized && goalPlanProposal ? { goalPlanProposal } : {})
        }, { headers });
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
            where: { userId: principal.userId, followUpAsked: true, createdAt: { gte: since } }
          })
        : 0;
      const fallbackFollowUp = allowedGoal?.followUp ?? proposal.followUp ?? null;
      const utilityDedupeKey = `research:${principal.userId}:evidence_utility:${body.requestId}`;
      const existingUtilityJob = await db.modelFitJob.findFirst({
        where: { userId: principal.userId, dedupeKey: utilityDedupeKey },
        select: { id: true }
      });
      if (!existingUtilityJob && durable && fallbackFollowUp && recentFollowUpCount === 0) {
        await enqueueEvidenceUtilityResearch(db, {
          userId: principal.userId,
          requestId: body.requestId,
          input: buildAssistantEvidenceUtilityInput({
            followUp: fallbackFollowUp,
            cooldownActive: recentFollowUpCount >= 1
          })
        });
      }
      const utilityDecision = await readEvidenceUtilityFollowUpDecision(db, {
        userId: principal.userId,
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
      result = { ...executed, followUp: gate.allowed ? gate.followUp : null };
      if (durable) {
        result = await persistAssistantFollowUpResult(db, {
          userId: principal.userId,
          requestId: body.requestId,
          messageDigest: digest,
          intent: allowed.intent,
          followUpAsked: gate.allowed && Boolean(gate.followUp),
          result
        });
      }
      if (practiceDraft || goalPlanProposal) return NextResponse.json({ ...result,
        ...(practiceDraft ? { practiceProposal: practiceDraft } : {}), ...(goalPlanProposal ? { goalPlanProposal } : {})
      }, { headers });
    } catch (error) {
      if (error instanceof ApiError || error instanceof AiCapacityError) throw error;
      const code = safeAiErrorCode(error);
      throw new ApiError(code === "AI_TIMEOUT" ? 504 : 502, code ?? "ASSISTANT_UNAVAILABLE");
    }
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof AiCapacityError) return errorResponse(new ApiError(429, error.code, error.retryAfter));
    return errorResponse(error);
  } finally {
    await permit?.release();
  }
}
