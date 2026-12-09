const timestampFormatter = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
});

/** Persisted write/correction timestamps are displayed in the current device's timezone. */
export function formatHabitTimestamp(value: string | null | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? timestampFormatter.format(date) : null;
}

function localDay(value: string | null | undefined): string | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

/** The event key preserves a stated local day/session; occurredAt may only be an anchor. */
export function habitOccurrenceTime(opportunityKey: string | null | undefined): string | null {
  const daily = /^daily:(\d{4}-\d{2}-\d{2})$/u.exec(opportunityKey ?? "");
  if (daily) return localDay(daily[1]);
  const session = /^session:(\d{4}-\d{2}-\d{2}):(morning|afternoon|evening|noon|day)(?::([0-9零〇一二两三四五六七八九十百]+))?$/u.exec(opportunityKey ?? "");
  const day = localDay(session?.[1]);
  if (!day) return null;
  const periods: Record<string, string> = {
    morning: "上午", afternoon: "下午", evening: "晚上", noon: "中午", day: ""
  };
  const period = periods[session?.[2] ?? "day"] ?? "";
  const ordinal = session?.[3];
  return [day, period, ordinal ? `第${ordinal}次` : ""].filter(Boolean).join(" ");
}

type ReflectionTime = {
  event?: { opportunityKey: string; occurredAt: string } | null;
  timePrecision?: string | null;
  observedAt?: string | null;
  observedLocalDate?: string | null;
};

export function reflectionOccurrenceTime(reflection: ReflectionTime): string | null {
  if (reflection.event) return habitOccurrenceTime(reflection.event.opportunityKey);
  if (reflection.timePrecision === "exact") return formatHabitTimestamp(reflection.observedAt);
  if (reflection.timePrecision === "day") return localDay(reflection.observedLocalDate);
  return null;
}
