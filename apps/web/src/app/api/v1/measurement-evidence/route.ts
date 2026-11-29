import { NextRequest, NextResponse } from "next/server";
import { getLogicFormOverview } from "@/server/assessment-forms";
import { getDb } from "@/server/db";
import { buildAbilityEvidenceStates } from "@/server/ability-evidence";
import { errorResponse, principalFromRequest } from "@/server/security";
export const runtime = "nodejs";
/** No item payloads, reviewer data or uncalibrated latent scores. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const [overview, rows] = await Promise.all([
      getLogicFormOverview(principal.userId),
      getDb().workEvidence.findMany({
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
      })
    ]);
    return NextResponse.json(
      {
        ...overview.measurementEvidence,
        abilities: buildAbilityEvidenceStates(rows, Date.now()),
        abilityModelVersion: "ability-behavior-evidence-v1"
      },
      {
        headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
      }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
