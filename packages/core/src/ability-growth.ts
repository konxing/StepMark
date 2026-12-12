import {
  abilityCatalog, abilityGrowthCatalogVersion, abilityGrowthRubricVersion,
  getAbilitySubdimension, type AbilityCode
} from "./ability-catalog.ts";
import {
  abilityGrowthDateIndex, abilityGrowthScopeKey, compareGrowthText,
  groupAbilityGrowthObservations, groupAbilityGrowthPractices, growthMedian, knownAbilityTaskContext,
  type AbilityGrowthDailyObservation, type AbilityGrowthEvidenceTier, type AbilityGrowthObservation,
  type AbilityGrowthPractice, type AbilityGrowthScope, type AbilityGrowthSupport, type AbilityGrowthTrackKey
} from "./ability-growth-input.ts";

import { compareAbilityWeeks, firstMaterialUses, summarizeAbilityWeeklyDay, type AbilityWeeklyEvidenceDay } from "./ability-weekly-comparison.ts";
import { describeTaskCoverage } from "./ability-context-design.ts";

export const abilityGrowthModelCode = "ability-growth-index-v1";
// Version 2 separates assessor protocols; the mathematical update is unchanged.
export const abilityGrowthModelVersion = "2";
export const abilityGrowthValidationLevel = "engineering_prior";

export type AbilityGrowthParameters = {
  dailyPracticeCap: number;
  pendingPracticeCap: number;
  practiceGain: number;
  initialVariance: number;
  processVariancePerDay: number;
  varianceFloor: number;
  varianceCeiling: number;
  artifactObservationVariance: number;
  independentOutcomeVariance: number;
  traceObservationVariance: number;
  freshnessDays: number;
};
export const abilityGrowthParameters: Readonly<AbilityGrowthParameters> = {
  dailyPracticeCap: 0.25, pendingPracticeCap: 1, practiceGain: 0.20,
  initialVariance: 225, processVariancePerDay: 0.25, varianceFloor: 9, varianceCeiling: 625,
  artifactObservationVariance: 225, independentOutcomeVariance: 100, traceObservationVariance: 400,
  freshnessDays: 90
};
const minimumTasks = 3;
const minimumDays = 2;
const establishedCriteria = {
  minimumTasks: 12, minimumDays: 6, minimumSpanDays: 28, minimumContexts: 2,
  maximumStandardDeviation: 8, contradictionResidual: 20
};

export type AbilityGrowthChangeReason =
  "new_performance" | "practice_prediction" | "source_correction" | "model_revision" | "scope_change";
export type AbilityGrowthChange = { localDate: string; reason: AbilityGrowthChangeReason };
export type AbilityGrowthEvidenceDay = {
  localDate: string;
  count: number;
  contexts: string[];
  directEvidence: boolean;
};
export type AbilityGrowthTrack = AbilityGrowthTrackKey & {
  key: string;
  performanceBase: number | null;
  pendingPractice: number;
  variance: number | null;
  stateAt: string | null;
  lastPerformanceAt: string;
  initializedAt: string | null;
  independentTaskCount: number;
  taskIds: string[];
  observedDayCount: number;
  observedDates: string[];
  evidenceSpanDays: number;
  evidenceStatus: "insufficient" | "forming" | "established";
  recentEvidence: AbilityGrowthEvidenceDay[];
  inconsistentDays: number;
  latestEvidence: { id: string; level: number; evidenceTier: AbilityGrowthEvidenceTier; supports: readonly AbilityGrowthSupport[] }[];
  history: { localDate: string; score: number }[];
  /** Recent task-form aggregates for weekly display; never used to update the score. */
  weeklyEvidence?: AbilityWeeklyEvidenceDay[];
  /** Performance-only history; never includes practice predictions. */
  performanceHistory?: { localDate: string; score: number }[];
  lastChange: AbilityGrowthChange | null;
};
export type AbilityGrowthState = {
  formatVersion: 1;
  abilityCode: AbilityCode;
  modelVersion: typeof abilityGrowthModelVersion;
  catalogVersion: typeof abilityGrowthCatalogVersion;
  parameters: AbilityGrowthParameters;
  /** Personal practiceGain applies only to this assessor; archived tracks use the engineering prior. */
  parameterProtocolId?: string | null;
  evidenceThrough: string | null;
  tracks: AbilityGrowthTrack[];
  pendingPractice: number;
  displayScope: AbilityGrowthScope | null;
  displaySubdimension: string | null;
};
export type AbilityGrowthReplayInput = {
  abilityCode: AbilityCode;
  observations: readonly AbilityGrowthObservation[];
  practices: readonly AbilityGrowthPractice[];
  throughDate: string;
  parameters?: AbilityGrowthParameters;
  displayScope?: AbilityGrowthScope | null;
  displaySubdimension?: string | null;
  assessmentProtocolId?: string | null;
};

