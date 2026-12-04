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
  history: assistantHistorySchema.optional()
}).refine((input) => input.researchGrantAt === undefined || input.consentToResearch === true);
export type AssistantRequest = z.infer<typeof assistantRequestSchema>;

export function assistantRequestFingerprint(ownerId: string, body: AssistantRequest): string {
  const normalized = [
    ownerId.toLowerCase(), body.requestId.toLowerCase(), body.message, body.localDate,
    body.timeZone ?? null, body.timezoneOffsetMinutes ?? null, body.consentToAI,
    body.consentToResearch === true, body.researchGrantAt ?? null, body.includeGoalContext === true,
    body.selectedGoalId?.toLowerCase() ?? null, body.consentUserId?.toLowerCase() ?? null,
    body.recordGrowthEvidence === true, body.growthEvidenceScope ?? null,
    (body.history ?? []).map(({ role, text }) => [role, text])
  ];
  const digest = assistantMessageDigest(JSON.stringify(["assistant-request-v2", normalized]));
  return "v2." + Buffer.from(digest, "hex").toString("base64url");
}
