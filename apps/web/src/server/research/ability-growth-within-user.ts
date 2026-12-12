import { abilityGrowthScopeKey, groupAbilityGrowthObservations, knownAbilityTaskContext, nextObservedForecast, replayAbilityGrowth,
  type AbilityCode, type AbilityGrowthObservation, type AbilityGrowthState } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import type { GrowthInputs } from "../ability-growth-input";
import { abilityGrowthComparisonPolicy } from "../ability-growth-replay-policy";
import { QUANT_MODELS } from "../quant-models";
import { ensureModelVersion } from "../quant-snapshots";
import { abilityPracticeParameterReason } from "../ability-assessment-protocol";
import { assessForecastAdmission, forecastErrorMetrics } from "./forecast-admission";
import { compareOnlineForecast, type OnlineTarget } from "./online-comparison";

const practiceGains = [0, 0.05, 0.10, 0.20] as const;
const minimumSpanDays = 56;
// One daily target at each end is needed to span the required number of days.
const comparisonTargetLimit = minimumSpanDays + 1;
function condition(row: AbilityGrowthObservation) {
  if (!knownAbilityTaskContext(row.taskContext) ||
      (row.referenceScope === "written_communication" && !row.weeklyTaskForm)) return null;
  return JSON.stringify([row.weeklyTaskForm ?? null, row.taskContext, row.evidenceTier]);
}

type Target = OnlineTarget & { day: string; availableAtMs: number; estimates: number[] };
// Without an exact observation instant, cut off at the earliest start of the local day.
const dayCutoff = (day: string) => Date.parse(day) - 14 * 3_600_000;

function errorMetrics(targets: Target[], predict: (target: Target) => number) {
  const errors = targets.map((target) => predict(target) - target.value);
  return forecastErrorMetrics(errors);
}

