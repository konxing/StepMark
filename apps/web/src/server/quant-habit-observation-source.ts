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
      row.source === source && row.atMs !== null && row.availableAtMs !== null && row.availableAtMs <= asOfMs
    ).sort((a, b) => b.atMs - a.atMs);
    let nextPredictionAtMs = Infinity;
    for (let start = 0; start < ordered.length;) {
      const atMs = ordered[start]!.atMs;
      let end = start + 1;
      while (end < ordered.length && ordered[end]!.atMs === atMs) end++;
      const known = ordered.slice(start, end).filter((row) => row.availableAtMs < nextPredictionAtMs);
      if (known.length && (source === "chat_coded" || known.every((row) => row.level === known[0]!.level))) {
        safe.push(...known);
        nextPredictionAtMs = atMs;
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
