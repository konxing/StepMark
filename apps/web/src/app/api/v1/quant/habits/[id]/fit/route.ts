import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/server/db";
import { proposeHabitModelAdaptation } from "@/server/habit-model-fit-ai";
import { runHabitModelFit } from "@/server/habit-model-fit-service";
import { QUANT_MODELS } from "@/server/quant-models";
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
const input = z.object({ consentToAI: z.literal(true) }).strict();
const habitModelCodes = QUANT_MODELS.filter((model) => model.kind === "habit").map(
  (model) => model.code
);

export async function POST(request: NextRequest, context: Context) {
  try {
    const principal = await principalFromRequest(request);
    if (principal.kind === "WEB") requireSameOrigin(request);
    const { id } = await context.params;
    if (!z.uuid().safeParse(id).success) throw new ApiError(404, "NOT_FOUND");
    await boundedJson(request, input, 512);
    await enforceRateLimit("habit-model-fit", principal.userId, 6, 60 * 60 * 1000);
    const result = await runHabitModelFit(
      getDb(),
      { userId: principal.userId, habitId: id },
      {
        adapt: (summary) =>
          proposeHabitModelAdaptation({ summary, availableModels: habitModelCodes })
      }
    );
    return NextResponse.json(result, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return errorResponse(error);
  }
}
