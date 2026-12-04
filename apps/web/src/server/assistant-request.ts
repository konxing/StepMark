import { z } from "zod";
import { assistantHistorySchema } from "@stepmark/contracts";
import { assistantMessageDigest } from "./assistant-command";

const timeZone = z.string().min(1).max(80).refine((value) => {
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
});

export const assistantRequestSchema = z.strictObject({
  message: z.string().trim().min(2).max(600),
  requestId: z.uuid(),
  localDate: z.iso.date(),
  timeZone: timeZone.optional(),
  timezoneOffsetMinutes: z.int().min(-840).max(840).optional(),
  consentToAI: z.literal(true),
  consentToResearch: z.boolean().optional(),
  researchGrantAt: z.iso.datetime().optional(),
  includeGoalContext: z.boolean().optional(),
  selectedGoalId: z.uuid().optional(),
  consentUserId: z.uuid().optional(),
  recordGrowthEvidence: z.boolean().optional(),
  growthEvidenceScope: z.literal("history-v1").optional(),
  growthEvidenceTarget: z.strictObject({ id: z.uuid(), revision: z.int().min(0).max(2_147_483_647) }).optional(),
  personalGrowthContext: z.literal("summary-v1").optional(),
  practiceScope: z.literal("conversation-v1").optional(),
  selectedPractice: z.strictObject({ id: z.uuid(), revision: z.int().min(0).max(2_147_483_647) }).optional(),
  history: assistantHistorySchema.optional()
}).refine((input) => input.researchGrantAt === undefined || input.consentToResearch === true)
  .refine((input) => !input.growthEvidenceTarget ||
    (input.consentUserId && input.recordGrowthEvidence && input.growthEvidenceScope === "history-v1"))
  .refine((input) => !(input.personalGrowthContext || input.practiceScope) || Boolean(input.consentUserId))
  .refine((input) => !input.selectedPractice || input.practiceScope === "conversation-v1");
export type AssistantRequest = z.infer<typeof assistantRequestSchema>;

export function assistantRequestFingerprint(ownerId: string, body: AssistantRequest): string {
  const normalized: unknown[] = [
    ownerId.toLowerCase(), body.requestId.toLowerCase(), body.message, body.localDate,
    body.timeZone ?? null, body.timezoneOffsetMinutes ?? null, body.consentToAI,
    body.consentToResearch === true, body.researchGrantAt ?? null, body.includeGoalContext === true,
    body.selectedGoalId?.toLowerCase() ?? null, body.consentUserId?.toLowerCase() ?? null,
    body.recordGrowthEvidence === true, body.growthEvidenceScope ?? null,
    (body.history ?? []).map(({ role, text }) => [role, text])
  ];
  if (body.growthEvidenceTarget || body.personalGrowthContext || body.practiceScope || body.selectedPractice) {
    normalized.push([
      body.growthEvidenceTarget ? [body.growthEvidenceTarget.id.toLowerCase(), body.growthEvidenceTarget.revision] : null,
      body.personalGrowthContext ?? null,
      body.practiceScope ?? null,
      body.selectedPractice ? [body.selectedPractice.id.toLowerCase(), body.selectedPractice.revision] : null
    ]);
  }
  const digest = assistantMessageDigest(JSON.stringify(["assistant-request-v2", normalized]));
  return "v2." + Buffer.from(digest, "hex").toString("base64url");
}
