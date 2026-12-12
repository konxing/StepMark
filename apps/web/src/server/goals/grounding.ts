/** Read the number together with its verb and unit, so an unrelated number
 * elsewhere in a message cannot authorize an amount. */
const amount = /(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)/u;
const absolute =
  /(?:[看读学做写练]到|完成到|到达|(?:累计|总共|一共|总计|合计)(?:完成|阅读|[看读学做练写背])?)了?\s*第?\s*$/u;
const delta =
  /(?:(?:又|再|新增|额外|多)(?:阅读|完成|[看读学做练写背])?|(?:阅读|完成|[看读学做练写背])了)了?\s*$/u;
const chineseDigits = "零一二三四五六七八九";

function parseAmount(text: string): number {
  if (/^\d/u.test(text)) return Number(text);
  const normalized = text.replace(/两/gu, "二").replace(/〇/gu, "零");
  if (![..."十百千万"].some((unit) => normalized.includes(unit))) {
    return Number([...normalized].map((char) => chineseDigits.indexOf(char)).join(""));
  }
  let total = 0;
  let section = 0;
  let digit = 0;
  for (const char of normalized) {
    if (char === "万") {
      total += (section + digit) * 10000;
      section = 0;
      digit = 0;
    } else if (char === "千" || char === "百" || char === "十") {
      section += (digit || 1) * { 千: 1000, 百: 100, 十: 10 }[char];
      digit = 0;
    } else digit = chineseDigits.indexOf(char);
  }
  return total + section + digit;
}

// Open goals have no configured unit. Recover one only from the observation
// itself, never from the goal title, an adjacent amount or a model guess.
const reportedUnit = /^(分钟|秒钟|小时|公里|千米|厘米|千克|公斤|千字|页|章|篇|本|字|次|题|组|节|课|个|步|米|秒|分|天)(?=$|[\s，,。！？!?；;、]|了(?:$|[\s，,。！？!?；;]))/u;
export function reportedGoalUnit(quote: string, value: number): string | null {
  const units = [...quote.matchAll(new RegExp(amount.source, "gu"))].flatMap(match => {
    if (parseAmount(match[0]) !== value) return [];
    const unit = reportedUnit.exec(quote.slice(match.index + match[0].length).trimStart())?.[1];
    return unit ? [unit] : [];
  });
  return units.length === 1 ? units[0]! : null;
}

/** A bare continuation can only narrow an existing receipt. Keep the whole
 * sentence so a change of subject, a refusal or a question cannot be cut off. */
const continuation = new RegExp(
  "^(?:我)?(?:(?:今天|今日|今早|今晚|昨天|昨日|昨晚|刚才)[，,]?\\s*)?(?:我)?(?:又|继续)(阅读|读|看|写|练|背|做)了\\s*" +
  amount.source + "\\s*([^\\s，,。！？!?；;]{1,3})[。！!]?$", "u");
export function continuedGoalAmount(text: string) {
  const match = continuation.exec(text.trim());
  if (!match) return;
  const value = parseAmount(match[2]!);
  if (reportedGoalUnit(text.trim(), value) !== match[3]) return;
  return { verb: match[1] === "阅读" ? "读" : match[1]!, unit: match[3]! };
}

export function groundedAmount(
  quote: string,
  value: number,
  kind: "absolute" | "delta",
  unit?: string | null,
  before = "",
  after = ""
): boolean {
  for (const match of quote.matchAll(new RegExp(amount.source, "gu"))) {
    if (parseAmount(match[0]) !== value) continue;
    const prefix = quote.slice(0, match.index);
    const suffix = quote.slice(match.index + match[0].length).trimStart();
    if (!suffix && /^(?:\d|\.\d)/u.test(after)) continue;
    if (unit) {
      if (!suffix.startsWith(unit)) continue;
      const observed = reportedUnit.exec(suffix + after)?.[1];
      if (observed && observed !== unit) continue;
    }
    // "累计读了" and "读了" have the same suffix. The model may quote only
    // that suffix, so keep the original clause when interpreting the verb.
    if (absolute.test(before + prefix) ? kind === "absolute" : kind === "delta" && delta.test(prefix)) return true;
  }
  return false;
}

