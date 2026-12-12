const DAY = 86_400_000;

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
