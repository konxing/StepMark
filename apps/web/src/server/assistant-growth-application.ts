import type { Prisma } from "@/generated/prisma/client";
import type { AssistantRequest } from "./assistant-request";
import { groundedComBHypotheses } from "./com-b-grounding";
import { readPersonalModelAiConsent, type PersonalModelAiConsent } from "./personal-model-ai-consent";
import { canGroundWorkEvidence } from "./work-evidence";
import { growthEvidenceFence, growthEvidencePromptView, readGrowthEvidencePool } from "./work-evidence-candidates";
import { groundGrowthPlan } from "./work-evidence-proposal";

export async function prepareAssistantGrowth(
  db: Prisma.TransactionClient, userId: string, body: AssistantRequest, currentGrant?: PersonalModelAiConsent
) {
  const requested = body.recordGrowthEvidence === true;
  const groundable = requested && canGroundWorkEvidence(body.message);
  const shareHistory = body.growthEvidenceScope === "history-v1";
  const [pool, contextConsent] = await Promise.all([
    groundable ? readGrowthEvidencePool(db, userId) : [],
    groundable && shareHistory && body.consentToResearch ? currentGrant ?? readPersonalModelAiConsent(db, userId) : undefined
  ]);
  const contextGrantAt = contextConsent?.granted ? contextConsent.grantedAt?.getTime() : undefined;
  const candidates = shareHistory ? growthEvidencePromptView(pool, body.message) : [];
  const report = { reportDay: body.localDate, timeZone: body.timeZone, timezoneOffsetMinutes: body.timezoneOffsetMinutes };
  return {
    groundable,
    prompt: groundable && shareHistory ? { report, candidates, contextAllowed: contextGrantAt !== undefined } : undefined,
    ground(proposal: { growthEvidence: unknown; comB: unknown }) {
      const proposed = groundGrowthPlan(proposal.growthEvidence, body.message, report, candidates, contextGrantAt !== undefined);
      const plan = !shareHistory && pool.length && proposed.changes.length
        ? { changes: [], duplicate: false, needsConfirmation: true }
        : proposed;
      return {
        ...(requested ? {
          growthEvidence: {
            ...plan,
            fence: growthEvidenceFence(pool),
            ...(contextGrantAt !== undefined ? { contextGrantAt } : {})
          }
        } : {}),
        comB: groundable ? groundedComBHypotheses(proposal.comB, body.message) : []
      };
    }
  };
}
