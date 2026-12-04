export const contextFields = ["sleepHours", "fatigue", "stress", "energy", "exerciseMinutes", "localTimeMinutes"] as const;
type ContextField = typeof contextFields[number];

const digits = "零一二三四五六七八九";
const number = "(\\d+(?:\\.\\d+)?|[零〇一二两三四五六七八九十百]+(?:点[零〇一二两三四五六七八九]+)?)";
const hours = "(?:个?小时|钟头|hours?\\b|hrs?\\b|h\\b)";
const minutes = "(?:分钟|分(?!钟)|minutes?\\b|mins?\\b)";
const prefix = "(?:时长|时间|程度|评分|是|为|约|了|共|有|自评|rated|was|for|:)??\\s*";
const aliases: Record<ContextField, string> = {
  sleepHours: "(?:睡眠|睡觉|睡了|睡|slept|sleep)",
  exerciseMinutes: "(?:运动|锻炼|跑步|跑了|散步|步行|骑车|workout|exercise|walked|ran)",
  fatigue: "(?:疲劳|疲惫|fatigue)", stress: "(?:压力|stress)", energy: "(?:精力|energy)",
  localTimeMinutes: "(?:本地时间|当地时间|时间|早上|上午|中午|下午|傍晚|晚上|凌晨|local time|at)"
};

function statedNumber(value: string) {
  if (/^\d/u.test(value)) return Number(value);
  const [whole, fraction] = value.replaceAll("两", "二").replaceAll("〇", "零").split("点");
  let result = 0;
  let pending: number | undefined;
  for (const char of whole!) {
    if (char === "百" || char === "十") {
      result += (pending ?? 1) * (char === "百" ? 100 : 10);
      pending = undefined;
    } else {
      if (pending !== undefined && pending !== 0) return Number.NaN;
      pending = digits.indexOf(char);
    }
  }
  return result + (pending ?? 0) + (fraction ? Number(`0.${Array.from(fraction, (char) => digits.indexOf(char)).join("")}`) : 0);
}

const duration = (alias: string) => new RegExp(
  `${alias}\\s*${prefix}${number}\\s*(?:${hours}\\s*(?:(半)|${number}\\s*${minutes})?|(${minutes}))`, "giu"
);
const score = (alias: string) => new RegExp(`${alias}\\s*${prefix}${number}\\s*(?:分)?\\s*(?:/\\s*10\\b|（?满分\\s*(?:10|十)\\s*分?\\)?)`, "giu");
const clock = new RegExp(`${aliases.localTimeMinutes}\\s*${prefix}${number}(?::([0-5]\\d)\\b|点\\s*(?:(半)|${number}\\s*分?)?)`, "giu");
const denied = /(?:没有|未曾|并未|没|并非|不是|不超过|不足|少于|如果|假如|预计|计划|明[天晚]|可能|大概|至少|至多|别人|他(?:昨|今|的)|她(?:昨|今|的)|\b(?:not|didn't|never|if|maybe|plan|will|about|at least|at most)\b)/iu;

function readValues(field: ContextField, text: string): number[] {
  const clauses = text.normalize("NFKC").split(/[，,。！？!?；;\n]/u);
  return clauses.flatMap((clause) => {
    if (denied.test(clause)) return [];
    if (field === "localTimeMinutes") {
      return [...clause.matchAll(clock)].map((match) => {
        let hour = statedNumber(match[1]!);
        const minute = match[2] ? Number(match[2]) : match[3] ? 30 : match[4] ? statedNumber(match[4]) : 0;
        if (/下午|傍晚|晚上/u.test(match[0]) && hour < 12) hour += 12;
        if (/凌晨/u.test(match[0]) && hour === 12) hour = 0;
        return hour < 24 && minute < 60 ? hour * 60 + minute : Number.NaN;
      });
    }
    if (field === "fatigue" || field === "stress" || field === "energy") {
      return [...clause.matchAll(score(aliases[field]))].map((match) => statedNumber(match[1]!));
    }
    return [...clause.matchAll(duration(aliases[field]))].map((match) => {
      const first = statedNumber(match[1]!);
      const total = match[4] ? first : first * 60 + (match[2] ? 30 : match[3] ? statedNumber(match[3]) : 0);
      return field === "sleepHours" ? total / 60 : total;
    });
  });
}

export function supportsContextValue(field: ContextField, value: number, quote: string, message: string) {
  // Check the surrounding report as well as the quote. A cropped quote cannot
  // omit a negation or resolve conflicting statements by itself.
  const containing = message.normalize("NFKC").split(/[，,。！？!?；;\n]/u)
    .filter((line) => line.includes(quote.normalize("NFKC")) || quote.normalize("NFKC").includes(line));
  const supported = readValues(field, quote);
  const reported = readValues(field, message);
  const same = (number: number) => Math.abs(number - value) < 1e-8;
  return containing.some((line) => !denied.test(line) && readValues(field, line).some(same)) &&
    supported.length > 0 && supported.every(same) && reported.length > 0 && reported.every(same);
}
