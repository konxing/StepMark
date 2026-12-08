import { analyzeAssistantRequest } from "@/server/assistant-analysis";
import { conversationResponse, readConversationHistoryPage, readConversationAnalysisState, readPendingConversationAnalyses } from "@/server/assistant-conversation";
import { getDb } from "@/server/db";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
import { assistantProviderConfig } from "@/server/assistant-provider";
import { claimAssistantRequest, hasAssistantRequestAttempt } from "@/server/assistant-request-claim";
import { assistantRequestFingerprint, assistantRequestSchema } from "@/server/assistant-request";
import {
  findAssistantReceipt, projectAssistantReceipt, requireMatchingAssistantRequest
} from "@/server/assistant-receipt";
import { validateClientLocalDate } from "@/server/assistant-command";
import { readEvidenceUtilityFollowUpDecision } from "@/server/research/evidence-utility-read";
import { readPersonalModelAiConsent } from "@/server/personal-model-ai-consent";
import { acquireAiAdmission, AiCapacityError } from "@/server/ai-admission";
import { confirmPracticeRequest } from "@/server/assistant-practice";
import { confirmAssistantPractice, practiceSessionBinding } from "@/server/assistant-practice-actions";
export const runtime = "nodejs";
const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: NextRequest) {
  try {
    const { userId } = await principalFromRequest(request);
    if (request.nextUrl.searchParams.get("view") === "history") {
      const [history, pendingAnalysisIds] = await Promise.all([
        readConversationHistoryPage(getDb(), userId, request.nextUrl.searchParams.get("before") ?? undefined),
        readPendingConversationAnalyses(getDb(), userId)
      ]);
      return NextResponse.json({ userId, ...history, pendingAnalysisIds }, { headers });
    }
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
      const analysis = await readConversationAnalysisState(db, userId, requestId);
      if (analysis) return NextResponse.json({ configured, userId, evidenceUtility: null, ...analysis }, { headers });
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
  let permit: Awaited<ReturnType<typeof acquireAiAdmission>> | undefined;
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const body = await boundedJson(request, z.union([assistantRequestSchema, confirmPracticeRequest]), 384 * 1024);
    if ("confirmPractice" in body) {
      await enforceRateLimit("assistant-practice-confirm", principal.userId, 35, 60 * 60 * 1000);
      const result = await confirmAssistantPractice(getDb(), principal, practiceSessionBinding(request), body, request.signal);
      return NextResponse.json(result, { headers });
    }
    if ((body.consentUserId !== undefined || principal.kind === "DESKTOP") &&
        body.consentUserId?.toLowerCase() !== principal.userId) {
      throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    }
    if (body.responseMode === "conversation") {
      const grant = body.researchGrantAt || (body.consentToResearch && principal.kind === "DESKTOP")
        ? await readPersonalModelAiConsent(getDb(), principal.userId) : undefined;
      if (grant && (!grant.granted || grant.grantedAt?.toISOString() !== body.researchGrantAt)) {
        throw new ApiError(409, "ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED");
      }
      validateClientLocalDate(body.localDate);
      try { assistantProviderConfig(); } catch { throw new ApiError(503, "ASSISTANT_NOT_CONFIGURED"); }
      await enforceRateLimit("assistant-chat", principal.userId, 60, 60 * 60 * 1000);
      return await conversationResponse(getDb(), principal.userId, body, request.signal, practiceSessionBinding(request));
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
    const result = await analyzeAssistantRequest(db, principal.userId, body, digest, practiceSessionBinding(request), request.signal, permit, currentGrant);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof AiCapacityError) return errorResponse(new ApiError(429, error.code, error.retryAfter));
    return errorResponse(error);
  } finally {
    await permit?.release();
  }
}
