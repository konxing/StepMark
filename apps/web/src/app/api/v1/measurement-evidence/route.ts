import { NextRequest, NextResponse } from "next/server";
import { abilityGrowthModelCode } from "@stepmark/core";
import { getLogicFormOverview } from "@/server/assessment-forms";
import { getDb } from "@/server/db";
import { readAbilityGrowthSummaries } from "@/server/ability-growth-summary";
import { ABILITY_GROWTH_VERSION } from "@/server/ability-growth-enqueue";
import { errorResponse, principalFromRequest } from "@/server/security";
import {
  readMeasurementResearchProjection,
  readVolatilityResearchProjections
} from "@/server/research/ability-research-projection";
import { readAbilityContextProjection } from "@/server/research/ability-context-result";
import { ABILITY_CODES } from "@/server/research/research-capabilities";
export const runtime = "nodejs";
const evidenceModel = {
  abilityModelVersion: abilityGrowthModelCode,
  abilityModelRevision: ABILITY_GROWTH_VERSION
};
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };

/** No item payloads, reviewer data or uncalibrated latent scores. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const nowMs = Date.now();
    const db = getDb();
    if (request.nextUrl.searchParams.get("view") === "summary") {
      const abilities = await readAbilityGrowthSummaries(db, principal.userId, new Date(nowMs));
      return NextResponse.json({ ...evidenceModel, abilities }, { headers });
    }
    const [overview, abilities, research, volatilityResearch, contextResearch] = await Promise.all([
      getLogicFormOverview(principal.userId),
      readAbilityGrowthSummaries(db, principal.userId, new Date(nowMs), {
        details: true, comparisonKey: request.nextUrl.searchParams.get("comparisonKey")
      }),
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
