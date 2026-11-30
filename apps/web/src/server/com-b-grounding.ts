import { z } from "zod";
import { comBDimensionSchema, comBHypothesisStateSchema } from "@stepmark/contracts";
import type { SourcedComBHypothesis } from "./habit-com-b";

const itemSchema = z
  .object({
    dimension: comBDimensionSchema,
    state: comBHypothesisStateSchema,
    quote: z.string().trim().min(1).max(120)
  })
  .strict();

const sensitive = /密码|口令|验证码|银行卡|身份证|api[\s_-]*key|token|secret|credential/iu;
const refused = /(?:不要|别|不用|不必)(?:再)?(?:记录|保存|记)|不想说|不想回答|跳过/u;

/**
 * Server-side grounding for AI-proposed COM-B hypotheses. A label survives only
 * when its quote is an exact substring of the current user message; otherwise it
 * is dropped. Unknown labels are allowed, and no score is produced.
 */
export function groundedComBHypotheses(raw: unknown, message: string): SourcedComBHypothesis[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 6) return [];
  if (sensitive.test(message) || refused.test(message)) return [];
  const seen = new Set<string>();
  const grounded: SourcedComBHypothesis[] = [];
  for (const value of raw) {
    const candidate = itemSchema.safeParse(value);
    if (!candidate.success) continue;
    const { dimension, state, quote } = candidate.data;
    if (!message.includes(quote)) continue;
    const key = `${dimension}:${state}:${quote}`;
    if (seen.has(key)) continue;
    seen.add(key);
    grounded.push({ dimension, state, source: "chat_coded", quote });
  }
  return grounded;
}