export function mentionsGoalCorrection(text: string): boolean {
  return /更正|纠正|说错|记错|改正|实际(?:上)?是|其实是|改为|改成/u.test(text);
}

export function mentionsPreviousEntry(text: string): boolean {
  return /上次|上一条|上条|刚才|最近一次/u.test(text);
}

/** Separate the old reference from the replacement before matching either
 * number. "上次其实是12页" identifies the last row, not any older 12-page row. */
export function correctedAmount(text: string, quote: string, value: number, kind: "absolute" | "delta", unit?: string | null) {
  const marker = /实际(?:上)?是|其实是|应为|应该是|改为|改成|更正为|而是/u.exec(text);
  const reference = marker ? text.slice(0, marker.index) : text;
  const latest = mentionsPreviousEntry(reference);
  const oldValues = marker ? [...reference.matchAll(new RegExp(
    "(?:原来|之前|上次|不是|误记|记成|说成|上一条|上条|刚才|最近一次)[^，。；,;]{0,12}?" + amount.source, "gu"
  ))].map(match => parseAmount(match[1]!)) : [];
  if (oldValues.length > 1) return null;
  const oldValue = oldValues[0];
  const oldUnit = oldValue === undefined ? null : reportedGoalUnit(reference, oldValue);
  if (oldUnit && unit !== oldUnit) return null;
  const start = marker ? marker.index + marker[0].length : 0;
  const replacement = text.slice(start).trimEnd().replace(/[。！!]$/u, "").trim();
  if (/并非|不是|没有|没|未|不会|打算|明天|计划|准备|可能|也许/u.test(replacement)) return null;
  if (!marker) return groundedAmount(quote, value, kind, unit) ? { latest, oldValue } : null;
  const numbers = [...replacement.matchAll(new RegExp(amount.source, "gu"))];
  if (numbers.length !== 1 || parseAmount(numbers[0]![0]) !== value) return null;
  const number = numbers[0]!;
  const suffix = replacement.slice(number.index + number[0].length);
  if (unit && !suffix.trimStart().startsWith(unit)) return null;
  const quantity = unit ? number[0] + suffix.slice(0, suffix.length - suffix.trimStart().length + unit.length) : number[0];
  if (!quote.includes(quantity) || text.indexOf(quote) + quote.length <= start) return null;
  // An isolated "12页" is safe only when the old row supplies both its unit
  // and the same amount kind. An explicit verb must still agree with that kind.
  const bare = unit && replacement === quantity;
  if (!bare && !groundedAmount(replacement, value, kind, unit)) return null;
  return { latest, oldValue };
}

export function observationDate(text: string, localDate: string | null): string | null {
  if (!localDate || !/^\d{4}-\d{2}-\d{2}$/.test(localDate)) return null;
  const today = /(今天|今日|今早|今晚|刚刚|刚才)/u.test(text);
  const yesterday = /(昨天|昨日|昨晚)/u.test(text);
  if (today === yesterday) return null;
  const date = new Date(localDate + "T12:00:00.000Z");
  if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(localDate)) return null;
  if (yesterday) date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString();
}

export function groundedUnderstanding(text: string, level: number): boolean {
  const claims = [
    /接触过|听说过|看过|读过/u,
    /(?:初步|大概|基本|已经)(?:理解|明白|弄懂)|(?:理解了|明白了|弄懂了)|能(?:解释|复述)/u,
    /(?:能|可以|已经|我)(?:够)?独立(?:应用|运用|使用|完成|解决)/u,
    /(?:能|可以|已经|我)(?:够)?(?:跨.{0,4}(?:迁移|运用)|迁移到|应用到.{0,4}新)/u
  ];
  return text
    .split(/[，。；！？,;!?]/u)
    .some(
      (clause) =>
        !/(?:没有|不能|无法|还没|尚未|不太|不够|没能|并未)/u.test(clause) &&
        claims[level]?.test(clause)
    );
}
