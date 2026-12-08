import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import type { AssistantResult } from "./assistant-execute";
import type { EvidenceUtilityInputPayload } from "./research/research-job-input";

export type AssistantEvidenceUtilityInput = Omit<EvidenceUtilityInputPayload, "schemaVersion">;

/**
 * The current assistant provider supplies a candidate question, not a calibrated
 * posterior. Rust still requires a structurally complete distribution, so these
 * uniform values are non-semantic placeholders on an explicitly unsupported
 * input. The native decide stage therefore returns no_action instead of treating
 * provider confidence or an invented distribution as evidence.
 */
export function buildAssistantEvidenceUtilityInput(input: {
  followUp: string | null;
  cooldownActive: boolean;
}): AssistantEvidenceUtilityInput {
  const questionKey = "assistant-follow-up";
  return {
    states: [
      { stateKey: "posterior-unavailable-a", posterior: 0.5 },
      { stateKey: "posterior-unavailable-b", posterior: 0.5 }
    ],
    questions: [{
      questionKey,
      answerKeys: ["answer", "other"],
      answerProbabilities: [
        { stateKey: "posterior-unavailable-a", probabilities: [0.5, 0.5] },
        { stateKey: "posterior-unavailable-b", probabilities: [0.5, 0.5] }
      ],
      consent: true,
      cooldownActive: input.cooldownActive
    }],
    posteriorSupported: false,
    minimumNetUtility: 0,
    questionTextByKey: {
      [questionKey]: input.followUp?.trim() || "还有哪些实际结果可以帮助判断？"
    },
    dataOrigin: "authorized_product_sample"
  };
}

export type AssistantFollowUpResult = AssistantResult & { followUp: string | null };

/** Persist the exact first response; a racing completed receipt wins the CAS. */
export async function persistAssistantFollowUpResult(
  db: Pick<PrismaClient, "assistantAction">,
  input: {
    userId: string;
    requestId: string;
    messageDigest: string;
    intent: string;
    followUpAsked: boolean;
    result: AssistantFollowUpResult;
  }
): Promise<AssistantFollowUpResult> {
  const where = {
    userId_requestId: { userId: input.userId, requestId: input.requestId }
  } as const;
  const selection = { messageDigest: true, intent: true, result: true } as const;
  const existing = await db.assistantAction.findUnique({ where, select: selection });
  if (!existing) return input.result;
  if (existing.messageDigest !== input.messageDigest || existing.intent !== input.intent) {
    throw new Error("ASSISTANT_RECEIPT_FENCE_MISMATCH");
  }
  const stored = existing.result;
  if (typeof stored === "object" && stored !== null && !Array.isArray(stored) &&
      Object.hasOwn(stored, "followUp")) {
    return stored as AssistantFollowUpResult;
  }
  const result = JSON.parse(JSON.stringify({
    ...(stored as Record<string, unknown>),
    followUp: input.result.followUp,
    ...(input.result.analysisIntent ? { analysisIntent: input.result.analysisIntent } : {})
  })) as Prisma.InputJsonValue;
  const updated = await db.assistantAction.updateMany({
    where: {
      userId: input.userId,
      requestId: input.requestId,
      messageDigest: input.messageDigest,
      intent: input.intent,
      result: { equals: stored as Prisma.InputJsonValue }
    },
    data: { result, followUpAsked: input.followUpAsked }
  });
  if (updated.count === 1) return input.result;
  const raced = await db.assistantAction.findUnique({ where, select: { result: true } });
  return (raced?.result ?? input.result) as AssistantFollowUpResult;
}
