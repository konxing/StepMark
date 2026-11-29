/** Read the number together with its verb and unit, so an unrelated number
 * elsewhere in a message cannot authorize an amount. */
const amount = /(\d+(?:\.\d+)?|[零〇一二两三四五六七八九十百千万]+)/u;
const absolute =
  /(?:[看读学做写练]到|完成到|到达|累计(?:完成|读|看)?|总共(?:完成|读|看)?)了?\s*第?\s*$/u;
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

export function groundedAmount(
  quote: string,
  value: number,
  kind: "absolute" | "delta",
  unit?: string | null
): boolean {
  for (const match of quote.matchAll(new RegExp(amount.source, "gu"))) {
    if (parseAmount(match[0]) !== value) continue;
    const prefix = quote.slice(0, match.index);
    const suffix = quote.slice(match.index + match[0].length).trimStart();
    if (unit && !suffix.startsWith(unit)) continue;
    if ((kind === "absolute" ? absolute : delta).test(prefix)) return true;
  }
  return false;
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
