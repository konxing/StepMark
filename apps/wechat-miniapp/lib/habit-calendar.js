function withHabitCalendar(path) {
  const params = ["timezoneOffsetMinutes=" + String(-new Date().getTimezoneOffset())];
  try {
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (timeZone) params.push("timeZone=" + encodeURIComponent(timeZone));
  } catch { /* A numeric offset works on older devices. */ }
  return path + "?" + params.join("&");
}

module.exports = { withHabitCalendar };
