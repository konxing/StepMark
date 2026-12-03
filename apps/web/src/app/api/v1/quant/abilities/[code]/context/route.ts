import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import { ModelFitQueueFullError } from "@/server/model-fit-queue-budget";
import { requestAbilityContextStudy } from "@/server/research/ability-context-application";
import { abilityContextRequest } from "@/server/research/ability-context-input";
import { AbilityContextUnavailable } from "@/server/research/ability-context-repository";
import { readAbilityContextProjection } from "@/server/research/ability-context-result";
import { isAbilityCode } from "@/server/research/research-capabilities";
import { ABILITY_CONTEXT_MODEL as MODEL } from "@/server/research/research-job-definitions";
import {
  ApiError, boundedJson, enforceRateLimit, errorResponse, principalFromRequest, requireSameOrigin
} from "@/server/security";

export const runtime = "nodejs";
type Context = { params: Promise<{ code: string }> };
const headers = { "Cache-Control": "private, no-store" };

async function ability(request: NextRequest, context: Context) {
  const principal = await principalFromRequest(request);
  if (principal.kind === "WEB") requireSameOrigin(request);
  const { code } = await context.params;
  if (!isAbilityCode(code)) throw new ApiError(404, "NOT_FOUND");
  return { principal, abilityCode: code };
}

export async function POST(request: NextRequest, context: Context) {
  try {
    const { principal, abilityCode } = await ability(request, context);
    await enforceRateLimit("ability-context-research", principal.userId, 6, 60 * 60 * 1000);
    const input = await boundedJson(request, abilityContextRequest, 16 * 1024);
    const receipt = await requestAbilityContextStudy(getDb(), principal.userId, abilityCode, input);
    return NextResponse.json({
      accepted: true,
      queued: !receipt.deduplicated,
      jobId: receipt.jobId,
      status: receipt.status,
      jobRevision: receipt.jobRevision,
      jobType: MODEL.jobType,
      subjectType: "ability",
      subjectId: abilityCode,
      ...(input.stage === "forecast" ? { targetRef: `${input.taskId}@${input.taskVersion}` } : {}),
      adoptionAllowed: false
    }, { status: 202, headers });
  } catch (error) {
    if (error instanceof ModelFitQueueFullError) {
      return errorResponse(new ApiError(429, "MODEL_FIT_QUEUE_FULL", 30));
    }
    if (error instanceof AbilityContextUnavailable) {
      const hidden = error.code.endsWith("_NOT_FOUND") || error.code === "ABILITY_CONTEXT_TASK_VERSION_MISMATCH";
      return errorResponse(new ApiError(hidden ? 404 : 409, hidden ? "NOT_FOUND" : error.code));
    }
    return errorResponse(error);
  }
}

export async function GET(request: NextRequest, context: Context) {
  try {
    const { principal, abilityCode } = await ability(request, context);
    await enforceRateLimit("ability-context-research-status", principal.userId, 120, 60 * 60 * 1000);
    const research = await readAbilityContextProjection(getDb(), principal.userId, abilityCode);
    return NextResponse.json({ research }, { headers });
  } catch (error) {
    return errorResponse(error);
  }
}
