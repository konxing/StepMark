export type GrowthClock = { timeZone?: string; timezoneOffsetMinutes?: number };

export const dateKey = (date: Date) => date.toISOString().slice(0, 10);

export function growthLocalDate(date: Date, clock: GrowthClock = {}) {
  if (clock.timeZone) {
    const parts = new Intl.DateTimeFormat("en-CA", { timeZone: clock.timeZone, year: "numeric", month: "2-digit", day: "2-digit" })
      .formatToParts(date);
    return ["year", "month", "day"].map((type) => parts.find((part) => part.type === type)?.value).join("-");
  }
  return dateKey(new Date(date.getTime() - (clock.timezoneOffsetMinutes ?? 0) * 60_000));
}
