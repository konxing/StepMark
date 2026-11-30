import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { cancelModelFitJobs } from "@/server/model-fit-queue";
import {
  readPersonalModelAiConsent,
  writePersonalModelAiConsent
} from "@/server/personal-model-ai-consent";
import {
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
const input = z.object({ granted: z.boolean() }).strict();
const headers = { "Cache-Control": "private, no-store" };

/** Owner-scoped continuous AI grant for background model adaptation. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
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
    const { granted } = await boundedJson(request, input, 256);
    const db = getDb();
    const consent = await writePersonalModelAiConsent(db, principal.userId, granted);
    if (!granted) {
      // Revocation stops pending AI work; running commits re-check the lease and
      // the cancellation flag before any parameter write.
      await cancelModelFitJobs(db, { userId: principal.userId });
    }
    return NextResponse.json(consent, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
