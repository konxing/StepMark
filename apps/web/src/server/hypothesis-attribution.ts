import { z } from "zod";
import { canGroundWorkEvidence, groundedWorkSource } from "./work-evidence";

const literal = z.string().trim().min(4).max(180);
const stage = z.strictObject({ actor: z.enum(["user", "ai", "other", "unknown"]), excerpt: literal.nullable(),
  modelExcerpt: literal.optional(),
  sourceSpan: z.strictObject({ fragmentIndex: z.int().nonnegative(), start: z.int().nonnegative(), end: z.int().nonnegative() }).optional()
});
export const hypothesisAttributionSchema = z.strictObject({
  hypothesis: stage,
  comparison: stage,
  conclusion: stage,
  aiRole: z.enum(["none", "reasoning", "wording_afterwards", "unknown"]),
  aiRoleEvidence: literal.nullable()
});
export type HypothesisAttribution = z.output<typeof hypothesisAttributionSchema>;

const ai = /\b(?:ai|llm|chatgpt|claude|deepseek|copilot|codex)\b|大模型|智能助手|人工智能/iu;
const delegate = /(?:让|请|叫|委托).{0,12}(?:AI|模型|助手|别人|同事)|(?:AI|模型|助手).{0,8}(?:替我|帮我|给我)/iu;
const acts = {
  hypothesis: /提出|设定|列出|形成|写下|想到|猜测|怀疑|假设|解释/u,
  comparison: /对照|控制变量|控制条件|复验|验证|检验|测试|比较|实验/u,
  conclusion: /结论|判断|判定|排除|否定|证实|支持|不支持|成立|不成立/u
} as const;
const performed = /提出|设定|列出|形成|写下|想到|设计|设置|执行|进行|做了|比较|复验|验证|检验|测试|得出|判断|判定|排除|否定|确认/u;
const deniedUser = /(?:不是|并非|不由|非由).{0,6}(?:我|本人)|(?:我|本人).{0,5}(?:没有|没|未曾|并未|未能).{0,16}(?:提出|设计|执行|比较|验证|检验|测试|得出|判断|完成)/u;
const deniedStageAction = /(?:没有|并未|未曾|未能|并非|不是|不曾|未|没|不).{0,12}(?:提出|设计|执行|进行|得出|判断|完成)/u;
const deniedAi = /(?:没有|没|从未|并未|未曾|不曾)(?:使用|借助|请|让)?(?:任何)?\s*(?:AI\b|人工智能|大模型)|(?:未|不)(?:使用|用|借助|让|请)\s*(?:AI\b|人工智能|大模型)/iu;
const aiWordingActor = /(?:AI\b|人工智能|大模型|智能助手|ChatGPT\b|DeepSeek\b)\s*(?:(?:只|仅|仅仅|帮我|替我|给我)\s*)*(?:润色|修改措辞|修改文字)|(?:我|本人)(?:才|只|仅)?(?:请|让)\s*(?:AI\b|人工智能|大模型|智能助手|ChatGPT\b|DeepSeek\b)\s*(?:只|仅|仅仅)?(?:润色|修改措辞|修改文字)/iu;

// A hint and the user's subsequent idea often straddle a comma. A later
// request to polish the text cannot erase that earlier assistance.
function ideaAfterHint(sentence: string) {
  const clauses = sentence.split(/[，,]/u);
  return clauses.some((clause, index) => {
    if (!ai.test(clause) || deniedAi.test(clause) || /(?:没有|并未|没|未)(?:给我)?(?:提示|提醒|引导|启发)/u.test(clause)) return false;
    const following = [clause, clauses[index + 1]].join("，");
    return /(?:提示|提醒|引导|启发).{0,30}(?:才|后).{0,8}(?:想到|提出|发现|意识到|列出).{0,16}(?:假设|解释|可能|原因)/u.test(following);
  });
}

function hasAiReasoning(fragments: readonly string[]) {
  if (fragments.some((text) => text.split(/[。！？!?；;\r\n]/u).some(ideaAfterHint))) return true;
  return fragments.some((text) => text.split(/[。；;，,\r\n]/u).some((clause) =>
    ai.test(clause) && !deniedAi.test(clause) && !deniedStageAction.test(clause) &&
    /(?:提出|设计|设置|执行|得出|推翻|重写|推导|判断).{0,18}(?:假设|对照|结论|解释)|(?:假设|对照|结论).{0,18}(?:由|是).{0,6}(?:AI\b|人工智能|大模型)/iu.test(clause)));
}

