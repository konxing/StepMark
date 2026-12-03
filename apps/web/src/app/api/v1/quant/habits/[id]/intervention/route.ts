import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { ModelFitQueueFullError } from "@/server/model-fit-queue-budget";
import {
  recordInterventionRuleFeedback,
  requestInterventionRuleStudy,
  writeInterventionRuleControl
} from "@/server/research/intervention-rule-application";
import {
  INTERVENTION_RULE_MODEL as MODEL,
  interventionRuleRequest,
  interventionRuleWrite
} from "@/server/research/intervention-rule-input";
import { InterventionRuleUnavailable } from "@/server/research/intervention-rule-repository";
import { readInterventionRuleProjection } from "@/server/research/intervention-rule-result";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const headers = { "Cache-Control": "private, no-store" };

async function principal(request: NextRequest, context: Context) {
  const identity = await principalFromRequest(request);
  if (identity.kind === "WEB") requireSameOrigin(request);
  const { id } = await context.params;
  if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
  return { identity, habitId: id };
}

function failure(error: unknown) {
  if (error instanceof ModelFitQueueFullError) {
    return errorResponse(new ApiError(429, "MODEL_FIT_QUEUE_FULL", 30));
  }
  if (error instanceof InterventionRuleUnavailable) {
    const hidden =
      error.code.endsWith("_NOT_FOUND") || error.code === "INTERVENTION_CONTROL_MISMATCH";
    return errorResponse(new ApiError(hidden ? 404 : 409, hidden ? "NOT_FOUND" : error.code));
  }
  return errorResponse(error);
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const { identity, habitId } = await principal(request, context);
    await enforceRateLimit("intervention-rule-research", identity.userId, 12, 60 * 60 * 1000);
    const input = await boundedJson(request, interventionRuleRequest, 16 * 1024);
    const receipt = await requestInterventionRuleStudy(getDb(), identity.userId, habitId, input);
    return NextResponse.json(
      {
        accepted: true,
        queued: receipt.deduplicated !== true,
        deduplicated: receipt.deduplicated === true,
        jobId: receipt.jobId,
        status: receipt.status,
        jobRevision: receipt.jobRevision,
        jobType: MODEL.jobType,
        subjectType: MODEL.subjectType,
        subjectId: habitId,
        stage: input.stage,
        targetRef:
          input.stage === "decide" && input.goalId !== null
            ? `${input.goalId}@revision-${input.expectedGoalRevision}`
            : null,
        adoptionAllowed: false,
        causalClaim: false,
        externalActionsExecuted: false
      },
      { status: 202, headers }
    );
  } catch (error) {
    return failure(error);
  }
}

export async function PUT(request: NextRequest, context: Context) {
  try {
    const { identity, habitId } = await principal(request, context);
    await enforceRateLimit("intervention-rule-write", identity.userId, 60, 60 * 60 * 1000);
    const input = await boundedJson(request, interventionRuleWrite, 16 * 1024);
    const db = getDb();
    const result =
      input.operation === "control"
        ? await writeInterventionRuleControl(db, identity.userId, habitId, input)
        : await recordInterventionRuleFeedback(db, identity.userId, habitId, input);
    return NextResponse.json(result, { headers });
  } catch (error) {
    return failure(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const { identity, habitId } = await principal(request, context);
    await enforceRateLimit("intervention-rule-read", identity.userId, 120, 60 * 60 * 1000);
    const research = await readInterventionRuleProjection(getDb(), identity.userId, habitId);
    return NextResponse.json({ research }, { headers });
  } catch (error) {
    return failure(error);
  }
}
