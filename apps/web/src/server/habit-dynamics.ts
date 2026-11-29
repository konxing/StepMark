import { calculateHabitDynamics, wilsonInterval, type HabitDynamics } from "@stepmark/core";

export type HabitDynamicsEvent = {
  occurredAt: Date;
  eligible: boolean;
  completed: boolean;
  outcomeState: "DONE" | "MISSED" | "NO_CUE" | "UNKNOWN" | null;
  contextTag: string | null;
};

export type HabitDynamicsReflection = {
  createdAt: Date;
  occurredAt: Date | null;
  observedAt?: Date | null;
  timePrecision?: string;
  opportunityKey: string | null;
  initiationLevel: number | null;
  executionLevel: number | null;
  aiLevel?: number | null;
};

function outcomeState(row: HabitDynamicsEvent): "done" | "missed" | "no_cue" | "unknown" {
  if (row.outcomeState !== null) {
    return row.outcomeState.toLowerCase() as "done" | "missed" | "no_cue" | "unknown";
  }
  if (!row.eligible) return "no_cue";
  return row.completed ? "done" : "missed";
}

function localDate(opportunityKey: string | null): string | undefined {
  if (!opportunityKey?.startsWith("daily:")) return undefined;
  const value = opportunityKey.slice("daily:".length);
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value : undefined;
}

export function buildHabitDynamics(input: {
  nowMs: number;
  total: { eligible: number; completed: number };
  events: readonly HabitDynamicsEvent[];
  reflections: readonly HabitDynamicsReflection[];
}) {
  const dynamics = calculateHabitDynamics({
    nowMs: input.nowMs,
    opportunities: input.events.map((row) => ({
      atMs: row.occurredAt.getTime(),
      state: outcomeState(row),
      contextTag: row.contextTag ?? undefined
    })),
    ratings: input.reflections.flatMap((row) => {
      if (row.initiationLevel === null && row.executionLevel === null) return [];
      const observedAt = row.occurredAt ?? row.observedAt ?? null;
      if (
        !observedAt ||
        (!row.occurredAt && row.timePrecision !== "exact" && row.timePrecision !== "day")
      )
        return [];
      return [
        {
          atMs: observedAt.getTime(),
          localDate: localDate(row.opportunityKey) ?? observedAt.toISOString().slice(0, 10),
          initiation: row.initiationLevel as 0 | 1 | 2 | 3 | 4 | null,
          execution: row.executionLevel as 0 | 1 | 2 | 3 | 4 | null,
          source: "self_report" as const,
          confidence: 1
        }
      ];
    })
  });
  const interval = wilsonInterval(input.total.completed, input.total.eligible);
  const lifecycleLabels: Record<HabitDynamics["lifecycle"], string> = {
    insufficient_evidence: "证据不足",
    forming: "形成中",
    maintaining: "稳定维持",
    suspected_decline: "疑似衰退",
    declining: "已观察到衰退",
    recovering: "恢复中",
    unknown: "当前状态未知"
  };
  const formatRange = (range: [number, number] | null) => {
    if (!range) return "待记录";
    return range[0] === range[1] ? `${range[0]} / 4` : `${range[0]}–${range[1]} / 4`;
  };
  return {
    ...dynamics,
    display: {
      lifecycle: lifecycleLabels[dynamics.lifecycle],
      initiation: formatRange(dynamics.initiation.medianRange),
      execution: formatRange(dynamics.execution.medianRange)
    },
    stability: {
      ...dynamics.stability,
      eligible: input.total.eligible,
      completed: input.total.completed,
      rate: input.total.eligible === 0 ? null : input.total.completed / input.total.eligible,
      wilsonLow: interval?.low ?? null,
      wilsonHigh: interval?.high ?? null
    },
    history: { ...input.total }
  };
}
