import { NextRequest, NextResponse } from "next/server";
import { abilityGrowthModelCode } from "@stepmark/core";
import { z } from "zod";
import { getDb } from "@/server/db";
import {
  ApiError,
  boundedJson,
  enforceRateLimit,
  errorResponse,
  principalFromRequest,
  requireSameOrigin,
  verifyPassword
} from "@/server/security";
import { invalidateSubjectSnapshots } from "@/server/quant-snapshots";
import { enqueueAbilityGrowthUpdates } from "@/server/ability-growth-enqueue";

export const runtime = "nodejs";
type Context = { params: Promise<{ id: string }> };
const input = z
  .object({
    password: z.string().min(1).max(128),
    confirmation: z.literal("ROLLBACK"),
    subjectType: z.enum(["habit", "ability"]),
    subjectId: z.string().trim().min(1).max(80)
  })
  .strict();

export async function POST(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind !== "WEB") throw new ApiError(403, "WEB_REAUTH_REQUIRED");
    requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    const body = await boundedJson(request, input, 2048);
    await enforceRateLimit("quant-model-rollback", principal.userId, 5, 60 * 60 * 1000);
    const db = getDb();
    const credential = await db.credential.findUnique({
      where: { userId: principal.userId },
      select: { passwordHash: true }
    });
    if (!credential || !(await verifyPassword(body.password, credential.passwordHash))) {
      throw new ApiError(403, "REAUTH_FAILED");
    }
    const candidate = await db.modelVersion.findUnique({
      where: { id },
      select: { id: true, kind: true, code: true, version: true }
    });
    if (!candidate) throw new ApiError(404, "NOT_FOUND");
    const baselineCode =
      candidate.kind === "habit" ? "habit-evidence-baseline-v1" : "ability-behavior-evidence-v1";
    const growth = candidate.code === abilityGrowthModelCode && body.subjectType === "ability";
    const baseline = growth ? candidate : await db.modelVersion.findFirst({
      where: { code: baselineCode, status: "ACTIVE" },
      orderBy: { createdAt: "desc" },
      select: { id: true }
    });
    if (!baseline) throw new ApiError(409, "BASELINE_MODEL_UNAVAILABLE");

    const rolledBack = await db.$transaction(async (tx) => {
      const result = await tx.personalModelParameter.updateMany({
        where: {
          userId: principal.userId,
          modelVersionId: candidate.id,
          scopeType: body.subjectType,
          scopeId: body.subjectId,
          status: "ACTIVE"
        },
        data: { status: "SUPERSEDED", reason: "manual_rollback_to_baseline" }
      });
      if (result.count === 0) throw new ApiError(409, "NO_ACTIVE_PERSONAL_PARAMETERS");
      await tx.modelValidationRun.create({
        data: {
          userId: principal.userId,
          subjectType: body.subjectType,
          subjectId: body.subjectId,
          candidateModelVersionId: candidate.id,
          baselineModelVersionId: baseline.id,
          metrics: { rolledBackParameters: result.count },
          decision: "ROLLBACK",
          reason: "manual_rollback_to_baseline",
          rollbackModelVersionId: baseline.id
        }
      });
      if (growth) {
        await enqueueAbilityGrowthUpdates(tx, { userId: principal.userId, abilityCodes: [body.subjectId], source: "model_revision" });
      } else {
        await invalidateSubjectSnapshots({ db: tx, userId: principal.userId, subjectType: body.subjectType, subjectId: body.subjectId });
      }
      return result.count;
    });
    return NextResponse.json(
      { ok: true, rolledBackParameters: rolledBack, baselineModelId: baseline.id },
      {
        headers: { "Cache-Control": "private, no-store" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