type WorkingTrack = {
  state: AbilityGrowthTrack;
  days: AbilityGrowthDailyObservation[];
  episodes: Set<string>;
};

function gap(from: string, to: string): number {
  return abilityGrowthDateIndex(to) - abilityGrowthDateIndex(from);
}

function scopeOf(track: AbilityGrowthScope): AbilityGrowthScope {
  return { rubricVersion: track.rubricVersion, difficulty: track.difficulty,
    assistance: track.assistance, referenceScope: track.referenceScope,
    assessmentProtocolId: track.assessmentProtocolId ?? "legacy:unattributed" };
}

function initializeTrack(observation: AbilityGrowthDailyObservation): WorkingTrack {
  const { key, comparison, localDate } = observation;
  return {
    days: [], episodes: new Set(),
    state: {
      ...comparison, key, performanceBase: null, pendingPractice: 0, variance: null, stateAt: null,
      lastPerformanceAt: localDate, initializedAt: null, independentTaskCount: 0, taskIds: [],
      observedDayCount: 0, observedDates: [], evidenceSpanDays: 0, evidenceStatus: "insufficient", recentEvidence: [], inconsistentDays: 0,
      latestEvidence: [], history: [], performanceHistory: [], lastChange: null
    }
  };
}

function varianceAt(state: AbilityGrowthTrack, date: string, parameters: AbilityGrowthParameters): number {
  return Math.min(parameters.varianceCeiling, state.variance! + parameters.processVariancePerDay * gap(state.stateAt!, date));
}

export function abilityGrowthVarianceAt(
  state: AbilityGrowthTrack, asOfDate: string, parameters = abilityGrowthParameters
): number | null {
  return state.variance === null || state.stateAt === null ? null :
    varianceAt(state, asOfDate < state.stateAt ? state.stateAt : asOfDate, parameters);
}

function observationVariance(observation: AbilityGrowthDailyObservation, parameters: AbilityGrowthParameters): number {
  const variances: Record<AbilityGrowthEvidenceTier, number> = {
    objective_outcome: parameters.independentOutcomeVariance,
    inspectable_artifact: parameters.artifactObservationVariance,
    traceable_process: parameters.traceObservationVariance
  };
  return Math.max(...observation.rows.map((row) => variances[row.evidenceTier]));
}

