import { abilityGrowthParameters, abilityGrowthScopeKey, groupAbilityGrowthObservations, replayAbilityGrowth,
  type AbilityCode, type AbilityGrowthState } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import type { GrowthInputs } from "../ability-growth-input";
import { QUANT_MODELS } from "../quant-models";
import { ensureModelVersion } from "../quant-snapshots";
import { abilityPracticeParameterReason } from "../ability-assessment-protocol";

const practiceGains = [0, 0.05, 0.10, 0.20] as const;
const minimumSpanDays = 56;
// One daily target at each end is needed to span the required number of days.
const comparisonTargetLimit = minimumSpanDays + 1;
const median = (values: number[]) => {
  const ordered = [...values].sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return ordered.length % 2 ? ordered[middle]! : (ordered[middle - 1]! + ordered[middle]!) / 2;
};

type Target = { day: string; availableAtMs: number; value: number; median: number; estimates: number[] };
// Without an exact observation instant, cut off at the earliest start of the local day.
const dayCutoff = (day: string) => Date.parse(day) - 14 * 3_600_000;

function errorMetrics(targets: Target[], predict: (target: Target) => number) {
  const errors = targets.map((target) => predict(target) - target.value);
  const average = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
  return { mae: average(errors.map(Math.abs)), rmse: Math.sqrt(average(errors.map((error) => error ** 2))), bias: average(errors) };
}

/** Forward-only comparison within one owner's fixed rubric and assistance range. */
export function assessWithinUserGrowth(abilityCode: AbilityCode, input: GrowthInputs, state: AbilityGrowthState,
  previousHoldoutThrough: string | null) {
  const daily = groupAbilityGrowthObservations(abilityCode, input.observations, input.throughDate);
  const track = state.tracks.find((candidate) => candidate.performanceBase !== null && state.displayScope &&
    candidate.subdimension === state.displaySubdimension &&
    abilityGrowthScopeKey(candidate) === abilityGrowthScopeKey(state.displayScope));
  const targets: Target[] = [];
  const byObservation = new Map(input.observations.map((row) => [row.id, row]));
  if (track) for (const target of daily.filter((day) => day.key === track.key &&
    (previousHoldoutThrough === null || day.localDate > previousHoldoutThrough)).slice(-comparisonTargetLimit)) {
    const dates = target.rows.map((row) => byObservation.get(row.id)?.availableAtMs);
    if (!dates.every((date): date is number => typeof date === "number")) continue;
    const cutoff = dayCutoff(target.localDate);
    const availableDate = new Date(Date.parse(target.localDate) - 86_400_000).toISOString().slice(0, 10);
    const episodes = new Set(target.rows.map(({ episodeKey }) => episodeKey));
    const tasks = new Set(target.rows.map(({ taskId }) => taskId));
    const observations = input.observations.filter((row) => row.localDate < target.localDate &&
      row.availableAtMs !== null && row.availableAtMs < cutoff && !episodes.has(row.episodeKey) && !tasks.has(row.taskId));
    const practices = input.practices.filter((row) => row.localDate < target.localDate && row.availableAtMs < cutoff && !episodes.has(row.episodeKey));
    const recent = groupAbilityGrowthObservations(abilityCode, observations, availableDate).filter(({ key }) => key === track.key).slice(-3);
    if (recent.length === 0) continue;
    const estimates = practiceGains.map((practiceGain) => {
      const replay = replayAbilityGrowth({ abilityCode, observations, practices, throughDate: availableDate,
        assessmentProtocolId: track.assessmentProtocolId ?? "legacy:unattributed",
        parameters: { ...abilityGrowthParameters, practiceGain } });
      const estimate = replay.tracks.find(({ key }) => key === track.key);
      return estimate?.performanceBase == null ? null : estimate.performanceBase + estimate.pendingPractice;
    });
    if (estimates.every((estimate): estimate is number => estimate !== null)) {
      targets.push({ day: target.localDate, availableAtMs: Math.max(...dates), value: target.value,
        median: median(recent.map(({ value }) => value)), estimates });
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
  const ready = eligible.length >= 24 && span >= minimumSpanDays && practicePairs >= 8;
  const train = ready ? availableSelection : [];
  const test = ready ? reserved : [];
  const candidates = ready ? practiceGains.map((gain, index) => ({ gain, index,
    selection: errorMetrics(train, ({ estimates }) => estimates[index]!) })).sort((a, b) =>
      a.selection.mae - b.selection.mae || a.gain - b.gain) : [];
  const selected = candidates[0];
  const holdout = selected ? {
    legacyMedian: errorMetrics(test, (target) => target.median),
    noPractice: errorMetrics(test, ({ estimates }) => estimates[0]!),
    engineeringPrior: errorMetrics(test, ({ estimates }) => estimates[3]!),
    selected: errorMetrics(test, ({ estimates }) => estimates[selected.index]!)
  } : null;
  const comparator = selected?.gain === 0 ? holdout?.engineeringPrior : holdout?.noPractice;
  const supported = Boolean(holdout && comparator &&
    comparator.mae - holdout.selected.mae >= 0.05 && holdout.selected.rmse <= comparator.rmse &&
    Math.abs(holdout.selected.bias) <= Math.abs(comparator.bias));
  return { mode: "within_user", targetScale: "0_100", comparisonKey: track?.key ?? null,
    assessmentProtocolId: track?.assessmentProtocolId ?? "legacy:unattributed",
    first, last, span, targetCount: eligible.length, practicePairs, candidates, holdout,
    selectedGain: selected?.gain ?? null, supported, trainThrough: train.at(-1)?.day ?? null,
    testFrom: test[0]?.day ?? null, testThrough: test.at(-1)?.day ?? null } as const;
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
    reason: !comparison.holdout ? "within_user_sample_insufficient" :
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
