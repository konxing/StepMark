import { abilityGrowthDateIndex, growthMedian, knownAbilityTaskContext,
  type AbilityGrowthDailyObservation, type AbilityWeeklyTaskForm } from "./ability-growth-input.ts";

export const weeklyTaskFormLabels = {
  short_answer: "短答题",
  multi_source_analysis: "多源材料分析"
} as const satisfies Record<AbilityWeeklyTaskForm, string>;

type MaterialAttempt = { episodeKey: string; use: "newIndependent" | "repeated" | "known" };
type FirstUse = { date: string; episodeKey: string | null };

// All resolved observations, including older assisted work, in local-date order.
// Several first attempts on one day have no reliable order.
export function firstMaterialUses(days: readonly AbilityGrowthDailyObservation[]) {
  const first = new Map<string, FirstUse>();
  for (const { rows, localDate } of days) for (const { materialKey, episodeKey } of rows) {
    if (!materialKey) continue;
    const seen = first.get(materialKey);
    if (!seen) first.set(materialKey, { date: localDate, episodeKey });
    else if (seen.date === localDate && seen.episodeKey !== episodeKey) seen.episodeKey = null;
  }
  return first;
}

export type AbilityWeeklyEvidenceDay = {
  localDate: string;
  taskForm: AbilityWeeklyTaskForm;
  taskContext: string;
  evidenceTier: AbilityGrowthDailyObservation["rows"][number]["evidenceTier"];
  tasks: number;
  materialAttempts?: MaterialAttempt[];
  score: number;
};

/** Only explicit task forms in the original task description qualify. A broad
 * AI task context or the length of a submitted answer is not a task form. */
