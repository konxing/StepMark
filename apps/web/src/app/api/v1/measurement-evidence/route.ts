import { NextRequest, NextResponse } from "next/server";
import { abilityBehaviorEvidenceVersion } from "@stepmark/core";
import { getLogicFormOverview } from "@/server/assessment-forms";
import { getDb } from "@/server/db";
import { readAbilityEvidenceStates } from "@/server/ability-evidence";
import { errorResponse, principalFromRequest } from "@/server/security";
import {
  readMeasurementResearchProjection,
  readVolatilityResearchProjections
} from "@/server/research/ability-research-projection";
import { readAbilityContextProjection } from "@/server/research/ability-context-result";
import { ABILITY_CODES } from "@/server/research/research-capabilities";
export const runtime = "nodejs";
const evidenceModel = {
  abilityModelVersion: "ability-behavior-evidence-v1",
  abilityModelRevision: abilityBehaviorEvidenceVersion
};
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

/** No item payloads, reviewer data or uncalibrated latent scores. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const nowMs = Date.now();
    const db = getDb();
    if (request.nextUrl.searchParams.get("view") === "summary") {
      const abilities = await readAbilityEvidenceStates(db, principal.userId, nowMs);
      return NextResponse.json({ ...evidenceModel, abilities }, { headers });
    }
    const [overview, abilities, research, volatilityResearch, contextResearch] = await Promise.all([
      getLogicFormOverview(principal.userId),
      readAbilityEvidenceStates(db, principal.userId, nowMs),
      readMeasurementResearchProjection(db, { userId: principal.userId, asOfMs: nowMs }),
      readVolatilityResearchProjections(db, { userId: principal.userId, asOfMs: nowMs }),
      Promise.all(ABILITY_CODES.map(async (abilityCode) => ({
        abilityCode,
        research: await readAbilityContextProjection(db, principal.userId, abilityCode)
      })))
    ]);
    return NextResponse.json(
      {
        ...overview.measurementEvidence,
        abilities,
        ...evidenceModel,
        research,
        volatilityResearch,
        contextResearch
      },
      { headers }
    );
  } catch (error) {
    return errorResponse(error);
  }
}
