import { preparePersonalHabitFit, type HabitStateParameters } from "@stepmark/core";
import { resolveAiProvider } from "../src/server/ai-gateway";
import { safeAiErrorCode } from "../src/server/ai-network";
import { proposeHabitModelAdaptation } from "../src/server/habit-model-fit-ai";
import { deriveHabitStateObservations } from "../src/server/quant-habit-state";
import { QUANT_MODELS } from "../src/server/quant-models";

const DAY = 86_400_000;
const cases = [
  { name: "reinforcement", levels: [0, 1, 2, 3, 4, 4, 3, 2, 2, 3, 4, 4] },
  { name: "decline_and_recovery", levels: [4, 4, 1, 1, 2, 3, 4, 3, 1, 2, 3, 4] },
  { name: "plateau", levels: [2, 2, 2, 3, 3, 1, 1, 2, 3, 3, 3, 2] },
  { name: "intermittent", levels: [4, 3, 1, 2, 3, 4], gaps: true }
];

async function main() {
  const definition = QUANT_MODELS.find(({ code }) => code === "habit-state-space-v1");
  if (!definition) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const prior = definition.config as unknown as HabitStateParameters;
  const habitModels = QUANT_MODELS.filter(({ kind }) => kind === "habit").map(({ code }) => code);
  const modelId = resolveAiProvider("habit").model;
  console.log(
    JSON.stringify({ modelId, source: "synthetic", comparison: "direct_rate_proposals" })
  );

  for (const { name, levels, gaps } of cases) {
    const observations = deriveHabitStateObservations(
      Array.from({ length: 84 }, (_, index) => ({
        atMs: (index + (gaps ? Math.floor(index / 5) * 2 : 0)) * DAY,
        level: levels[index % levels.length]!
      }))
    );
    const fit = preparePersonalHabitFit(observations, prior);
    if (!fit.canPropose) throw new Error("SYNTHETIC_CASE_NOT_ELIGIBLE");
    const ai = await proposeHabitModelAdaptation({
      summary: fit.trainingSummary(),
      availableModels: habitModels
    });
    const result = fit.evaluate(ai.rates);
    const math = fit.evaluate();
    console.log(
      JSON.stringify({
        name,
        holdoutDays: math.holdoutCount,
        requestedRefit: ai.verdict.request.refit,
        proposedRates: ai.rates,
        clampedReasons: ai.verdict.reasons,
        ordinalLogLoss: {
          ai: result.source === "ai" ? (result.candidate?.ordinalLogLoss ?? null) : null,
          math: math.candidate?.ordinalLogLoss ?? null
        },
        decision: result.source === "ai" ? result.validation.decision : "NO_DIRECT_CANDIDATE",
        reason: result.source === "ai" ? result.validation.reason : null
      })
    );
  }
}

void main().catch((error: unknown) => {
  console.error(safeAiErrorCode(error) ?? "HABIT_FIT_AI_CHECK_FAILED");
  process.exitCode = 1;
});
