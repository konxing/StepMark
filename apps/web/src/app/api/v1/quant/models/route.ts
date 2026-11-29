import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import { errorResponse, principalFromRequest } from "@/server/security";
import { ensureQuantModels } from "@/server/quant-snapshots";

export const runtime = "nodejs";

export async function GET(_request: NextRequest) {
  try {
    const principal = await principalFromRequest(_request);
    const db = getDb();
    await ensureQuantModels(db);
    const [models, validations, activeParameters] = await Promise.all([
      db.modelVersion.findMany({
        select: { id: true, code: true, version: true, kind: true, status: true, createdAt: true },
        orderBy: [{ code: "asc" }, { version: "desc" }]
      }),
      db.modelValidationRun.findMany({
        where: { userId: principal.userId },
        orderBy: { createdAt: "desc" },
        take: 20,
        select: {
          id: true,
          subjectType: true,
          subjectId: true,
          decision: true,
          reason: true,
          createdAt: true,
          candidateModelVersion: { select: { code: true, version: true } },
          baselineModelVersion: { select: { code: true, version: true } }
        }
      }),
      db.personalModelParameter.findMany({
        where: { userId: principal.userId, status: "ACTIVE" },
        orderBy: { createdAt: "desc" },
        take: 200,
        select: {
          scopeType: true,
          scopeId: true,
          parameterKey: true,
          value: true,
          posteriorSd: true,
          evidenceCount: true,
          fittedThrough: true,
          modelVersion: { select: { code: true, version: true } }
        }
      })
    ]);
    return NextResponse.json(
      { models, validations, activeParameters },
      {
        headers: { "Cache-Control": "private, no-store" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
