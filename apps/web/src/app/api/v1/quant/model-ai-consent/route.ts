import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { cancelResearchConsentJobs } from "@/server/research/research-consent-jobs";
import {
  readPersonalModelAiConsent,
  writePersonalModelAiConsent
} from "@/server/personal-model-ai-consent";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
const input = z.strictObject({ granted: z.boolean(), consentUserId: z.uuid().optional() });
const headers = { "Cache-Control": "private, no-store" };

/** Owner-scoped continuous AI grant for background model adaptation. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    // Browsers omit Origin on same-origin reads. Fetch Metadata supplies that
    // proof without weakening the Origin requirement on PUT or foreign reads.
    if (principal.kind === "WEB" &&
      (request.headers.has("origin") || request.headers.get("sec-fetch-site") !== "same-origin")) {
      requireSameOrigin(request);
    }
    const consent = await readPersonalModelAiConsent(getDb(), principal.userId);
    return NextResponse.json(consent, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    await enforceRateLimit("model-ai-consent", principal.userId, 20, 60 * 60 * 1000);
    const { granted, consentUserId } = await boundedJson(request, input, 256);
    if ((consentUserId !== undefined || principal.kind === "DESKTOP") &&
        consentUserId?.toLowerCase() !== principal.userId) {
      throw new ApiError(409, "ASSISTANT_CONSENT_ACCOUNT_CHANGED");
    }
    const db = getDb();
    const consent = await db.$transaction(async (tx) => {
      const saved = await writePersonalModelAiConsent(tx, principal.userId, granted);
      if (!granted) await cancelResearchConsentJobs(tx, principal.userId);
      return saved;
    });
    return NextResponse.json(consent, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
