import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import { errorResponse, principalFromRequest } from "@/server/security";
import { ensureQuantModels } from "@/server/quant-snapshots";
import { legacyHabitSourceIds, usableHabitParameter } from "@/server/habit-source-policy";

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
          reason: true,
          parameterKey: true,
          value: true,
          posteriorSd: true,
          evidenceCount: true,
          fittedThrough: true,
          modelVersion: { select: { code: true, version: true } }
        }
      })
    ]);
    const legacyHabits = await legacyHabitSourceIds(db, principal.userId,
      activeParameters.filter(row => row.scopeType === "habit").map(row => row.scopeId));
    const usableParameters = activeParameters.filter(row => row.scopeType !== "habit" ||
      usableHabitParameter(row, legacyHabits.has(row.scopeId))).map(({ reason: _sourceReason, ...row }) => row);
    return NextResponse.json(
      { models, validations, activeParameters: usableParameters },
      {
        headers: { "Cache-Control": "private, no-store" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
