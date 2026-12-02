import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/server/db";
import { ApiError, errorResponse, principalFromRequest } from "@/server/security";
import {
  HABIT_ABILITY_CODES,
  type HabitAbilityCode
} from "@/server/research/habit-ability-research-repository";
import { readLatestHabitAbilityResearch } from "@/server/research/habit-ability-research-read";

export const runtime = "nodejs";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const REVISION_PATTERN = /^sha256:[0-9a-f]{64}$/;

/** Owner-only reads of persisted research. Computation is exclusively worker dispatched. */
export async function GET(request: NextRequest) {
  try {
    const principal = await principalFromRequest(request);
    const params = request.nextUrl.searchParams;
    const habitId = params.get("habitId") ?? undefined;
    const abilityCode = params.get("abilityCode") ?? undefined;
    const inputRevision = params.get("inputRevision") ?? undefined;
    if (habitId !== undefined && !UUID_PATTERN.test(habitId)) {
      throw new ApiError(400, "INVALID_HABIT_ID");
    }
    if (abilityCode !== undefined &&
        !HABIT_ABILITY_CODES.includes(abilityCode as HabitAbilityCode)) {
      throw new ApiError(400, "INVALID_ABILITY_CODE");
    }
    if (inputRevision !== undefined && !REVISION_PATTERN.test(inputRevision)) {
      throw new ApiError(400, "INVALID_INPUT_REVISION");
    }
    const research = await readLatestHabitAbilityResearch(getDb(), {
      userId: principal.userId,
      ...(habitId ? { habitId } : {}),
      ...(abilityCode ? { abilityCode: abilityCode as HabitAbilityCode } : {}),
      ...(inputRevision ? { inputRevision } : {})
    });
    return NextResponse.json(research, {
      headers: { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" }
    });
  } catch (error) {
    return errorResponse(error);
  }
}
