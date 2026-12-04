export type FollowUpGateInput = {
  followUp: string | null;
  reply: string;
  message: string;
  intent: string;
  recentFollowUpCount: number;
  /** A stored receipt is required so the daily frequency limit can be enforced. */
  durable: boolean;
};
export type FollowUpGateResult = {
  allowed: boolean;
  reason:
    | "allowed"
    | "no_question"
    | "too_short"
    | "duplicate_of_reply"
    | "sensitive_request"
    | "user_declined"
    | "intent_not_eligible"
    | "frequency_limit"
    | "no_durable_receipt";
  followUp: string | null;
};

/** Research supplies a proposal only; it never records that a question was asked. */
export type EvidenceUtilityFollowUpProposal = Readonly<{
  modelCode: "evidence-utility-v1";
  questionKey: string;
  followUp: string;
  inputRevision: string;
  adoptionAllowed: false;
}>;

const DECLINE = /(?:不要|别|不用|不必)(?:再)?(?:问|追问)|不想说|不想回答|跳过/u;
const SENSITIVE = /密码|口令|验证码|银行卡|身份证|api[\s_-]*key|token|secret|credential/iu;
const sentences = new Intl.Segmenter("zh", { granularity: "sentence" });

export function respectReplyQuestionPreference(reply: string, message: string): string {
  if (!DECLINE.test(message)) return reply;
  return [...sentences.segment(reply)].map(({ segment }) => segment)
    .filter((sentence) => !/[?？]\s*$/u.test(sentence.trimEnd())).join("").trim() || "好，我按你的节奏来。";
}

/**
 * Whether executeAssistantCommand stored a replay receipt for this turn.
 * Plain chat/clarify rounds and read-only progress checks without a write are
 * not stored, so a question raised there could not be counted.
 */
export function hasDurableAssistantReceipt(input: { intent: string; wrote: boolean }): boolean {
  return (
    input.wrote ||
    (input.intent !== "chat" && input.intent !== "clarify" && input.intent !== "check_progress")
  );
}

/**
 * Backend gate for the single optional clarifying question. Chat and
 * clarification intents never ask again; an explicit refusal is honored and is
 * not recorded as negative evidence. Frequency is capped by the caller's daily
 * counted receipts.
 */
export function evaluateFollowUp(input: FollowUpGateInput): FollowUpGateResult {
  const followUp = input.followUp?.trim() ?? "";
  if (!followUp) return { allowed: false, reason: "no_question", followUp: null };
  if (input.intent === "chat" || input.intent === "clarify")
    return { allowed: false, reason: "intent_not_eligible", followUp: null };
  if (!input.durable) return { allowed: false, reason: "no_durable_receipt", followUp: null };
  if (input.recentFollowUpCount >= 1)
    return { allowed: false, reason: "frequency_limit", followUp: null };
  if (DECLINE.test(input.message))
    return { allowed: false, reason: "user_declined", followUp: null };
  if (SENSITIVE.test(followUp))
    return { allowed: false, reason: "sensitive_request", followUp: null };
  if (followUp.length < 4) return { allowed: false, reason: "too_short", followUp: null };
  const normalize = (text: string) => text.replace(/\s+/g, "").toLowerCase();
  if (normalize(input.reply).includes(normalize(followUp)))
    return { allowed: false, reason: "duplicate_of_reply", followUp: null };
  return { allowed: true, reason: "allowed", followUp };
}

/** Routes B08 through the same receipt, daily-limit and rejection rules. */
export function evaluateEvidenceUtilityFollowUp(
  input: Omit<FollowUpGateInput, "followUp"> & {
    proposal: EvidenceUtilityFollowUpProposal | null;
  }
): FollowUpGateResult {
  const { proposal, ...gate } = input;
  const valid = proposal === null || (
    proposal.modelCode === "evidence-utility-v1" && proposal.adoptionAllowed === false
  );
  return evaluateFollowUp({
    ...gate,
    followUp: valid ? proposal?.followUp ?? null : null
  });
}
