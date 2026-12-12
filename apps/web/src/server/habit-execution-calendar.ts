/** Comparison dates are in the viewing clock; recorded event days remain authoritative. */
export type HabitExecutionClock = { timeZone?: string | null | undefined; timezoneOffsetMinutes?: number | null | undefined };

const dayMs = 86_400_000;
const isoDay = (date: Date) => date.toISOString().slice(0, 10);

export function habitExecutionCalendar(nowMs: number, clock: HabitExecutionClock = {}) {
  const offset = clock.timezoneOffsetMinutes;
  let localDay = (ms: number) => isoDay(new Date(ms +
    (typeof offset === "number" && Number.isInteger(offset) && Math.abs(offset) <= 840 ? offset : 0) * 60_000));
  if (clock.timeZone && clock.timeZone.length <= 80) {
    try {
      const format = new Intl.DateTimeFormat("en-CA", { timeZone: clock.timeZone,
        year: "numeric", month: "2-digit", day: "2-digit" });
      localDay = (ms: number) => {
        const parts = format.formatToParts(new Date(ms));
        return ["year", "month", "day"].map(type => parts.find(part => part.type === type)!.value).join("-");
      };
    } catch { /* Older clients may only have a numeric UTC offset. */ }
  }

  const today = localDay(nowMs);
  const noonUtc = Date.parse(today + "T12:00:00Z");
  const recentStart = isoDay(new Date(noonUtc - 6 * dayMs));
  const previousStart = isoDay(new Date(noonUtc - 13 * dayMs));
  // Instant boundaries for legacy rows without a recorded civil date.
  // Compute each midnight separately, not by subtracting 7×24h across DST.
  function firstInstant(day: string) {
    const utc = Date.parse(day + "T00:00:00Z");
    let low = utc - 2 * dayMs;
    let high = utc + 2 * dayMs;
    while (high - low > 1) {
      const mid = Math.floor((high + low) / 2);
      if (localDay(mid) < day) low = mid;
      else high = mid;
    }
    return new Date(high);
  }

  return { today, recentStart, previousStart, todayInstant: firstInstant(today),
    recentInstant: firstInstant(recentStart), previousInstant: firstInstant(previousStart) };
}

export function habitExecutionClockFromQuery(query: URLSearchParams): HabitExecutionClock {
  const offset = query.get("timezoneOffsetMinutes");
  return { timeZone: query.get("timeZone"),
    timezoneOffsetMinutes: offset !== null && /^-?\d{1,3}$/u.test(offset) ? Number(offset) : null };
}
