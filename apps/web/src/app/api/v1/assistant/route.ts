import { getDb } from "@/server/db";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { assistantHistorySchema } from "@stepmark/contracts";
import { listOwnHabits } from "@/server/habit-service";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
import { assistantProviderConfig, proposeAssistantCommand } from "@/server/assistant-provider";
import {
  authorizeAssistantCommand,
  validateClientLocalDate,
  assistantMessageDigest
} from "@/server/assistant-command";
import { authorizeConversationalGoalAction } from "@/server/assistant-goal-command";
import { executeAssistantCommand } from "@/server/assistant-execute";
import { evaluateFollowUp, hasDurableAssistantReceipt } from "@/server/assistant-follow-up-gate";
import { groundedWorkEvidence } from "@/server/work-evidence";
import { groundedComBHypotheses } from "@/server/com-b-grounding";
import { listAssistantGoals } from "@/server/goal-service";
import { safeAiErrorCode } from "@/server/ai-network";
export const runtime = "nodejs";
const requestSchema = z
  .object({
    message: z.string().trim().min(2).max(600),
    requestId: z.uuid(),
    localDate: z.iso.date(),
    consentToAI: z.literal(true),
    includeGoalContext: z.boolean().optional(),
    selectedGoalId: z.uuid().optional(),
    consentUserId: z.uuid().optional(),
    recordGrowthEvidence: z.boolean().optional(),
    history: assistantHistorySchema.optional()
  })
  .strict();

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
    return NextResponse.json(
      { configured, userId },
      {
        headers: { "Cache-Control": "private, no-store" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const body = await boundedJson(request, requestSchema, 16 * 1024);
    if (body.consentUserId !== undefined && body.consentUserId !== principal.userId) {
      throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    }
    try {
      validateClientLocalDate(body.localDate);
    } catch {
      throw new ApiError(400, "INVALID_LOCAL_DATE");
    }
    // Return an identical completed request without paying for a second model call.
    const digest = assistantMessageDigest(body.message);
    const earlier = await getDb().assistantAction.findUnique({
      where: { userId_requestId: { userId: principal.userId, requestId: body.requestId } },
      select: { messageDigest: true, result: true }
    });
    if (earlier) {
      if (earlier.messageDigest !== digest) throw new ApiError(409, "ASSISTANT_REQUEST_ID_REUSED");
      return NextResponse.json(earlier.result, {
        headers: { "Cache-Control": "private, no-store" }
      });
    }
    // Fail safely BEFORE using any external provider when consent or server
    // configuration is missing. No raw user text is logged.
    try {
      assistantProviderConfig();
    } catch {
      throw new ApiError(503, "ASSISTANT_NOT_CONFIGURED");
    }
    await enforceRateLimit("assistant-chat", principal.userId, 30, 60 * 60 * 1000);
    const db = getDb();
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
      const proposal = await proposeAssistantCommand(
        body.message,
        habits,
        body.recordGrowthEvidence,
        history,
        goals
      );
      const allowed = authorizeAssistantCommand(proposal.plan, body.message, habits, history);
      const allowedGoal = authorizeConversationalGoalAction(
        proposal.goalAction,
        body.message,
        goals,
        history,
        body.localDate
      );
      const executed = await executeAssistantCommand({
        userId: principal.userId,
        requestId: body.requestId,
        localDate: body.localDate,
        message: body.message,
        command: allowed,
        model: proposal.model,
        workEvidence: body.recordGrowthEvidence
          ? groundedWorkEvidence(proposal.growthEvidence, body.message, principal.userId)
          : [],
        comB: body.recordGrowthEvidence ? groundedComBHypotheses(proposal.comB, body.message) : [],
        goalAction: allowedGoal
      });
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
      const gate = evaluateFollowUp({
        followUp: allowedGoal?.followUp ?? proposal.followUp ?? null,
        reply: executed.reply,
        message: body.message,
        intent: allowed.intent,
        recentFollowUpCount,
        durable
      });
      if (gate.allowed && gate.followUp) {
        await db.assistantAction.updateMany({
          where: { userId: principal.userId, requestId: body.requestId },
          data: { followUpAsked: true }
        });
      }
      result = { ...executed, followUp: gate.allowed ? gate.followUp : null };
    } catch (error) {
      if (error instanceof ApiError) throw error;
      const code = safeAiErrorCode(error);
      throw new ApiError(code === "AI_TIMEOUT" ? 504 : 502, code ?? "ASSISTANT_UNAVAILABLE");
    }
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
