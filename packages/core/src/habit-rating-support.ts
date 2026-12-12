const DAY = 86_400_000;

type DatedRating = { atMs: number; localDate?: string | undefined };

export function habitRatingDateKey(row: DatedRating): string {
  if (row.localDate === undefined) return new Date(row.atMs).toISOString().slice(0, 10);
  const date = new Date(row.localDate + "T00:00:00.000Z");
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(row.localDate) || !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== row.localDate) throw new RangeError("invalid local evidence date");
  return row.localDate;
}

/** Newest first. Resolve each dimension separately. A direct report outranks
 * an inference, even if it arrived earlier. Conflicting top-ranked ratings
 * leave the day unresolved until clarified, without reviving an AI estimate. */
export function selectHabitRatingDays<T extends DatedRating & {
  source: "self_report" | "chat_coded" | "ai_interpretation";
}>(rows: readonly T[], levelOf: (row: T) => number | null): { dateKey: string; rating: T }[] {
  const days = new Map<string, { rating: T; level: number; conflict: boolean }>();
  for (const row of rows) {
    if (row.source === "ai_interpretation") continue;
    const level = levelOf(row);
    if (level === null) continue;
    const dateKey = habitRatingDateKey(row);
    const prior = days.get(dateKey);
    if (!prior || (prior.rating.source === "chat_coded" && row.source === "self_report") ||
        (prior.rating.source === row.source && row.atMs > prior.rating.atMs)) {
      days.set(dateKey, { rating: row, level, conflict: false });
    } else if (prior.rating.source === row.source && row.atMs === prior.rating.atMs && prior.level !== level) {
      prior.conflict = true;
    }
  }
  return [...days].flatMap(([dateKey, day]) => day.conflict ? [] : [{ dateKey, rating: day.rating }])
    .sort((a, b) => b.rating.atMs - a.rating.atMs || b.dateKey.localeCompare(a.dateKey));
}

export const HABIT_RATING_SAMPLE_DAYS = 12;
export const MINIMUM_STABILITY_SPAN_DAYS = 14;
export const MAINTENANCE_REVIEW_INTERVAL_DAYS = 28;
export const MAXIMUM_REVIEW_JITTER_DAYS = 2;
// Following the longest suggested review interval must not sever the history.
const MAXIMUM_STABILITY_GAP_DAYS = MAINTENANCE_REVIEW_INTERVAL_DAYS + MAXIMUM_REVIEW_JITTER_DAYS;

/** Call after selecting one eligible rating per local date, before limiting the
 * scoring sample. Only the latest continuous cluster can support maintenance. */
export function habitStabilitySupport(
  ratings: readonly { dateKey: string; atMs: number; weight?: number }[]
) {
  const days = ratings.map(({ dateKey, atMs, weight }) => ({
    day: Date.parse(dateKey + "T00:00:00.000Z") / DAY, atMs, weight: weight ?? 1
  })).sort((a, b) => b.day - a.day);
  const first = days[0];
  if (!first) return { stabilityDays: 0, span: 0 };
  let prior = first;
  let stabilityDays = 0;
  for (const entry of days) {
    const calendarGap = prior.day - entry.day;
    const elapsedGap = prior.atMs - entry.atMs;
    // A 30-day review can cross 31 local dates during a clock change. Allow
    // the rest of that review date only before 31 full days have elapsed.
    const withinCalendarDayAllowance = calendarGap === MAXIMUM_STABILITY_GAP_DAYS + 1 &&
      elapsedGap > 0 && elapsedGap < (MAXIMUM_STABILITY_GAP_DAYS + 1) * DAY;
    if (calendarGap > MAXIMUM_STABILITY_GAP_DAYS && !withinCalendarDayAllowance) break;
    prior = entry;
    stabilityDays += entry.weight;
  }
  return { stabilityDays, span: first.day - prior.day };
}
