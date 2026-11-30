import type { HabitStateObservation } from "@stepmark/core";
import { deriveHabitStateObservations } from "./quant-habit-state";

export type ObservationSource = "self_rating" | "chat_coded";

export type SourcedObservationRow = {
  id: string;
  atMs: number | null;
  level: number | null;
  source: ObservationSource;
};

export type PairedSourceConflict = {
  pairs: number;
  conflicts: number;
  ratio: number;
};

/**
 * Compares the two independent series only on UTC days where both exist.
 * Disagreement means a two-level gap; a missing day is neither agreement nor
 * conflict, so pairs and conflicts stay explicit for audit.
 */
export function pairedSourceConflict(
  selfRating: readonly HabitStateObservation[],
  chatCoded: readonly HabitStateObservation[]
): PairedSourceConflict {
  const day = (atMs: number) => Math.floor(atMs / DAY);
  const selfByDay = new Map(selfRating.map((row) => [day(row.atMs), row.level!]));
  let pairs = 0;
  let conflicts = 0;
  for (const row of chatCoded) {
    const counterpart = selfByDay.get(day(row.atMs));
    if (counterpart === undefined) continue;
    pairs += 1;
    if (Math.abs(counterpart - row.level!) >= 2) conflicts += 1;
  }
  return { pairs, conflicts, ratio: pairs > 0 ? conflicts / pairs : 0 };
}

const DAY = 86_400_000;

/**
 * Keeps direct self ratings and AI-coded chat statements as independent series.
 * Chat statements are collapsed to one per UTC day (latest wins) before their own
 * transition derivation, so neither source can rewrite the other's history.
 */
export function deriveSourcedObservations(
  rows: readonly SourcedObservationRow[]
): Record<ObservationSource, HabitStateObservation[]> {
  const valid = rows.filter(
    (row) =>
      row.atMs !== null &&
      Number.isFinite(row.atMs) &&
      row.level !== null &&
      Number.isInteger(row.level) &&
      row.level >= 0 &&
      row.level <= 4
  );
  const latestChatByDay = new Map<number, SourcedObservationRow>();
  for (const row of valid) {
    if (row.source !== "chat_coded") continue;
    const day = Math.floor(row.atMs! / DAY);
    const previous = latestChatByDay.get(day);
    if (
      !previous ||
      row.atMs! > previous.atMs! ||
      (row.atMs === previous.atMs && row.id > previous.id)
    ) {
      latestChatByDay.set(day, row);
    }
  }
  const bySource = (source: ObservationSource) =>
    source === "chat_coded"
      ? [...latestChatByDay.values()]
      : valid.filter((row) => row.source === "self_rating");
  return {
    self_rating: deriveHabitStateObservations(
      bySource("self_rating").map((row) => ({ atMs: row.atMs!, level: row.level! }))
    ),
    chat_coded: deriveHabitStateObservations(
      bySource("chat_coded").map((row) => ({ atMs: row.atMs!, level: row.level! }))
    )
  };
}
