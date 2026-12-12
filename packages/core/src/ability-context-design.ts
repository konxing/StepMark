import { abilityGrowthDateIndex, knownAbilityTaskContext, type AbilityWeeklyTaskForm } from "./ability-growth-input.ts";
import type { AbilityWeeklyEvidenceDay } from "./ability-weekly-comparison.ts";

const forms = { short_answer: 1, multi_source_analysis: 2 } as const satisfies Record<AbilityWeeklyTaskForm, number>;
type Cell = Pick<AbilityWeeklyEvidenceDay, "taskForm" | "taskContext">;

/** Input is one comparable track AND evidence tier. For two forms, a context
 * containing both joins the two stars in the form-context incidence graph.
 * No matrix inverse, observed score or individual identifier is needed. */
export function formContextDesign(cells: readonly Cell[]) {
  const contexts = new Map<string, number>();
  let observedForms = 0;
  for (const { taskForm, taskContext } of cells) {
    if (!Object.hasOwn(forms, taskForm) || !knownAbilityTaskContext(taskContext)) continue;
    observedForms |= forms[taskForm];
    contexts.set(taskContext, (contexts.get(taskContext) ?? 0) | forms[taskForm]);
  }
  const masks = [...contexts.values()];
  const common = masks.filter(mask => mask === 3).length;
  const formCount = observedForms === 3 ? 2 : observedForms ? 1 : 0;
  const edges = contexts.size + common;
  // Each column is a form or a context. An incidence row has +1 and -1.
  const rank = contexts.size + formCount - (common ? 1 : formCount);
  return { formCount, contexts: contexts.size, common, edges, rank, cycles: edges - rank,
    missingForm: masks.includes(1) ? "multi_source_analysis" as const :
      masks.includes(2) ? "short_answer" as const : null };
}

const sources = { inspectable_artifact: "作品", objective_outcome: "客观结果", traceable_process: "过程记录" } as const satisfies Record<AbilityWeeklyEvidenceDay["evidenceTier"], string>;

/** Only describes coverage. A connected additive design cannot establish
 * exchangeability, prior exposure, successful transfer, or a weekly change. */
export function describeTaskCoverage(label: string, days: readonly AbilityWeeklyEvidenceDay[], asOfDate: string) {
  const today = abilityGrowthDateIndex(asOfDate);
  const recent = days.filter(day => {
    const age = today - abilityGrowthDateIndex(day.localDate);
    return age >= 0 && age < 14 && day.tasks > 0 && knownAbilityTaskContext(day.taskContext) &&
      Object.hasOwn(forms, day.taskForm);
  });
  // Keep the provenance in the description. Never join different evidence
  // tiers to manufacture a connection, even within the same task.
  for (const tier of ["objective_outcome", "inspectable_artifact", "traceable_process"] as const) {
    const sample = recent.filter(day => day.evidenceTier === tier);
    const design = formContextDesign(sample);
    if (design.formCount < 2 || design.contexts < 2) continue;
    const lead = `近两周「${label}」的${sources[tier]}中，`;
    if (!design.common) {
      return lead + "两种题型出现在不同情境，难以分开看。可以在做过短答的情境里，独立试一次同难度的多源材料分析。";
    }
    if (!design.cycles) {
      const next = design.missingForm === "short_answer" ? "短答题" : "多源材料分析";
      return lead + `只有一个情境记录了两种题型。可在另一个缺少${next}的情境里，独立试一次同难度的新题。`;
    }
    const key = (day: AbilityWeeklyEvidenceDay) => JSON.stringify([day.taskForm, day.taskContext]);
    const previous = new Set(sample.filter(day => today - abilityGrowthDateIndex(day.localDate) >= 7).map(key));
    const current = sample.filter(day => today - abilityGrowthDateIndex(day.localDate) < 7);
    if (previous.size && current.length && !current.some(day => previous.has(key(day)))) {
      return lead + "两周的题型与情境组合没有重合。可沿用上周的题型和情境，换一份同难度的新材料。";
    }
    return lead + `有 ${design.common} 个情境都记录了两种题型。要判断迁移，还需确认任务是否练过，以及你如何调整了原来的方法。`;
  }
  return "";
}
