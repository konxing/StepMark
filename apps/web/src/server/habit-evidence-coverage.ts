import {
  personalHabitTrainingThrough,
  scoreEvidenceGap,
  type HabitStateObservation,
  type HabitStateParameters
} from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";
import { QUANT_MODELS } from "./quant-models";
import { prepareHabitModelFit } from "./habit-fit-engine";
import { pairedSourceConflict } from "./quant-habit-observation-source";
import { loadSourcedHabitObservations } from "./quant-snapshots";

type CoverageDb = Pick<
  PrismaClient,
  "habit" | "habitReflection" | "assistantAction" | "habitEvent"
>;

/** One optional evidence question per day, mirroring the chat follow-up cap. */
const PROMPT_COOLDOWN_MS = 86_400_000;

/**
 * Owner-scoped evidence coverage diagnostics. Reads existing evidence only; it
 * never calls the AI, fits parameters, or asks the user. Unknown evidence is not
 * scored as zero — the report only describes what was observed.
 */
export async function readHabitEvidenceCoverage(
  db: CoverageDb,
  input: { userId: string; habitId: string; nowMs?: number }
) {
  const owned = await db.habit.findFirst({
    where: { id: input.habitId, userId: input.userId, archivedAt: null },
    select: { id: true }
  });
  if (!owned) return null;
  const definition = QUANT_MODELS.find((model) => model.code === "habit-state-space-v1");
  if (!definition) throw new Error("MODEL_DEFINITION_NOT_FOUND");
  const observations = await loadSourcedHabitObservations(db, input.userId, input.habitId, 500);
  const prepared = prepareHabitModelFit(
    observations.self_rating,
    definition.config as unknown as HabitStateParameters,
    { testedThrough: personalHabitTrainingThrough(observations.self_rating, null) }
  );
  if (!prepared.canPropose) {
    return {
      usable: false,
      reason: "insufficient_or_unidentifiable_evidence",
      observedDays: new Set(
        observations.self_rating.map((row: HabitStateObservation) =>
          Math.floor(row.atMs / 86_400_000)
        )
      ).size,
      comparableRatings: 0,
      gap: null
    };
  }
  const summary = prepared.trainingSummary();
  const comparableRatings = summary.rates.reduce(
    (sum, rate) => sum + rate.comparableNextRatings,
    0
  );
  const lastPrompt = await db.assistantAction.findFirst({
    where: { userId: input.userId, followUpAsked: true },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true }
  });
  const [opportunityCount, unknownOpportunities] = await Promise.all([
    db.habitEvent.count({ where: { habitId: input.habitId } }),
    db.habitEvent.count({ where: { habitId: input.habitId, outcomeState: "UNKNOWN" } })
  ]);
  const conflict = pairedSourceConflict(observations.self_rating, observations.chat_coded);
  const unknownRate = opportunityCount > 0 ? unknownOpportunities / opportunityCount : 0;
  const gap = scoreEvidenceGap(
    {
      observedDays: summary.observationDays,
      targetDays: 12,
      comparableRatings,
      expectedRatings: 12,
      conflictRatio: conflict.ratio,
      unknownRate,
      relevance: 1,
      lastPromptAtMs: lastPrompt?.createdAt.getTime() ?? null,
      cooldownMs: PROMPT_COOLDOWN_MS
    },
    input.nowMs ?? Date.now()
  );
  return {
    usable: true,
    observedDays: summary.observationDays,
    comparableRatings,
    evidenceRates: {
      conflictPairs: conflict.pairs,
      conflictRatio: conflict.ratio,
      opportunityCount,
      unknownOpportunities,
      unknownRate
    },
    gap
  };
}
