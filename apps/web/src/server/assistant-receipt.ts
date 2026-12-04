import type { Prisma } from "@/generated/prisma/client";
import { projectAssistantDecisionReceipt } from "./assistant-decision-application";
import type { AssistantResult } from "./assistant-execute";
import {
  isAssistantResearchAuthorized,
  type AssistantResearchAuthorization
} from "./research/assistant-research-authorization";
import { ApiError } from "./security";
import { readPersonalModelAiConsent } from "./personal-model-ai-consent";
import { projectGrowthMetadata } from "./work-evidence-context";

type ReceiptRow = { messageDigest: string; result: unknown; createdAt: Date };

export function findAssistantReceipt(
  db: Pick<Prisma.TransactionClient, "assistantAction">, ownerId: string, requestId: string
): Promise<ReceiptRow | null> {
  return db.assistantAction.findUnique({
    where: { userId_requestId: { userId: ownerId, requestId } },
    select: { messageDigest: true, result: true, createdAt: true }
  });
}

export function requireMatchingAssistantRequest(receipt: ReceiptRow, fingerprint: string): void {
  if (!receipt.messageDigest.startsWith("v2.")) {
    throw new ApiError(409, "ASSISTANT_RECEIPT_RECOVERY_REQUIRED");
  }
  if (receipt.messageDigest !== fingerprint) throw new ApiError(409, "ASSISTANT_REQUEST_ID_REUSED");
}

export function redactAssistantResearch(result: AssistantResult): AssistantResult {
  const growth = result.growthEvidence;
  return {
    ...result, reply: "这条请求已处理。研究授权或相关证据已变化。", followUp: null,
    ...(growth ? { growthEvidence: {
      ...growth, entries: growth.entries.map(({ contextCandidate: _context, ...entry }) => entry)
    } } : {})
  };
}

export async function projectAssistantResult(
  db: Prisma.TransactionClient, ownerId: string, { decision, ...result }: AssistantResult,
  authorization: AssistantResearchAuthorization
) {
  let authorized = await isAssistantResearchAuthorized(db, ownerId, authorization);
  let projected = decision ? await projectAssistantDecisionReceipt(db, ownerId, decision, authorized) : null;
  if (decision && authorized && !await isAssistantResearchAuthorized(db, ownerId, authorization)) {
    authorized = false;
    projected = await projectAssistantDecisionReceipt(db, ownerId, decision, false);
  }
  const receipt = decision && !authorized ? redactAssistantResearch(result) : result;
  return {
    authorized,
    receipt: { ...receipt, ...(projected ? { decision: projected } : {}) },
    decision: projected
  };
}

export async function projectAssistantReceipt(db: Prisma.TransactionClient, ownerId: string, row: ReceiptRow) {
  const { researchAuthorization, ...result } = row.result as AssistantResult & {
    researchAuthorization?: AssistantResearchAuthorization;
  };
  const authorization = researchAuthorization ?? { authorizedAtMs: row.createdAt.getTime(), goalRevisions: [] };
  const projected = await projectAssistantResult(db, ownerId, result, authorization);
  const growth = projected.receipt.growthEvidence;
  if (!growth?.entries.some(({ contextCandidate }) => contextCandidate)) return projected;
  const grant = await readPersonalModelAiConsent(db, ownerId);
  const rows = grant.granted ? await db.workEvidence.findMany({
    where: { userId: ownerId, id: { in: growth.entries.map(({ id }) => id) }, reviewStatus: { not: "rejected" } },
    select: { id: true, revision: true, context: true }
  }) : [];
  const byId = new Map(rows.map((entry) => [entry.id, entry]));
  return { ...projected, receipt: { ...projected.receipt, growthEvidence: { ...growth,
    entries: growth.entries.map(({ contextCandidate, ...entry }) => {
      if (!contextCandidate) return entry;
      const current = byId.get(entry.id);
      if (!current || current.revision !== entry.revision) return entry;
      const checked = projectGrowthMetadata(current.context, grant.grantedAt?.getTime()).contextCandidate;
      return checked ? { ...entry, contextCandidate: checked } : entry;
    })
  } } };
}
