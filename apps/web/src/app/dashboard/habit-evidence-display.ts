export type HabitEvidenceDisplay = {
  needsFeedback?: boolean;
  execution?: { completed: number; eligible: number };
  naturalInitiation?: { directRatingDays: number; inferredDays: number; evidenceDays: number };
  freshness?: { status: "unknown" | "historical" | "recent" };
};

type SearchableHabit = {
  title: string;
  action: string;
  cue: string | null;
  growth?: HabitEvidenceDisplay & { trigger?: string | null; minimumAction?: string | null } | null;
};

export function filterHabits<T extends SearchableHabit>(habits: readonly T[], query: string, feedbackOnly: boolean) {
  const needle = query.trim().toLowerCase();
  return habits.filter(habit => {
    if (feedbackOnly && habit.growth?.needsFeedback !== true) return false;
    return !needle || [habit.title, habit.cue, habit.action, habit.growth?.trigger, habit.growth?.minimumAction]
      .some(value => value?.toLowerCase().includes(needle));
  });
}

export function habitEvidenceSummary(growth: HabitEvidenceDisplay | null | undefined) {
  return {
    execution: growth?.execution ? `完成 ${growth.execution.completed} 次 / ${growth.execution.eligible} 次已记录机会` : "完成与机会证据待读取",
    initiation: (growth?.naturalInitiation && growth.naturalInitiation.evidenceDays > 0
      ? `自然启动：本人自评 ${growth.naturalInitiation.directRatingDays} 天 · 对话估计 ${growth.naturalInitiation.inferredDays} 天`
      : "自然启动未评估") + " · " + (growth?.freshness?.status === "recent" ? "近期有证据"
        : growth?.freshness?.status === "historical" ? "历史证据 · 待近期反馈" : "新鲜度未知")
  };
}
