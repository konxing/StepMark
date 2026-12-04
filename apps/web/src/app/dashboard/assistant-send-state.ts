import type { AssistantHistory } from "@stepmark/contracts";

type SendPermissions = {
  userId: string;
  consent: boolean;
  recordEvidence: boolean;
  researchConsent: boolean;
  researchGrantAt?: string | undefined;
};

export function freezeChatRequest(input: SendPermissions & {
  message: string; history: AssistantHistory; selectedGoalId?: string | undefined;
}, now = new Date(), requestId = crypto.randomUUID()) {
  const localDate = [
    now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")
  ].join("-");
  return {
    requestId, message: input.message, localDate,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    timezoneOffsetMinutes: -now.getTimezoneOffset(),
    consentToAI: true as const, consentUserId: input.userId, includeGoalContext: true,
    selectedGoalId: input.selectedGoalId, consentToResearch: input.researchConsent,
    ...(input.researchConsent && input.researchGrantAt ? { researchGrantAt: input.researchGrantAt } : {}),
    recordGrowthEvidence: input.recordEvidence,
    ...(input.recordEvidence ? { growthEvidenceScope: "history-v1" as const } : {}),
    history: input.history.map(({ role, text }) => ({ role, text }))
  };
}

export type PendingChatRequest = {
  body: ReturnType<typeof freezeChatRequest>;
  receiptOnly: boolean;
};

export function permitsOriginalRequest(pending: PendingChatRequest, permissions: SendPermissions): boolean {
  const { body } = pending;
  return !pending.receiptOnly && body.consentUserId === permissions.userId && permissions.consent &&
    (!body.consentToResearch || (permissions.researchConsent && body.researchGrantAt === permissions.researchGrantAt)) &&
    (!body.recordGrowthEvidence || permissions.recordEvidence);
}