/** Forward-only comparison within one owner's fixed rubric and assistance range. */
export function assessWithinUserGrowth(abilityCode: AbilityCode, input: GrowthInputs, state: AbilityGrowthState,
  previousHoldoutThrough: string | null) {
  const track = state.tracks.find((candidate) => candidate.performanceBase !== null && state.displayScope &&
    candidate.subdimension === state.displaySubdimension &&
    abilityGrowthScopeKey(candidate) === abilityGrowthScopeKey(state.displayScope));
  const targets: Target[] = [];
  // The default comparison follows the latest observed condition, never the
  // one with the lowest loss. A mixed final day has no unique next task.
  const all = groupAbilityGrowthObservations(abilityCode, input.observations, input.throughDate)
    .filter(day => day.key === track?.key);
  const lastRows = all.at(-1)?.rows ?? [];
  const series = lastRows.length ? condition(lastRows[0]!) : null;
  // Resolve revisions and duplicate episodes before narrowing to a condition.
  // Otherwise a defeated record with the old task form could come back.
  const matched = series && lastRows.every(row => condition(row) === series)
    ? all.flatMap(day => day.rows.filter(row => condition(row) === series)) : [];
  const daily = groupAbilityGrowthObservations(abilityCode, matched, input.throughDate);
  const byObservation = new Map(input.observations.map((row) => [row.id, row]));
  if (track) for (const target of daily.filter((day) => day.key === track.key &&
    (previousHoldoutThrough === null || day.localDate > previousHoldoutThrough)).slice(-comparisonTargetLimit)) {
    const dates = target.rows.map((row) => byObservation.get(row.id)?.availableAtMs);
    if (!dates.every((date): date is number => typeof date === "number" && Number.isFinite(date))) continue;
    const cutoff = dayCutoff(target.localDate);
    const availableDate = new Date(Date.parse(target.localDate) - 86_400_000).toISOString().slice(0, 10);
    const episodes = new Set(target.rows.map(({ episodeKey }) => episodeKey));
    const tasks = new Set(target.rows.map(({ taskId }) => taskId));
    const known = input.observations.filter((row) => row.localDate < target.localDate &&
      row.availableAtMs !== null && row.availableAtMs < cutoff && !episodes.has(row.episodeKey) && !tasks.has(row.taskId));
    // Use the winners as of this cutoff. A task from another form is still
    // scored work, so removing it must not open a practice slot for it.
    const assessed = new Map<string, Set<string>>();
    const asOf = groupAbilityGrowthObservations(abilityCode, known, availableDate, assessed);
    for (const episode of assessed.get(track.key) ?? []) episodes.add(episode);
    const observations = asOf.flatMap(day => day.key !== track.key ? day.rows :
      day.rows.filter(row => condition(row) === series));
    const practices = input.practices.filter(row => row.localDate < target.localDate && row.availableAtMs < cutoff &&
      !episodes.has(row.episodeKey));
    const forecast = nextObservedForecast(groupAbilityGrowthObservations(abilityCode, observations, availableDate)
      .filter(day => day.key === track.key)
      .map(day => day.value));
    if (!forecast) continue;
    const predict = (practiceGain: number) => {
      const replay = replayAbilityGrowth({ abilityCode, observations, practices, throughDate: availableDate,
        assessmentProtocolId: track.assessmentProtocolId ?? "legacy:unattributed",
        parameters: { ...state.parameters, practiceGain } });
      const estimate = replay.tracks.find(({ key }) => key === track.key);
      return estimate?.performanceBase == null ? null : estimate.performanceBase + estimate.pendingPractice;
    };
    const estimates = practiceGains.map(predict);
    const currentIndex = practiceGains.findIndex((gain) => gain === state.parameters.practiceGain);
    const currentModel = currentIndex >= 0 ? estimates[currentIndex] ?? null : predict(state.parameters.practiceGain);
    if (currentModel !== null && estimates.every((estimate): estimate is number => estimate !== null)) {
      targets.push({ day: target.localDate, availableAtMs: Math.max(...dates), value: target.value,
        forecast, currentModel, estimates });
    }
  }
  const reserved = targets.slice(-8);
  const selectionCutoff = reserved[0] ? dayCutoff(reserved[0].day) : 0;
  const availableSelection = targets.slice(0, -8).filter(({ availableAtMs }) => availableAtMs < selectionCutoff);
  const eligible = [...availableSelection, ...reserved];
  const first = eligible[0]?.day ?? null;
  const last = targets.at(-1)?.day ?? null;
  const span = first && last ? (Date.parse(last) - Date.parse(first)) / 86_400_000 : 0;
  const practicePairs = eligible.filter(({ estimates }) => estimates[0] !== estimates[3]).length;
  const performanceReady = eligible.length >= 24 && span >= minimumSpanDays;
  const trainingPairs = availableSelection.filter(({ estimates }) => estimates[0] !== estimates[3]).length;
  const ready = performanceReady && trainingPairs >= 8;
  const train = ready ? availableSelection : [];
  const test = performanceReady ? reserved : [];
  const candidates = ready ? practiceGains.map((gain, index) => ({ gain, index,
    selection: errorMetrics(train, ({ estimates }) => estimates[index]!) })).sort((a, b) =>
      a.selection.mae - b.selection.mae || a.gain - b.gain) : [];
  const selected = candidates[0];
  const online = performanceReady && reserved.at(-1)?.day === daily.at(-1)?.localDate &&
    matched.every(row => Number.isFinite(byObservation.get(row.id)?.availableAtMs))
    ? compareOnlineForecast(reserved, nextObservedForecast(daily.map(day => day.value)),
      selected ? { practice: reserved.map(row => row.estimates[selected.index]! - row.value) } : {}) : null;
  const holdout = selected ? {
    lastComparable: errorMetrics(test, (target) => target.forecast.last),
    recentThreeMedian: errorMetrics(test, (target) => target.forecast.median),
    currentModel: errorMetrics(test, (target) => target.currentModel),
    // Retained for existing historical projections; identical to recentThreeMedian.
    legacyMedian: errorMetrics(test, (target) => target.forecast.median),
    noPractice: errorMetrics(test, ({ estimates }) => estimates[0]!),
    engineeringPrior: errorMetrics(test, ({ estimates }) => estimates[3]!),
    selected: errorMetrics(test, ({ estimates }) => estimates[selected.index]!)
  } : null;
  const admission = selected ? assessForecastAdmission(test.map((target) => target.estimates[selected.index]! - target.value), {
    lastComparable: test.map((target) => target.forecast.last - target.value),
    recentThreeMedian: test.map((target) => target.forecast.median - target.value),
    fixedSmoothing: test.map((target) => target.forecast.standard - target.value),
    currentModel: test.map((target) => target.currentModel - target.value),
    alternatePracticeModel: test.map((target) => target.estimates[selected.gain === 0 ? 3 : 0]! - target.value)
  }) : null;
  const supported = admission?.supported ?? false;
  return { mode: "within_user", targetScale: "0_100", comparisonKey: track?.key ?? null,
    evaluationStatus: "retrospective_forward_replay", productionFormulaChanged: false,
    assessmentProtocolId: track?.assessmentProtocolId ?? "legacy:unattributed",
    first, last, span, targetCount: eligible.length, practicePairs, trainingPairs, candidates, holdout, admission, online,
    matchedForm: lastRows[0]?.weeklyTaskForm ?? null, comparisonPolicy: abilityGrowthComparisonPolicy,
    selectionRule: { version: "practice-gain-training-mae-v1", practiceGains: [...practiceGains],
      tieBreak: "smaller_gain", holdoutRecords: 8, currentModelVersion: state.modelVersion,
      parameterSource: "current_growth_snapshot_not_historical_deployment_log", currentParameters: { ...state.parameters },
      minimumSpanDays, minimumTargetCount: 24, minimumPracticePairs: 8 },
    selectedGain: selected?.gain ?? null, supported, trainThrough: train.at(-1)?.day ?? null,
    testFrom: online || holdout ? test[0]!.day : null, testThrough: online || holdout ? test.at(-1)!.day : null } as const;
}

