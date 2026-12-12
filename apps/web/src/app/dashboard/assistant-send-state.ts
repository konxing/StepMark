import type { AssistantHistory } from "@stepmark/contracts";
import type { PracticeReference } from "@/lib/assistant-practice";
import type { CoachingStyle } from "@/lib/assistant-coaching";

export type GoalDiscussion = { id: string; title: string; text: string; fromLink?: boolean };

export function withoutGoalPrefill(draft: string, selectedGoal: GoalDiscussion): string {
  return draft === selectedGoal.text ? "" : draft;
}

export function canDiscussGoal(state: {
  draft: string; selectedGoal?: GoalDiscussion | undefined; draftsReady: boolean;
  locked: boolean; habitFeedback: string | null;
}): boolean {
  return state.draftsReady && !state.locked && !state.habitFeedback &&
    (!state.draft.trim() || state.draft === state.selectedGoal?.text);
}

type SendPermissions = {
  userId: string;
  consent: boolean;
  recordEvidence: boolean;
  researchConsent: boolean;
  researchGrantAt?: string | undefined;
  personalGrowth?: boolean | undefined;
  coachingStyle?: CoachingStyle | undefined;
};

type CardConsent = Pick<SendPermissions, "personalGrowth" | "researchConsent">;
export function revokesCardConsent(previous: CardConsent, next: CardConsent & { consent: boolean }) {
  return !next.consent || (previous.personalGrowth === true && !next.personalGrowth) ||
    (previous.researchConsent && !next.researchConsent);
}

export function freezeChatRequest(input: SendPermissions & {
  message: string; history: AssistantHistory; historyRefs?: string[]; selectedGoalId?: string | undefined;
  selectedPractice?: PracticeReference | undefined; growthEvidenceTarget?: PracticeReference | undefined;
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
    practiceScope: "conversation-v1" as const,
    ...(input.selectedPractice ? { selectedPractice: { ...input.selectedPractice } } : {}),
    ...(input.recordEvidence && input.growthEvidenceTarget ? { growthEvidenceTarget: { ...input.growthEvidenceTarget } } : {}),
    ...(input.personalGrowth ? { personalGrowthContext: "summary-v1" as const } : {}),
    ...(input.personalGrowth && input.coachingStyle ? { coachingStyle: input.coachingStyle } : {}),
    history: input.history.map(({ role, text }) => ({ role, text })),
    ...(input.historyRefs?.length ? { historyRefs: [...input.historyRefs] } : {})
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
    (!body.recordGrowthEvidence || permissions.recordEvidence) && (!body.personalGrowthContext || permissions.personalGrowth === true) &&
    (!body.coachingStyle || body.coachingStyle === permissions.coachingStyle);
}
