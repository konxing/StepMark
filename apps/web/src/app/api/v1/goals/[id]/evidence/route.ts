import { NextRequest, NextResponse } from "next/server";
import { goalEvidenceCreateSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { recordGoalProgress } from "@/server/goal-service";
import { assistantMessageDigest } from "@/server/assistant-command";
import {
  enforceRateLimit,
  ApiError,
  errorResponse,
  principalFromRequest,
  requireSameOrigin,
  boundedJson
} from "@/server/security";
import { randomUUID } from "node:crypto";
import { z } from "zod";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string }> };

/** Manual progress notes go through the same evidence+recalculation path as AI. */
export async function POST(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    const input = await boundedJson(request, goalEvidenceCreateSchema);
    await enforceRateLimit("goal-evidence", principal.userId, 60, 60 * 60 * 1000);
    const rawRequestId = request.headers.get("x-request-id");
    const requestId = rawRequestId ?? randomUUID();
    if (!z.uuid().safeParse(requestId).success) throw new ApiError(400, "INVALID_REQUEST_ID");
    const result = await getDb().$transaction((tx) =>
      recordGoalProgress(tx, principal.userId, {
        goalId: id,
        stageId: input.stageId ?? null,
        requestId,
        messageDigest: assistantMessageDigest(JSON.stringify(input)),
        kind: input.kind,
        quote: input.quote,
        content: input.content ?? null,
        progressValue: input.progressValue ?? null,
        progressKind: input.progressKind ?? null,
        understandingLevel: input.understandingLevel ?? null,
        issueText: input.issueText ?? null,
        occurredAt: input.occurredAt ? new Date(input.occurredAt) : null,
        timePrecision: input.timePrecision ?? "unknown",
        source: "user"
      })
    );
    return NextResponse.json(
      { evidence: result },
      { status: result.replayed ? 200 : 201, headers: { "Cache-Control": "no-store" } }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