export function identifyWrittenWeeklyTaskForm(action: string): AbilityWeeklyTaskForm | undefined {
  const clause = action.split(/[。；;！？!?\r\n，,]/u, 1)[0]!.trimStart();
  const description = clause.replace(/^(?:我)?(?:今天|昨天|刚才|本周)?(?:我)?(?:独立)?(?:又|重新|重)?(?:完成了?|做了?|练习了?|回答了?|写了?)?\s*(?:一道|一份|一篇|一项)?\s*/u, "");
  const short = /^(?:短答题|简答题)(?=$|[\s：:（(、]|练习)/u.test(description);
  const multi = /^(?:多源材料分析|多份材料综合分析|多材料综合分析)(?=$|[\s：:（(、]|任务|练习|报告|题)/u.test(description);
  // An explicitly mixed or comparative description is not a known form.
  if (short && !/多源|多份材料|多材料|综合分析/u.test(action)) return "short_answer";
  if (multi && !/短答题|简答题/u.test(action)) return "multi_source_analysis";
  return undefined;
}

export function summarizeAbilityWeeklyDay(day: AbilityGrowthDailyObservation, first: ReadonlyMap<string, FirstUse>): AbilityWeeklyEvidenceDay[] {
  const groups = new Map<string, { taskForm: AbilityWeeklyTaskForm; taskContext: string;
    evidenceTier: AbilityWeeklyEvidenceDay["evidenceTier"]; scores: number[]; materialAttempts: MaterialAttempt[] }>();
  for (const row of day.rows) {
    if (!row.weeklyTaskForm || !Object.hasOwn(weeklyTaskFormLabels, row.weeklyTaskForm) ||
      !knownAbilityTaskContext(row.taskContext) || row.level === null) continue;
    const key = JSON.stringify([row.weeklyTaskForm, row.taskContext, row.evidenceTier]);
    const group = groups.get(key) ?? { taskForm: row.weeklyTaskForm, taskContext: row.taskContext,
      evidenceTier: row.evidenceTier, scores: [], materialAttempts: [] };
    group.scores.push(row.level * 25);
    const seen = row.materialKey && first.get(row.materialKey);
    if (seen) {
      const independent = row.assistance === "independent" && row.assessmentProtocolId && !row.assessmentProtocolId.startsWith("legacy:");
      group.materialAttempts.push({ episodeKey: row.episodeKey, use: seen.date < day.localDate ? "repeated" :
        independent && !row.reportedRepeat && seen.episodeKey === row.episodeKey ? "newIndependent" : "known" });
    }
    groups.set(key, group);
  }
  return [...groups.values()].map(({ scores, ...group }) =>
    ({ ...group, localDate: day.localDate, tasks: scores.length, score: growthMedian(scores) }));
}

const mean = (values: number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
const minimumTasksPerWeek = 3;
const minimumDaysPerWeek = 2;

export function compareAbilityWeeks(tracks: readonly { weeklyEvidence?: readonly AbilityWeeklyEvidenceDay[] }[], asOfDate: string) {
  const today = abilityGrowthDateIndex(asOfDate);
  const forms = new Set<AbilityWeeklyTaskForm>();
  const newIndependent = new Set<string>();
  const repeated = new Set<string>();
  const scores = tracks.map(({ weeklyEvidence }) => {
    const groups = new Map<string, { form: AbilityWeeklyTaskForm; recent: AbilityWeeklyEvidenceDay[]; prior: AbilityWeeklyEvidenceDay[] }>();
    for (const day of weeklyEvidence ?? []) {
      const age = today - abilityGrowthDateIndex(day.localDate);
      if (!(age >= 0 && age < 14) || !Object.hasOwn(weeklyTaskFormLabels, day.taskForm) ||
        !knownAbilityTaskContext(day.taskContext)) continue;
      const key = JSON.stringify([day.taskForm, day.taskContext, day.evidenceTier]);
      const group = groups.get(key) ?? { form: day.taskForm, recent: [], prior: [] };
      (age < 7 ? group.recent : group.prior).push(day);
      groups.set(key, group);
    }
    const enough = (days: AbilityWeeklyEvidenceDay[]) => new Set(days.map((day) => day.localDate)).size >= minimumDaysPerWeek &&
      days.reduce((sum, day) => sum + day.tasks, 0) >= minimumTasksPerWeek;
    const common = [...groups.values()].filter(({ recent, prior }) => enough(recent) && enough(prior));
    if (!common.length) return null;
    const byForm = new Map<AbilityWeeklyTaskForm, { recent: number; prior: number }[]>();
    for (const { form, recent, prior } of common) {
      forms.add(form);
      const knownPrior = prior.every(day => day.materialAttempts?.length === day.tasks);
      for (const day of recent) for (const attempt of day.materialAttempts ?? []) {
        if (attempt.use === "repeated") repeated.add(attempt.episodeKey);
        if (knownPrior && attempt.use === "newIndependent") newIndependent.add(attempt.episodeKey);
      }
      const parts = byForm.get(form) ?? [];
      parts.push({ recent: growthMedian(recent.map(({ score }) => score)), prior: growthMedian(prior.map(({ score }) => score)) });
      byForm.set(form, parts);
    }
    // Fixed weights in both periods: first by form, then by contributing
    // ability subdimension. The newer period's task mix assigns no weights.
    const summaries = [...byForm.values()];
    return { recent: mean(summaries.map((parts) => mean(parts.map(({ recent }) => recent)))),
      prior: mean(summaries.map((parts) => mean(parts.map(({ prior }) => prior)))) };
  });
  if (!scores.length || scores.some((score) => score === null)) return null;
  const common = scores.flatMap((score) => score ? [score] : []);
  const prior = mean(common.map((score) => score.prior));
  const recent = mean(common.map((score) => score.recent));
  return { delta: recent - prior, taskForms: [...forms].sort().map((form) => weeklyTaskFormLabels[form]),
    ...(newIndependent.size || repeated.size ? { materials: { newIndependent: newIndependent.size, repeated: repeated.size } } : {}),
    trend: [{ date: new Date((today - 7) * 86_400_000).toISOString().slice(0, 10), score: prior }, { date: asOfDate, score: recent }] };
}