export async function saveWithinUserGrowthComparison(tx: Prisma.TransactionClient, input: {
  userId: string; subjectType: string; subjectId: string; candidateModelVersionId: string;
  comparison: ReturnType<typeof assessWithinUserGrowth>; inputRevisionHash: string;
}) {
  const { comparison, inputRevisionHash, ...identity } = input;
  // Skip empty reproductions; the read projection reports the sample as absent.
  if (!comparison.targetCount) return;
  const definition = QUANT_MODELS.find(({ code }) => code === "ability-behavior-evidence-v1")!;
  const baseline = await ensureModelVersion(tx, definition);
  await tx.modelValidationRun.create({ data: {
    ...identity, baselineModelVersionId: baseline.id,
    trainFrom: comparison.trainThrough && comparison.first ? new Date(comparison.first) : null,
    trainThrough: comparison.trainThrough ? new Date(comparison.trainThrough) : null,
    testFrom: comparison.testFrom ? new Date(comparison.testFrom) : null,
    testThrough: comparison.testThrough ? new Date(comparison.testThrough) : null,
    metrics: { ...comparison, inputRevisionHash } as Prisma.InputJsonValue,
    decision: comparison.holdout && !comparison.supported ? "REJECT" : "INCONCLUSIVE",
    reason: !comparison.holdout ? (comparison.online ? "performance_only_no_practice_fit" : "within_user_sample_insufficient") :
      comparison.supported ? "forward_improvement_requires_parameter_review" : "no_clear_forward_improvement"
  } });
  if (comparison.supported && comparison.selectedGain !== null) {
    await tx.personalModelParameter.create({ data: { userId: identity.userId, scopeType: "ability",
      scopeId: identity.subjectId, modelVersionId: identity.candidateModelVersionId, parameterKey: "practiceGain",
      value: comparison.selectedGain, status: "CANDIDATE", evidenceCount: comparison.targetCount,
      fittedThrough: comparison.trainThrough ? new Date(comparison.trainThrough) : null,
      reason: abilityPracticeParameterReason(comparison.assessmentProtocolId) } });
  }
}
