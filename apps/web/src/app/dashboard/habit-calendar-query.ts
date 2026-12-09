/** Used only on reads of execution windows; never stamps an old record. */
export function withHabitCalendar(path: string) {
  const query = new URLSearchParams({ timezoneOffsetMinutes: String(-new Date().getTimezoneOffset()) });
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (timeZone) query.set("timeZone", timeZone);
  return path + "?" + query.toString();
}
