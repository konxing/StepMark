import {
  assimilateHabitRating,
  chronologicalHabitRatings,
  type HabitStateObservation,
  type HabitStateParameters,
  type HabitTransition
} from "@stepmark/core";

export function deriveHabitStateObservations(
  rows: readonly { atMs: number | null; level: number | null }[]
): HabitStateObservation[] {
  const valid = chronologicalHabitRatings(
    rows.filter(
      (row): row is { atMs: number; level: number | null } =>
        row.atMs !== null &&
        Number.isFinite(row.atMs) &&
        row.level !== null &&
        Number.isInteger(row.level) &&
        row.level >= 0 &&
        row.level <= 4
    )
  );
  const observations: HabitStateObservation[] = [];
  let suspectedDecline = false;
  for (let index = 0; index < valid.length; index++) {
    const row = valid[index]!;
    const level = row.level as 0 | 1 | 2 | 3 | 4;
    let transition: HabitTransition = "none";
    if (index >= 2) {
      const older = valid[index - 2]!.level!;
      const previous = valid[index - 1]!.level!;
      if (level <= previous - 2 && previous <= older) {
        transition = "decline";
        suspectedDecline = true;
      } else if (level > previous && previous > older) {
        transition = suspectedDecline ? "recovery" : "reinforcement";
        suspectedDecline = false;
      }
    } else if (index === 1 && level <= valid[index - 1]!.level! - 2) {
      suspectedDecline = true;
    }
    observations.push({ atMs: row.atMs, level, transition });
  }
  return observations;
}

export function calculateHabitShadowState(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  active: Readonly<Record<string, number>> = {}
): {
  mean: number;
  variance: number;
  lastEvidenceAtMs: number | null;
  stateAtMs: number | null;
  evidenceCount: number;
  parameterSource: "prior" | "active";
} | null {
  const first = observations[0];
  if (!first) return null;
  const rate = (key: "alpha" | "beta" | "rho") =>
    typeof active[key] === "number" &&
    Number.isFinite(active[key]) &&
    active[key]! > 0 &&
    active[key]! < 1
      ? active[key]!
      : prior[key];
  const q =
    typeof active.q === "number" && Number.isFinite(active.q) && active.q >= 0 ? active.q : prior.q;
  const parameters: HabitStateParameters = {
    ...prior,
    alpha: rate("alpha"),
    beta: rate("beta"),
    rho: rate("rho"),
    q
  };
  // A stored shadow state is the posterior at the latest dated evidence.
  // Rebuild it from ordered observations, so edits and backfills never reuse a later state.
  let state = assimilateHabitRating(
    { mean: prior.hMin + (prior.hMax - prior.hMin) * 0.25, variance: 0.5, lastEvidenceAtMs: null },
    parameters,
    first
  ).state;
  for (let index = 1; index < observations.length; index++) {
    state = assimilateHabitRating(state, parameters, observations[index]!).state;
  }
  return {
    ...state,
    evidenceCount: observations.length,
    parameterSource: Object.keys(active).some(
      (key) => ["alpha", "beta", "rho", "q"].includes(key) && Number.isFinite(active[key])
    )
      ? "active"
      : "prior"
  };
}
