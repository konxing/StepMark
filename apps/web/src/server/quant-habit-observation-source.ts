import type { HabitStateObservation } from "@stepmark/core";
import { deriveHabitStateObservations } from "./quant-habit-state";

export type ObservationSource = "self_rating" | "chat_coded";

export type SourcedObservationRow = {
  id: string;
  atMs: number | null;
  level: number | null;
  source: ObservationSource;
};

type TimedSourcedObservationRow = SourcedObservationRow & { availableAtMs: number | null };
type AvailableSourcedObservationRow = TimedSourcedObservationRow & { atMs: number; availableAtMs: number };

function validRating(row: SourcedObservationRow): row is SourcedObservationRow & { atMs: number; level: number } {
  return row.atMs !== null && Number.isFinite(row.atMs) && row.level !== null &&
    Number.isInteger(row.level) && row.level >= 0 && row.level <= 4;
}

/**
 * The fit predicts at the next observation's occurrence and then learns its label.
 * Keep labels whose availability fits between those prediction times. A point
 * learned later remains usable for today's state, but replaying it would require
 * revisiting an earlier state. Filter before deriving transitions so late facts
 * also cannot influence the path through neighboring ratings.
 */
export function deriveHistoricalSourcedObservations(rows: readonly TimedSourcedObservationRow[], asOfMs: number) {
  const safe: SourcedObservationRow[] = [];
  for (const source of ["self_rating", "chat_coded"] as const) {
    const ordered = rows.filter((row): row is AvailableSourcedObservationRow =>
      row.source === source && validRating(row) && row.availableAtMs !== null &&
      row.atMs <= row.availableAtMs && row.availableAtMs <= asOfMs
    ).sort((a, b) => b.atMs - a.atMs);
    let nextPredictionAtMs = Infinity;
    let lastChatDay: number | undefined;
    for (let start = 0; start < ordered.length;) {
      const atMs = ordered[start]!.atMs;
      let end = start + 1;
      while (end < ordered.length && ordered[end]!.atMs === atMs) end++;
      const known = ordered.slice(start, end).filter((row) => row.availableAtMs < nextPredictionAtMs);
      const day = Math.floor(atMs / DAY);
      if (known.length && (source !== "chat_coded" || day !== lastChatDay)) {
        // A tied conflict is still the last report. Do not revive an older
        // chat statement that day, or use a discarded row as a prediction.
        if (source === "chat_coded") lastChatDay = day;
        if (known.every(row => row.level === known[0]!.level)) {
          safe.push(known[0]!);
          nextPredictionAtMs = atMs;
        }
      }
      start = end;
    }
  }
  return deriveSourcedObservations(safe);
}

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
  const valid = rows.filter(validRating);
  const latestChatByDay = new Map<number, number>();
  for (const row of valid) {
    if (row.source !== "chat_coded") continue;
    const day = Math.floor(row.atMs / DAY);
    latestChatByDay.set(day, Math.max(latestChatByDay.get(day) ?? -Infinity, row.atMs));
  }
  // Keep all ties for the shared core's conflict/duplicate resolution.
  return {
    self_rating: deriveHabitStateObservations(valid.filter(row => row.source === "self_rating")),
    chat_coded: deriveHabitStateObservations(valid.filter(row => row.source === "chat_coded" &&
      row.atMs === latestChatByDay.get(Math.floor(row.atMs / DAY))))
  };
}