function incorporateObservation(
  track: WorkingTrack, observation: AbilityGrowthDailyObservation, parameters: AbilityGrowthParameters
) {
  const { state } = track;
  const { localDate, rows, value } = observation;
  for (const row of rows) track.episodes.add(row.episodeKey);
  state.lastPerformanceAt = localDate;
  track.days.push(observation);
  state.recentEvidence.push({
    localDate, count: rows.length, contexts: [...new Set(rows.map((row) => row.taskContext).filter(Boolean))].sort(),
    directEvidence: rows.some((row) => row.evidenceTier !== "traceable_process" || Boolean(row.supports?.length))
  });
  state.latestEvidence = rows.slice(0, 3).map(({ id, level, evidenceTier, supports }) =>
    ({ id, level: level!, evidenceTier, supports: supports ?? [] }));
  if (state.performanceBase === null) {
    if (track.episodes.size < minimumTasks || track.days.length < minimumDays ||
      !state.recentEvidence.some((day) => day.directEvidence)) return;
    state.performanceBase = growthMedian(track.days.map((day) => day.value));
    state.variance = parameters.initialVariance;
    state.initializedAt = localDate;
  } else {
    const variance = varianceAt(state, localDate, parameters);
    const gain = variance / (variance + observationVariance(observation, parameters));
    const residual = value - state.performanceBase - state.pendingPractice;
    state.inconsistentDays = Math.abs(residual) > establishedCriteria.contradictionResidual ? state.inconsistentDays + 1 : 0;
    state.performanceBase += gain * (value - state.performanceBase);
    state.pendingPractice *= 1 - gain;
    state.variance = Math.max(parameters.varianceFloor, (1 - gain) * variance);
  }
  state.stateAt = localDate;
  state.lastChange = { localDate, reason: "new_performance" };
  state.performanceHistory!.push({ localDate, score: state.performanceBase });
}

function currentScope(input: AbilityGrowthReplayInput, tracks: readonly AbilityGrowthTrack[]): AbilityGrowthScope | null {
  if (input.assessmentProtocolId) tracks = tracks.filter((track) => track.assessmentProtocolId === input.assessmentProtocolId);
  const preferred = abilityCatalog[input.abilityCode].preferredReferenceScope;
  const scored = tracks.filter((track) => track.initializedAt !== null);
  const candidates = scored.length ? scored : [...tracks];
  // Replay receives an earlier snapshot's default. Corrections can remove its
  // last score. Explicit user selections are handled by summarizeAbilityGrowth.
  const prior = input.displayScope;
  if (prior && candidates.some(track => abilityGrowthScopeKey(track) === abilityGrowthScopeKey(prior))) return scopeOf(prior);
  const earliest = [...candidates].sort((a, b) =>
    compareGrowthText(a.initializedAt ?? a.lastPerformanceAt, b.initializedAt ?? b.lastPerformanceAt) ||
    Number(b.referenceScope === preferred && b.rubricVersion === abilityGrowthRubricVersion &&
      b.assistance === "independent" && b.difficulty === "moderate") -
    Number(a.referenceScope === preferred && a.rubricVersion === abilityGrowthRubricVersion &&
      a.assistance === "independent" && a.difficulty === "moderate") ||
    compareGrowthText(abilityGrowthScopeKey(a), abilityGrowthScopeKey(b)))[0];
  return earliest ? scopeOf(earliest) : null;
}

function scoreOf(track: Pick<AbilityGrowthTrack, "performanceBase" | "pendingPractice">): number {
  return Math.min(100, track.performanceBase! + track.pendingPractice);
}

function byDate<T extends { localDate: string }>(rows: readonly T[]): Map<string, T[]> {
  const result = new Map<string, T[]>();
  for (const row of rows) {
    const group = result.get(row.localDate) ?? [];
    group.push(row);
    result.set(row.localDate, group);
  }
  return result;
}

