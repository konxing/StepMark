function localTimestamp(value) {
  if (typeof value !== "string" || !value) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const pad = (part) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/u.test(value)) return null;
  const date = new Date(value + "T00:00:00.000Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

function timestampLabel(value, label = "记录于") {
  const time = localTimestamp(value);
  return time ? `${label} ${time}（本地时间）` : label === "更正于" ? "更正时间未提供" : "记录时间未提供";
}

function eventOccurrenceLabel(event) {
  const key = event?.opportunityKey;
  const daily = /^daily:(\d{4}-\d{2}-\d{2})$/u.exec(key ?? "");
  const session = /^session:(\d{4}-\d{2}-\d{2}):(morning|afternoon|noon|evening|day)(?::([0-9零〇一二两三四五六七八九十百]+))?$/u.exec(key ?? "");
  const day = calendarDate(daily?.[1] ?? session?.[1]);
  if (!day) return "发生时间未明确";
  const period = { morning: "上午", afternoon: "下午", noon: "中午", evening: "晚上", day: "" }[session?.[2]] ?? "";
  return `发生于 ${day}${period ? " " + period : ""}${session?.[3] ? " 第" + session[3] + "次" : ""}`;
}

function reflectionOccurrenceLabel(reflection) {
  if (reflection.event) return eventOccurrenceLabel(reflection.event);
  if (reflection.timePrecision === "exact") {
    const time = localTimestamp(reflection.observedAt);
    if (time) return `发生于 ${time}（本地时间）`;
  }
  if (reflection.timePrecision === "day") {
    const day = calendarDate(reflection.observedLocalDate);
    if (day) return `发生于 ${day}`;
  }
  return "发生时间未明确";
}

module.exports = { timestampLabel, eventOccurrenceLabel, reflectionOccurrenceLabel };
