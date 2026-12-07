import {
  chronologicalHabitRatings,
  personalHabitTrainingThrough,
  scoreEvidenceGap,
  supportedHabitRates,
  type HabitRateKey,
  type HabitStateObservation
} from "@stepmark/core";
import type { PrismaClient } from "@/generated/prisma/client";
import { pairedSourceConflict } from "./quant-habit-observation-source";
import { readHabitObservationSnapshot } from "./quant-snapshots";

type CoverageDb = Pick<
  PrismaClient,
  "habit" | "habitReflection" | "auditLog" | "assistantAction" | "habitEvent"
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
  const { observations, historicalObservations } = await readHabitObservationSnapshot(
    db, input.userId, input.habitId, 500, input.nowMs
  );
  const sorted = chronologicalHabitRatings(historicalObservations.self_rating);
  const trainingThrough = personalHabitTrainingThrough(sorted, null);
  const train = sorted.filter((row) => row.atMs <= (trainingThrough ?? -Infinity));
  const test = sorted.slice(train.length);
  const observationDays = new Set(train.map((row) => Math.floor(row.atMs / 86_400_000))).size;
  const fittedKeys = supportedHabitRates(train, 2);
  const usable =
    train.length >= 12 &&
    observationDays >= 8 &&
    fittedKeys.length > 0 &&
    train.every((row) => row.level !== undefined) &&
    new Set(test.map((row) => Math.floor(row.atMs / 86_400_000))).size >= 8;
  if (!usable) {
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
  const transitionByRate = {
    alpha: "reinforcement",
    beta: "decline",
    rho: "recovery"
  } as const;
  const comparableRatings = fittedKeys.reduce((total, key: HabitRateKey) => {
    const days = new Set<number>();
    let nextDayRating: HabitStateObservation | undefined;
    for (let index = train.length - 1; index >= 0; index--) {
      const row = train[index]!;
      const day = Math.floor(row.atMs / 86_400_000);
      const next = train[index + 1];
      if (next && Math.floor(next.atMs / 86_400_000) > day) nextDayRating = next;
      if (nextDayRating && row.transition === transitionByRate[key]) days.add(day);
    }
    return total + days.size;
  }, 0);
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
      observedDays: observationDays,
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
    observedDays: observationDays,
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