export function replayAbilityGrowth(input: AbilityGrowthReplayInput): AbilityGrowthState {
  const parameters = input.parameters ?? abilityGrowthParameters;
  const performanceEpisodes = new Map<string, Set<string>>();
  const observations = groupAbilityGrowthObservations(input.abilityCode, input.observations, input.throughDate, performanceEpisodes);
  const practices = groupAbilityGrowthPractices(input.abilityCode, input.practices, input.throughDate);
  const observationDays = byDate(observations);
  const practiceDays = byDate(practices);
  const dates = [...new Set([...observationDays.keys(), ...practiceDays.keys()])].sort();
  const tracks = new Map<string, WorkingTrack>();
  let evidenceThrough: string | null = null;
  for (const date of dates) {
    const changedTracks = new Set<string>();
    for (const day of observationDays.get(date) ?? []) {
      const track = tracks.get(day.key) ?? initializeTrack(day);
      incorporateObservation(track, day, parameters);
      tracks.set(day.key, track);
      changedTracks.add(day.key);
      evidenceThrough = date;
    }
    const dailyDose = new Map<string, Map<string, number>>();
    for (const practice of practiceDays.get(date) ?? []) {
      const track = tracks.get(practice.key);
      if (!track || performanceEpisodes.get(practice.key)?.has(practice.episodeKey)) continue;
      const state = track.state;
      if (state.performanceBase === null || state.initializedAt === date ||
        gap(state.lastPerformanceAt, date) >= parameters.freshnessDays) continue;
      const habits = dailyDose.get(practice.key) ?? new Map<string, number>();
      habits.set(practice.habitId, (habits.get(practice.habitId) ?? 0) + practice.dose);
      dailyDose.set(practice.key, habits);
    }
    const candidates = [...dailyDose].map(([key, habits]) => {
      const track = tracks.get(key)!.state;
      track.variance = varianceAt(track, date, parameters);
      track.stateAt = date;
      evidenceThrough = date;
      const dose = [...habits.values()].reduce((sum, value) => sum + Math.min(value, 1), 0);
      const practiceGain = input.assessmentProtocolId && track.assessmentProtocolId !== input.assessmentProtocolId
        ? abilityGrowthParameters.practiceGain : parameters.practiceGain;
      const candidate = practiceGain * (1 - track.performanceBase! / 100) * dose;
      return { track, value: Math.min(100 - scoreOf(track), candidate) };
    });
    // Both caps belong to one assessor's series. On a transition day a
    // separate archived exercise must not dilute the active estimate.
    const byProtocol = new Map<AbilityGrowthTrack["assessmentProtocolId"], typeof candidates>();
    for (const candidate of candidates) {
      const protocol = candidate.track.assessmentProtocolId;
      const group = byProtocol.get(protocol) ?? [];
      group.push(candidate);
      byProtocol.set(protocol, group);
    }
    for (const [protocol, group] of byProtocol) {
      const pending = [...tracks.values()].filter(({ state }) => state.assessmentProtocolId === protocol)
        .reduce((sum, { state }) => sum + state.pendingPractice, 0);
      const proposed = group.reduce((sum, candidate) => sum + candidate.value, 0);
      if (proposed <= 0) continue;
      const available = Math.min(parameters.dailyPracticeCap, Math.max(0, parameters.pendingPracticeCap - pending));
      const factor = Math.min(1, available / proposed);
      for (const { track, value } of group) {
        const accepted = value * factor;
        if (accepted <= 0) continue;
        track.pendingPractice += accepted;
        if (!changedTracks.has(track.key)) track.lastChange = { localDate: date, reason: "practice_prediction" };
        changedTracks.add(track.key);
      }
    }
    for (const key of changedTracks) {
      const state = tracks.get(key)!.state;
      if (state.performanceBase !== null) state.history.push({ localDate: date, score: scoreOf(state) });
    }
  }
  const materials = firstMaterialUses(observations);
  const result = [...tracks.values()].map(({ state, days, episodes }): AbilityGrowthTrack => {
    const recent = state.recentEvidence.filter((day) => gap(day.localDate, input.throughDate) < parameters.freshnessDays);
    const recentHistory = state.history.findIndex(({ localDate }) => gap(localDate, input.throughDate) < 7);
    const boundary = recentHistory === -1 ? state.history.length - 1 : recentHistory - 1;
    const performanceHistory = state.performanceHistory ?? [];
    const recentPerformance = performanceHistory.findIndex(({ localDate }) => gap(localDate, input.throughDate) < 7);
    const performanceBoundary = recentPerformance === -1 ? performanceHistory.length - 1 : recentPerformance - 1;
    return {
      ...state, independentTaskCount: episodes.size, taskIds: [...episodes].sort(), observedDayCount: days.length,
      observedDates: days.map((day) => day.localDate),
      evidenceSpanDays: gap(days[0]!.localDate, state.lastPerformanceAt), recentEvidence: recent,
      evidenceStatus: state.performanceBase === null ? "insufficient" :
        established(state, input.throughDate, parameters) ? "established" : "forming",
      history: state.history.slice(Math.max(0, boundary)),
      weeklyEvidence: days.filter(({ localDate }) => gap(localDate, input.throughDate) < 14)
        .flatMap(day => summarizeAbilityWeeklyDay(day, materials)),
      performanceHistory: performanceHistory.slice(Math.max(0, performanceBoundary))
    };
  }).sort((a, b) => compareGrowthText(a.key, b.key));
  const displayScope = currentScope(input, result);
  const visible = displayScope ? result.filter(track => track.initializedAt !== null &&
    abilityGrowthScopeKey(track) === abilityGrowthScopeKey(displayScope)) : [];
  const displaySubdimension = visible.find(track => track.subdimension === input.displaySubdimension)?.subdimension ??
    visible.sort((a, b) => compareGrowthText(a.initializedAt!, b.initializedAt!) ||
      compareGrowthText(a.subdimension, b.subdimension))[0]?.subdimension ?? null;
  return {
    formatVersion: 1, abilityCode: input.abilityCode, modelVersion: abilityGrowthModelVersion,
    catalogVersion: abilityGrowthCatalogVersion, parameters, evidenceThrough, tracks: result,
    parameterProtocolId: input.assessmentProtocolId ?? null,
    pendingPractice: result.filter((track) => displayScope && track.assessmentProtocolId === displayScope.assessmentProtocolId)
      .reduce((sum, track) => sum + track.pendingPractice, 0), displayScope, displaySubdimension
  };
}