function literalSource(quote: string, fragments: readonly string[]) {
  return canGroundWorkEvidence(quote) && fragments.some((text) => {
    if (!text.includes(quote)) return false;
    return quote.split(/[。；;\r\n]+/u).filter((part) => part.trim()).every((part) => {
      if (groundedWorkSource(text, part, "reference")) return true;
      // The shared guard treats a leading "假设" as a hypothetical setup. Here
      // "假设由 X 提出" is an explicit attribution, not an instruction to assume.
      const start = text.indexOf(part);
      const clause = text.slice(0, start).split(/[。；;\r\n]/u).at(-1) + part;
      return /^假设由\s*(?:我|本人|AI\b|人工智能|大模型|ChatGPT\b|DeepSeek\b).{0,8}提出/iu.test(part) &&
        !/[“「『"？?]|如果|假如|打算|计划|准备|将来|尚未|还没|不是我|并非由我/u.test(clause);
    });
  });
}

/** A generic authorship word is not a witness for any of the three decisions. */
function groundedStage(key: keyof typeof acts, item: HypothesisAttribution["hypothesis"], fragments: readonly string[]) {
  const quote = item.excerpt;
  if (item.actor === "unknown" || !quote || !literalSource(quote, fragments) || !acts[key].test(quote) ||
      !performed.test(quote) || deniedStageAction.test(quote)) return false;
  const clauses = quote.split(/[，,；;：:]/u);
  if (item.actor === "user") return !delegate.test(quote) && !deniedUser.test(quote) && (clauses.some((clause) =>
    /^(?:\s*)(?:我|本人)(?!们)/u.test(clause) && acts[key].test(clause) && performed.test(clause)) ||
    /(?:由我|是我)(?:自己|本人|亲自|独立)?/u.test(quote));
  if (item.actor === "ai") return clauses.some((clause) => ai.test(clause) && acts[key].test(clause) && performed.test(clause));
  // Other people's work cannot establish this user's hypothesis-testing level.
  return /(?:同事|老师|朋友|他人|别人)/u.test(quote);
}

function sourceGroundedStage(key: keyof typeof acts, item: HypothesisAttribution["hypothesis"], fragments: readonly string[]) {
  const original = item.excerpt;
  if (item.actor === "unknown" || !original) return null;
  const candidates: HypothesisAttribution["hypothesis"][] = [];
  for (const [fragmentIndex, text] of fragments.entries()) {
    for (let offset = text.indexOf(original); offset >= 0; offset = text.indexOf(original, offset + original.length)) {
      let start = offset, end = offset + original.length;
      if (!groundedStage(key, item, fragments)) {
        // A model may quote the concrete control steps while omitting the
        // immediately preceding authorship clause. Expand only within the same
        // saved sentence, never borrowing an actor from another episode.
        while (start > 0 && !/[。！？!?\r\n]/u.test(text[start - 1]!)) start--;
        while (end < text.length && !/[。！？!?\r\n]/u.test(text[end]!)) end++;
        if (/[。！？!?]/u.test(text[end] ?? "")) end++;
      }
      const excerpt = text.slice(start, end);
      if (excerpt.length > 180 || !groundedStage(key, { actor: item.actor, excerpt }, fragments)) continue;
      candidates.push({ actor: item.actor, excerpt, modelExcerpt: original, sourceSpan: { fragmentIndex, start, end } });
    }
  }
  return new Set(candidates.map(({ excerpt }) => excerpt)).size === 1 ? candidates[0] ?? null : null;
}

export function resolveHypothesisAttribution(value: unknown, fragments: readonly string[], statedAssistance: string | null = null): {
  attribution: HypothesisAttribution;
  assistance: "independent" | "ai_assisted";
} | null {
  const parsed = hypothesisAttributionSchema.safeParse(value);
  if (!parsed.success) return null;
  const hypothesis = sourceGroundedStage("hypothesis", parsed.data.hypothesis, fragments);
  const comparison = sourceGroundedStage("comparison", parsed.data.comparison, fragments);
  const conclusion = sourceGroundedStage("conclusion", parsed.data.conclusion, fragments);
  if (!hypothesis || !comparison || !conclusion) return null;
  const item = { ...parsed.data, hypothesis, comparison, conclusion };
  if (
      item.comparison.actor !== "user" || item.conclusion.actor !== "user" || item.hypothesis.actor === "other") return null;
  const aiQuote = item.aiRoleEvidence;
  if (aiQuote && !literalSource(aiQuote, fragments)) return null;
  const result = (assistance: "independent" | "ai_assisted") => {
    const wordingOnly = statedAssistance === "ai_assisted" && assistance === "independent" && item.aiRole === "wording_afterwards";
    return statedAssistance !== null && statedAssistance !== assistance && !wordingOnly
      ? null : { attribution: item, assistance };
  };
  if (item.aiRole === "unknown") return null;
  if (item.aiRole === "wording_afterwards") {
    // The source must establish order and the limited role, not merely mention polishing.
    if (item.hypothesis.actor !== "user" || !aiQuote || !literalSource(aiQuote, fragments) || !ai.test(aiQuote) ||
        !aiWordingActor.test(aiQuote) || /不只|不仅|不止|并非仅|不是只/u.test(aiQuote) || hasAiReasoning(fragments) ||
        !/(?:之后|以后|事后|完成后|结束后|结论后|结论之后|最后才)/u.test(aiQuote) ||
        !/(?:润色|措辞|文字|语句|表达)/u.test(aiQuote) ||
        (!/(?:只|仅).{0,12}(?:润色|措辞|文字|语句|表达)/u.test(aiQuote) &&
          !(/没有(?:修改|改变|参与)/u.test(aiQuote) && /假设/u.test(aiQuote) && /对照/u.test(aiQuote) && /结论/u.test(aiQuote)))) return null;
    return result("independent");
  }
  if (item.aiRole === "reasoning") {
    if (!aiQuote || !literalSource(aiQuote, fragments) || !ai.test(aiQuote) ||
        !/(?:假设|解释|对照|验证|检验|测试|结论|判断|推理)/u.test(aiQuote)) return null;
    return result("ai_assisted");
  }
  if (item.hypothesis.actor !== "user") return null;
  if (fragments.some((text) => ai.test(text))) {
    if (!aiQuote || !literalSource(aiQuote, fragments) || !deniedAi.test(aiQuote) || fragments.some((text) =>
      text.split(/[。；;，,\r\n]/u).some((clause) => ai.test(clause) && !deniedAi.test(clause)))) return null;
  }
  return result("independent");
}
