import {
  abilityCatalog, abilityGrowthAssistance, abilityGrowthDifficulties, abilityGrowthRubricVersion,
  getAbilitySubdimension, type AbilityCode, type AbilityGrowthAssistance, type AbilityGrowthDifficulty
} from "./ability-catalog.ts";
import type { AbilityAnchor, AbilityEvidenceReviewStatus } from "./ability-evidence.ts";

export type AbilityGrowthScope = {
  /** Missing values are an explicitly unknown legacy series, never the active AI. */
  assessmentProtocolId?: string;
  rubricVersion: string;
  difficulty: AbilityGrowthDifficulty;
  assistance: AbilityGrowthAssistance;
  referenceScope: string;
};
export type AbilityGrowthTrackKey = AbilityGrowthScope & { subdimension: string };
export type AbilityWeeklyTaskForm = "short_answer" | "multi_source_analysis";
export type AbilityGrowthEvidenceTier = "inspectable_artifact" | "traceable_process" | "objective_outcome";
export type AbilityGrowthSupport = { sourceRef: string; excerpt: string; criterion: string };
export type AbilityGrowthForecastRecord = {
  episodeKey: string;
  issuedAt: string;
  resolvedAt: string;
  probability: number;
};
export type AbilityGrowthObservation = AbilityGrowthTrackKey & {
  id: string;
  episodeKey: string;
  taskId: string;
  localDate: string;
  level: AbilityAnchor["level"] | null;
  evidenceTier: AbilityGrowthEvidenceTier;
  reviewStatus: AbilityEvidenceReviewStatus;
  independentContribution: boolean;
  taskContext: string;
  weeklyTaskForm?: AbilityWeeklyTaskForm;
  /** An explicit source stimulus, independent of the answer and assessment IDs. */
  materialKey?: string;
  reportedRepeat?: true;
  revision?: number;
  supports?: readonly AbilityGrowthSupport[];
  forecastRecords?: readonly AbilityGrowthForecastRecord[];
};

export const abilityGrowthPracticeQuality = {
  none: 0,
  concrete: 0.25,
  feedback: 0.5,
  reviewed_revision: 1
} as const;
export type AbilityGrowthPractice = {
  episodeKey: string;
  availableAtMs?: number;
  localDate: string;
  habitId: string;
  dose: number;
  quality: keyof typeof abilityGrowthPracticeQuality;
  targets: readonly (AbilityGrowthTrackKey & { abilityCode: AbilityCode; weight: number })[];
};
export type AbilityGrowthDailyObservation = {
  key: string;
  localDate: string;
  comparison: AbilityGrowthTrackKey;
  value: number;
  rows: AbilityGrowthObservation[];
};