function established(track: AbilityGrowthTrack, asOfDate: string, parameters: AbilityGrowthParameters): boolean {
  const recent = track.recentEvidence.filter((day) => gap(day.localDate, asOfDate) < parameters.freshnessDays);
  if (recent.length < establishedCriteria.minimumDays) return false;
  return recent.reduce((sum, day) => sum + day.count, 0) >= establishedCriteria.minimumTasks &&
    gap(recent[0]!.localDate, recent.at(-1)!.localDate) >= establishedCriteria.minimumSpanDays &&
    recent.some((day) => day.directEvidence) && track.inconsistentDays < 2 &&
    new Set(recent.flatMap((day) => day.contexts).filter(knownAbilityTaskContext)).size >= establishedCriteria.minimumContexts &&
    Math.sqrt(abilityGrowthVarianceAt(track, asOfDate, parameters)!) <= establishedCriteria.maximumStandardDeviation;
}

function average(values: readonly number[]): number {
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

export function summarizeAbilityGrowth(
  state: AbilityGrowthState, asOfDate: string,
  requestedScope: (AbilityGrowthScope & { subdimension?: string }) | null = state.displayScope
) {
  const catalog = abilityCatalog[state.abilityCode];
  const displayScope = requestedScope ? scopeOf(requestedScope) : null;
  const selected = displayScope ? state.tracks.filter((track) =>
    abilityGrowthScopeKey(track) === abilityGrowthScopeKey(displayScope)) : [];
  const covered = catalog.subdimensions.flatMap((dimension) => {
    const track = selected.find(({ subdimension, performanceBase }) => subdimension === dimension.code && performanceBase !== null);
    return track ? [track] : [];
  });
  const overallScore = covered.length === catalog.subdimensions.length ? average(covered.map(scoreOf)) : null;
  const fixedSubdimension = requestedScope?.subdimension ?? (
    displayScope && state.displayScope && abilityGrowthScopeKey(displayScope) === abilityGrowthScopeKey(state.displayScope)
      ? state.displaySubdimension : null
  );
  const focus = covered.find(({ subdimension }) => subdimension === fixedSubdimension)
    ?? (requestedScope?.subdimension ? undefined : covered[0]);
  const displayedTrack = focus ? {
    label: getAbilitySubdimension(state.abilityCode, focus.subdimension)!.label,
    score: scoreOf(focus), performanceBase: focus.performanceBase!, pendingPractice: focus.pendingPractice,
    comparisonKey: focus.key, subdimension: focus.subdimension
  } : null;
  const contributing = overallScore !== null ? covered : focus ? [focus] : [];
  const evidenceTracks = contributing.length ? contributing : requestedScope?.subdimension
    ? selected.filter(track => track.subdimension === requestedScope.subdimension)
    : selected;
  let weeklyTracks = requestedScope?.subdimension && focus ? [focus] : contributing;
  let matchedWeeks = compareAbilityWeeks(weeklyTracks, asOfDate);
  // If broader evidence cannot be compared, keep a clearly labelled comparison
  // of the focused subdimension rather than implying ability-wide change.
  if (!matchedWeeks && focus && weeklyTracks.length > 1) {
    weeklyTracks = [focus];
    matchedWeeks = compareAbilityWeeks(weeklyTracks, asOfDate);
  }
  const weeklyComparison = matchedWeeks && { ...matchedWeeks, dimensions: weeklyTracks.map(({ subdimension }) =>
    getAbilitySubdimension(state.abilityCode, subdimension)!.label) };
  const coverageNote = focus?.assistance === "independent" && focus.assessmentProtocolId &&
    !focus.assessmentProtocolId.startsWith("legacy:") && displayedTrack
    ? describeTaskCoverage(displayedTrack.label, focus.weeklyEvidence ?? [], asOfDate) : "";
  const latestDates = (contributing.length ? contributing : evidenceTracks).map(({ lastPerformanceAt }) => lastPerformanceAt).sort();
  const evidenceStatus: "insufficient" | "forming" | "established" = !contributing.length
    ? "insufficient" : overallScore !== null && covered.every((track) => established(track, asOfDate, state.parameters))
      ? "established" : "forming";
  return {
    abilityCode: state.abilityCode, title: catalog.title, scale: "0_100" as const,
    overallScore, displayedTrack, evidenceStatus,
    performanceBase: overallScore !== null ? average(covered.map(track => track.performanceBase!)) :
      displayedTrack?.performanceBase ?? null,
    stale: contributing.some((track) => gap(track.lastPerformanceAt, asOfDate) >= state.parameters.freshnessDays),
    updating: false,
    coverage: {
      observed: covered.length, required: catalog.subdimensions.length,
      labels: covered.map(({ subdimension }) => getAbilitySubdimension(state.abilityCode, subdimension)!.label),
      missingLabels: catalog.subdimensions.filter(({ code }) => !covered.some(({ subdimension }) => subdimension === code))
        .map(({ label }) => label)
    },
    independentTaskCount: new Set(evidenceTracks.flatMap(({ taskIds }) => taskIds)).size,
    observedDayCount: new Set(evidenceTracks.flatMap(({ observedDates }) => observedDates)).size,
    lastPerformanceAt: latestDates.at(-1) ?? null,
    delta: {
      value: weeklyComparison?.delta ?? null,
      window: "7d" as const, comparable: weeklyComparison !== null
    },
    weeklyComparison,
    model: {
      code: abilityGrowthModelCode, version: state.modelVersion,
      validationLevel: abilityGrowthValidationLevel, calibrated: false as const
    },
    displayScope, lastChange: contributing
      .flatMap((track) => track.lastChange ? [track.lastChange] : [])
      .sort((a, b) => compareGrowthText(b.localDate, a.localDate) || compareGrowthText(a.reason, b.reason))[0] ?? null,
    pendingPractice: overallScore !== null ? average(covered.map(({ pendingPractice }) => pendingPractice)) :
      displayedTrack?.pendingPractice ?? 0,
    ...(coverageNote ? { taskCoverageNote: coverageNote } : {}),
    note: "在所覆盖任务、量规和辅助条件下，依据自然表现与有限练习预测得到的 0–100 表现估计。当前为未校准的工程估计，适用准确性仍待验证。"
  };
}
