import type { GrowthPlan, PracticePredictionInput, PracticePredictionOutcome } from "./growth-practice";

export type PracticeReference = { id: string; revision: number };
export type PracticePlanDraft = GrowthPlan & { prediction?: PracticePredictionInput };
export type AssistantPracticeProposal = {
  id: string;
  proof: string;
  action: { op: "suggest"; plan: PracticePlanDraft } | {
    op: "feedback"; practice: PracticeReference; quote: string; reflection?: string;
    predictionResolution?: PracticePredictionOutcome;
  };
};

export type AssistantPracticeConfirmation = {
  confirmPractice: true;
  consentToAI: true;
  consentUserId: string;
  requestId: string;
  proof: string;
  complete?: boolean;
  editedPlan?: PracticePlanDraft;
};