const dayMs = 86_400_000;
export function abilityGrowthDateIndex(date: string): number {
  const time = Date.parse(`${date}T00:00:00.000Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(time) &&
    new Date(time).toISOString().startsWith(`${date}T`)
    ? time / dayMs : NaN;
}

export function compareGrowthText(left: string, right: string): number {
  return left === right ? 0 : left < right ? -1 : 1;
}

/** Missing context is neither a separate context nor proof of a match. */
export function knownAbilityTaskContext(context: string): boolean {
  return Boolean(context?.trim()) && !/^(legacy|unknown)$/iu.test(context.trim());
}

export function abilityGrowthScopeKey(scope: AbilityGrowthScope): string {
  return JSON.stringify([scope.rubricVersion, scope.difficulty, scope.assistance, scope.referenceScope,
    scope.assessmentProtocolId ?? "legacy:unattributed"]);
}

export function abilityGrowthComparisonKey(key: AbilityGrowthTrackKey): string {
  return JSON.stringify([key.subdimension, key.rubricVersion, key.difficulty, key.assistance, key.referenceScope,
    key.assessmentProtocolId ?? "legacy:unattributed"]);
}

export function growthMedian(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2;
}

function trackComparison(abilityCode: AbilityCode, row: AbilityGrowthTrackKey): AbilityGrowthTrackKey | undefined {
  const dimension = getAbilitySubdimension(abilityCode, row.subdimension);
  if (!dimension || !row.rubricVersion || row.rubricVersion.startsWith("reported-action") ||
    !abilityGrowthAssistance.includes(row.assistance) || !abilityGrowthDifficulties.includes(row.difficulty)) return;
  const referenceScope = abilityCatalog[abilityCode].referenceScopes.some(({ code }) => code === row.referenceScope);
  if (!referenceScope && (row.referenceScope !== "legacy" || row.rubricVersion === abilityGrowthRubricVersion)) return;
  return {
    subdimension: dimension.code, rubricVersion: row.rubricVersion,
    assessmentProtocolId: row.assessmentProtocolId ?? "legacy:unattributed",
    difficulty: row.difficulty, assistance: row.assistance, referenceScope: row.referenceScope
  };
}

function qualifiesForecast(
  records: readonly AbilityGrowthForecastRecord[], localDate: string,
  requirement: NonNullable<NonNullable<ReturnType<typeof getAbilitySubdimension>>["forecastRequirement"]>
): boolean {
  const bands = [0, 0, 0];
  const episodes = new Map<string, { issuedAt: number; resolvedAt: number; probability: number }>();
  const through = (abilityGrowthDateIndex(localDate) + 1) * dayMs;
  for (const row of records) {
    const issuedAt = Date.parse(row.issuedAt);
    const resolvedAt = Date.parse(row.resolvedAt);
    if (!row.episodeKey || !Number.isFinite(issuedAt) ||
      !Number.isFinite(resolvedAt) || issuedAt >= resolvedAt || resolvedAt >= through ||
      !Number.isFinite(row.probability) || row.probability < 0 || row.probability > 1) continue;
    const previous = episodes.get(row.episodeKey);
    if (previous) {
      // The supplied level describes the whole batch. Without a revision
      // record we cannot choose which forecast was actually evaluated.
      if (previous.issuedAt !== issuedAt || previous.resolvedAt !== resolvedAt || previous.probability !== row.probability) return false;
      continue;
    }
    episodes.set(row.episodeKey, { issuedAt, resolvedAt, probability: row.probability });
    const band = Math.min(2, Math.floor(row.probability * 3));
    bands[band] = bands[band]! + 1;
  }
  return episodes.size >= requirement.minimumOutcomes &&
    bands.every((count) => count >= (requirement.minimumPerProbabilityBand ?? 0));
}

function evaluationPriority(row: AbilityGrowthObservation): number {
  if (row.reviewStatus === "system_verified" && row.evidenceTier === "objective_outcome") return 3;
  if (row.reviewStatus === "system_verified" || row.reviewStatus === "human_reviewed") return 2;
  if (row.reviewStatus === "ai_reviewed") return 1;
  return row.reviewStatus === "user_confirmed" && row.rubricVersion !== abilityGrowthRubricVersion ? 1 : 0;
}

function compareObservations(left: AbilityGrowthObservation, right: AbilityGrowthObservation): number {
  return evaluationPriority(right) - evaluationPriority(left) ||
    (right.revision ?? 0) - (left.revision ?? 0) || compareGrowthText(left.localDate, right.localDate) ||
    compareGrowthText(left.id, right.id);
}

function resolveWorkAssessments(rows: AbilityGrowthObservation[]) {
  // A correction can retain either identifier. Join all aliases before
  // selecting a winner, so a discarded revision cannot reappear under the other ID.
  const aliases = new Map<string, string>();
  const root = (key: string) => {
    while (aliases.has(key)) {
      const parent = aliases.get(key)!;
      const next = aliases.get(parent) ?? parent;
      aliases.set(key, next);
      key = next;
    }
    return key;
  };
  for (const row of rows) {
    const episode = root("episode:" + row.episodeKey);
    const task = root("task:" + row.taskId);
    if (episode !== task) aliases.set(episode, task);
  }
  const winners = new Map<string, AbilityGrowthObservation>();
  const disputed = new Set<string>();
  for (const row of rows.sort(compareObservations)) {
    const work = root("task:" + row.taskId);
    const winner = winners.get(work);
    if (!winner) {
      winners.set(work, row);
      continue;
    }
    if (evaluationPriority(winner) !== evaluationPriority(row) || (winner.revision ?? 0) !== (row.revision ?? 0)) continue;
    // Both the observation day and its evidence variance enter the score.
    // Neither can be resolved by the assessment ID, even if the grades agree.
    if (winner.level !== row.level || winner.localDate !== row.localDate || winner.evidenceTier !== row.evidenceTier) {
      disputed.add(work);
      continue;
    }
    // Retain the original citation and ID together. A duplicate without a
    // citation must not suppress the only inspectable trace at this rank.
    const source = !winner.supports?.length && row.supports?.length ? row : winner;
    const consensus = { ...source };
    // Keep the agreed performance, but only match on agreed conditions.
    if (winner.taskContext !== row.taskContext) consensus.taskContext = "unknown";
    if (winner.weeklyTaskForm !== row.weeklyTaskForm) delete consensus.weeklyTaskForm;
    if (winner.materialKey !== row.materialKey) delete consensus.materialKey;
    if (winner.reportedRepeat || row.reportedRepeat) consensus.reportedRepeat = true;
    winners.set(work, consensus);
  }
  return [...winners].flatMap(([work, row]) => disputed.has(work) ? [] : [row]);
}

export function groupAbilityGrowthObservations(
  abilityCode: AbilityCode, observations: readonly AbilityGrowthObservation[], throughDate: string,
  reservedEpisodes?: Map<string, Set<string>>
): AbilityGrowthDailyObservation[] {
  const groups = new Map<string, { comparison: AbilityGrowthTrackKey; rows: AbilityGrowthObservation[] }>();
  for (const row of observations) {
    if (!row.id || !row.episodeKey || !row.taskId || !row.independentContribution || !evaluationPriority(row) ||
      row.level === null || !Number.isInteger(row.level) || row.level < 0 || row.level > 4 ||
      !Number.isFinite(abilityGrowthDateIndex(row.localDate)) || row.localDate > throughDate) continue;
    const comparison = trackComparison(abilityCode, row);
    if (!comparison) continue;
    const requirement = getAbilitySubdimension(abilityCode, row.subdimension)?.forecastRequirement;
    if (requirement && (row.reviewStatus !== "system_verified" || row.evidenceTier !== "objective_outcome" ||
      !qualifiesForecast(row.forecastRecords ?? [], row.localDate, requirement))) continue;
    const key = abilityGrowthComparisonKey(comparison);
    const group = groups.get(key) ?? { comparison, rows: [] };
    group.rows.push(row);
    groups.set(key, group);
  }
  const result: AbilityGrowthDailyObservation[] = [];
  for (const [key, { comparison, rows }] of groups) {
    // A dispute or superseded ID must not convert assessed work into practice.
    reservedEpisodes?.set(key, new Set(rows.map(row => row.episodeKey)));
    const daily = new Map<string, AbilityGrowthObservation[]>();
    const episodeKeys = new Set<string>();
    for (const row of resolveWorkAssessments(rows)) {
      const episodes = row.forecastRecords?.map(({ episodeKey }) => episodeKey) ?? [];
      if (episodeKeys.has(row.episodeKey) || episodes.some((episode) => episodeKeys.has(episode)))
        continue;
      const dateRows = daily.get(row.localDate) ?? [];
      dateRows.push(row);
      daily.set(row.localDate, dateRows);
      episodeKeys.add(row.episodeKey);
      for (const episode of episodes) episodeKeys.add(episode);
    }
    for (const [localDate, rows] of daily) {
      result.push({ key, localDate, comparison, value: growthMedian(rows.map((row) => 25 * row.level!)), rows });
    }
  }
  return result.sort((a, b) => compareGrowthText(a.localDate, b.localDate) || compareGrowthText(a.key, b.key));
}

export type AbilityGrowthPracticeDose = {
  key: string;
  episodeKey: string;
  localDate: string;
  habitId: string;
  dose: number;
};

export function groupAbilityGrowthPractices(
  abilityCode: AbilityCode, practices: readonly AbilityGrowthPractice[], throughDate: string
): AbilityGrowthPracticeDose[] {
  type Target = { key: string; protocolId: string; availableAtMs: number; ambiguous: boolean;
    abilityCode: AbilityCode; habitId: string; weight: number; effective: number };
  const episodes = new Map<string, { date: string; targets: Map<string, Target> }>();
  const availableAt = (row: AbilityGrowthPractice) => Number.isFinite(row.availableAtMs) ? row.availableAtMs! : Infinity;
  // Establish the original protocol before selecting the best description of
  // its physical practice, independent of database/input order.
  const ordered = [...practices].sort((left, right) => {
    const a = availableAt(left), b = availableAt(right);
    return a === b ? 0 : a < b ? -1 : 1;
  });
  for (const row of ordered) {
    const quality = abilityGrowthPracticeQuality[row.quality];
    if (!row.episodeKey || !row.habitId || !Number.isFinite(abilityGrowthDateIndex(row.localDate)) ||
      row.localDate > throughDate || !Number.isFinite(row.dose) || row.dose <= 0 || !(quality > 0)) continue;
    const episode = episodes.get(row.episodeKey) ?? { date: row.localDate, targets: new Map<string, Target>() };
    // A repeat on a different reporting date cannot establish a second practice session.
    if (row.localDate > episode.date) continue;
    if (row.localDate < episode.date) {
      episode.date = row.localDate;
      episode.targets.clear();
    }
    for (const target of row.targets) {
      const comparison = trackComparison(target.abilityCode, target);
      if (!comparison || !Number.isFinite(target.weight) || target.weight <= 0) continue;
      const key = abilityGrowthComparisonKey(comparison);
      const { assessmentProtocolId: _protocol, ...physicalTarget } = comparison;
      const targetId = `${target.abilityCode}:${abilityGrowthComparisonKey(physicalTarget)}`;
      const existing = episode.targets.get(targetId);
      const weight = Math.min(1, target.weight);
      const effective = weight * Math.min(1, row.dose) * quality;
      const availableAtMs = availableAt(row);
      const protocolId = comparison.assessmentProtocolId ?? "legacy:unattributed";
      if (existing && existing.protocolId !== protocolId) {
        if (availableAtMs === existing.availableAtMs) existing.ambiguous = true;
        continue;
      }
      // Equal doses may come from different quality/weight combinations.
      // Keep the larger denominator so a duplicate cannot inflate the dose
      // allocated to every other target of the same physical exercise.
      if (!existing || effective > existing.effective ||
        (effective === existing.effective && (weight > existing.weight ||
          (weight === existing.weight && compareGrowthText(row.habitId, existing.habitId) < 0)))) {
        episode.targets.set(targetId, { key, protocolId, availableAtMs: existing?.availableAtMs ?? availableAtMs,
          ambiguous: existing?.ambiguous ?? false,
          abilityCode: target.abilityCode, habitId: row.habitId, weight, effective });
      }
    }
    episodes.set(row.episodeKey, episode);
  }
  const result: AbilityGrowthPracticeDose[] = [];
  for (const [episodeKey, episode] of episodes) {
    const entries = [...episode.targets.entries()].filter(([, target]) => !target.ambiguous).sort(([a], [b]) => compareGrowthText(a, b));
    const weightTotal = entries.reduce((sum, [, target]) => sum + target.weight, 0);
    for (const [, target] of entries) {
      if (target.abilityCode === abilityCode) {
        result.push({
          key: target.key, episodeKey, habitId: target.habitId, localDate: episode.date,
          dose: target.effective / Math.max(1, weightTotal)
        });
      }
    }
  }
  return result.sort((a, b) => compareGrowthText(a.localDate, b.localDate) || compareGrowthText(a.key, b.key) ||
    compareGrowthText(a.episodeKey, b.episodeKey));
}
