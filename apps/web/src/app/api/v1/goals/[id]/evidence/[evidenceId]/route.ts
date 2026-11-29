import { NextRequest, NextResponse } from "next/server";
import { goalEvidencePatchSchema } from "@stepmark/contracts";
import { getDb } from "@/server/db";
import { correctGoalEvidence } from "@/server/goal-service";
import {
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";
export const runtime = "nodejs";

type Context = { params: Promise<{ id: string; evidenceId: string }> };

export async function PATCH(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id, evidenceId } = await context.params;
    const input = await boundedJson(request, goalEvidencePatchSchema);
    await enforceRateLimit("goal-evidence-patch", principal.userId, 30, 60 * 60 * 1000);
    const result = await getDb().$transaction((tx) =>
      correctGoalEvidence(tx, principal.userId, id, evidenceId, input)
    );
    return NextResponse.json({ evidence: result }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
