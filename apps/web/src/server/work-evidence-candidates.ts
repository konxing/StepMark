import type { Prisma } from "@/generated/prisma/client";
import { canGroundWorkEvidence, REPORTED_WORK_RUBRICS, workDomains } from "./work-evidence";
import type { GrowthCandidate } from "./work-evidence-proposal";

export async function readGrowthEvidencePool(db: Pick<Prisma.TransactionClient, "workEvidence">, userId: string) {
  return db.workEvidence.findMany({
    where: {
      userId, domain: { in: Object.keys(workDomains) }, rubric: { in: [...REPORTED_WORK_RUBRICS] },
      reviewStatus: { not: "rejected" }
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 64,
    select: {
      id: true, revision: true, domain: true, actionQuote: true, outcomeQuote: true,
      observedOn: true, reportDay: true, createdAt: true, modelId: true
    }
  });
}

type EvidencePool = Awaited<ReturnType<typeof readGrowthEvidencePool>>;

export function growthEvidenceFence(pool: EvidencePool): string {
  return JSON.stringify(pool.map(({ id, revision }) => [id, revision]));
}

export function growthEvidencePromptView(pool: EvidencePool, message: string): GrowthCandidate[] {
  if (!pool.length) return [];
  const terms = [...new Set(
    [...new Intl.Segmenter("zh", { granularity: "word" }).segment(message.toLowerCase())]
      .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2)
      .map(({ segment }) => segment)
  )].slice(0, 32);
  const ranked = pool.slice(4).map((row, index) => ({
    row, index,
    relevance: terms.filter((term) => row.actionQuote.toLowerCase().includes(term)).length
  })).sort((a, b) => b.relevance - a.relevance || a.index - b.index);
  return [...pool.slice(0, 4), ...ranked.map(({ row }) => row)]
    .filter((row) => canGroundWorkEvidence(row.actionQuote)).slice(0, 12)
    .map((row) => ({
      id: row.id, revision: row.revision, domain: row.domain, actionQuote: row.actionQuote,
      outcomeRecorded: row.outcomeQuote !== null, observedOn: row.observedOn?.toISOString().slice(0, 10) ?? null,
      reportDay: row.reportDay, createdAt: row.createdAt.toISOString(), modelId: row.modelId, source: "user_report"
    }));
}
