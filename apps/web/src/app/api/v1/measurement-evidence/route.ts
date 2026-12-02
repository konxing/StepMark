import { NextRequest, NextResponse } from "next/server";
import { getLogicFormOverview } from "@/server/assessment-forms";
import { getDb } from "@/server/db";
import { buildAbilityEvidenceStates } from "@/server/ability-evidence";
import { errorResponse, principalFromRequest } from "@/server/security";
import {
  readMeasurementResearchProjection,
  readVolatilityResearchProjections
} from "@/server/research/ability-research-projection";
export const runtime = "nodejs";
/** No item payloads, reviewer data or uncalibrated latent scores. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const nowMs = Date.now();
    const db = getDb();
    const [overview, rows, research, volatilityResearch] = await Promise.all([
      getLogicFormOverview(principal.userId),
      db.workEvidence.findMany({
        where: { userId: principal.userId },
        orderBy: { createdAt: "desc" },
        take: 500,
        select: {
          id: true,
          domain: true,
          abilityCode: true,
          taskId: true,
          subdimension: true,
          behaviorLevel: true,
          assistanceLevel: true,
          independentContribution: true,
          taskDifficulty: true,
          reviewStatus: true,
          confidence: true,
          rubric: true,
          observedOn: true
        }
      }),
      readMeasurementResearchProjection(db, { userId: principal.userId, asOfMs: nowMs }),
      readVolatilityResearchProjections(db, { userId: principal.userId, asOfMs: nowMs })
    ]);
    return NextResponse.json(
      {
        ...overview.measurementEvidence,
        abilities: buildAbilityEvidenceStates(rows, nowMs),
        abilityModelVersion: "ability-behavior-evidence-v1",
        research,
        volatilityResearch
      },
      {
        headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
