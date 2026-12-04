import type { Prisma } from "@/generated/prisma/client";
import { canGroundWorkEvidence, REPORTED_WORK_RUBRICS, workDomains } from "./work-evidence";
import type { GrowthCandidate } from "./work-evidence-proposal";

type EvidenceReader = Pick<Prisma.TransactionClient, "workEvidence">;
const evidenceOrder = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.WorkEvidenceOrderByWithRelationInput[];
const candidateSelect = {
  id: true, revision: true, domain: true, actionQuote: true, outcomeQuote: true,
  observedOn: true, reportDay: true, createdAt: true, modelId: true, abilityCode: true, taskId: true
} satisfies Prisma.WorkEvidenceSelect;

function eligibleEvidence(userId: string) {
  return { userId, domain: { in: Object.keys(workDomains) }, rubric: { in: [...REPORTED_WORK_RUBRICS] },
    reviewStatus: { not: "rejected" } } satisfies Prisma.WorkEvidenceWhereInput;
}

export async function readGrowthEvidencePool(db: EvidenceReader, userId: string) {
  return db.workEvidence.findMany({
    where: eligibleEvidence(userId),
    orderBy: evidenceOrder,
    take: 64,
    select: candidateSelect
  });
}

type EvidencePool = Awaited<ReturnType<typeof readGrowthEvidencePool>>;
type EvidenceReference = Pick<GrowthCandidate, "id" | "revision">;
type SearchScope = {
  dates?: { from: string; through: string };
  selected?: EvidenceReference | undefined;
  topic?: string | undefined;
  abilityCodes?: readonly string[] | undefined;
  taskIds?: readonly string[] | undefined;
  evidenceIds?: readonly string[] | undefined;
};

function dateValue(value: string): Date | null {
  const parsed = new Date(value + "T00:00:00Z");
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

/** Date hints select records only. Event time is still grounded separately. */
export function growthSearchDates(message: string, reportDay: string, hasLocalClock: boolean) {
  const normalized = message.normalize("NFKC");
  const days = [...normalized.matchAll(/\b(\d{4})[-/](\d{1,2})[-/](\d{1,2})\b|(\d{4})年(\d{1,2})月(\d{1,2})日/gu)]
    .map(([, y, m, d, cy, cm, cd]) => `${y ?? cy}-${(m ?? cm)!.padStart(2, "0")}-${(d ?? cd)!.padStart(2, "0")}`)
    .filter((day) => day <= reportDay && dateValue(day));
  if (!days.length && hasLocalClock) {
    const relative = normalized.match(/前天|昨天|今天|\byesterday\b|\btoday\b/iu)?.[0]?.toLowerCase();
    const local = dateValue(reportDay);
    if (relative && local) {
      const delta = relative === "前天" ? 2 : relative === "昨天" || relative === "yesterday" ? 1 : 0;
      local.setUTCDate(local.getUTCDate() - delta);
      days.push(local.toISOString().slice(0, 10));
    }
  }
  const unique = [...new Set(days)].sort();
  if (unique.length < 1 || unique.length > 2) return undefined;
  const from = unique[0]!;
  const through = unique.at(-1)!;
  return dateValue(through)!.getTime() - dateValue(from)!.getTime() <= 366 * 86_400_000 ? { from, through } : undefined;
}

export async function searchPastGrowthEvidence(
  db: EvidenceReader, userId: string, recent: EvidencePool, scope: SearchScope
) {
  if (recent.length < 64) return recent;
  const where = eligibleEvidence(userId);
  const last = recent.at(-1)!;
  const [older, linked, selected] = await Promise.all([
    db.workEvidence.findMany({ where: { ...where, OR: [
      { createdAt: { lt: last.createdAt } }, { createdAt: last.createdAt, id: { lt: last.id } }
    ] }, orderBy: evidenceOrder, take: 960, select: candidateSelect }),
    scope.dates || scope.taskIds?.length || scope.abilityCodes?.length || scope.evidenceIds?.length ? db.workEvidence.findMany({
      where: { ...where, OR: [
        ...(scope.dates ? [
          { observedOn: { gte: dateValue(scope.dates.from)!, lte: dateValue(scope.dates.through)! } },
          { observedOn: null, reportDay: { gte: scope.dates.from, lte: scope.dates.through } }
        ] : []),
        ...(scope.taskIds?.length ? [{ taskId: { in: [...scope.taskIds] } }] : []),
        ...(scope.evidenceIds?.length ? [{ id: { in: [...scope.evidenceIds] } }] : []),
        ...(scope.abilityCodes?.length ? [{ abilityCode: { in: [...scope.abilityCodes] } }] : [])
      ] }, orderBy: evidenceOrder, take: 64, select: candidateSelect
    }) : [],
    scope.selected && !recent.some(({ id }) => id === scope.selected!.id) ? db.workEvidence.findMany({
      where: { ...where, id: scope.selected.id, revision: scope.selected.revision }, take: 1, select: candidateSelect
    }) : []
  ]);
  return [...new Map([...recent, ...linked, ...older, ...selected].map((row) => [row.id, row])).values()];
}

export async function sameGrowthEvidenceReferences(db: EvidenceReader, userId: string, expected: readonly EvidenceReference[]) {
  if (!expected.length) return true;
  const rows = await db.workEvidence.findMany({
    where: { ...eligibleEvidence(userId), id: { in: expected.map(({ id }) => id) } },
    select: { id: true, revision: true }, take: expected.length
  });
  return expected.every(({ id, revision }) => rows.some((row) => row.id === id && row.revision === revision));
}

export function growthEvidenceFence(pool: EvidencePool): string {
  return JSON.stringify(pool.map(({ id, revision }) => [id, revision]));
}

const wordSegmenter = new Intl.Segmenter("zh", { granularity: "word" });

export function growthEvidencePromptView(pool: EvidencePool, message: string, scope: SearchScope = {}): GrowthCandidate[] {
  if (!pool.length) return [];
  const terms = [...new Set(
    [...wordSegmenter.segment(`${message} ${scope.topic ?? ""}`.normalize("NFKC").toLowerCase())]
      .filter(({ isWordLike, segment }) => isWordLike && segment.length >= 2)
      .map(({ segment }) => segment)
  )].slice(0, 24);
  const ranked = pool.map((row, index) => {
    const text = `${row.actionQuote} ${row.outcomeQuote ?? ""}`.normalize("NFKC").toLowerCase();
    const day = row.observedOn?.toISOString().slice(0, 10) ?? row.reportDay;
    const dated = scope.dates && day >= scope.dates.from && day <= scope.dates.through;
    const linked = scope.evidenceIds?.includes(row.id) || (row.taskId && scope.taskIds?.includes(row.taskId)) ||
      scope.abilityCodes?.includes(row.abilityCode ?? row.domain);
    const selected = row.id === scope.selected?.id && row.revision === scope.selected.revision;
    return { row, index, relevance: (selected ? 256 : 0) + (dated ? 64 : 0) + (linked ? 32 : 0) +
      terms.filter((term) => text.includes(term)).length };
  }).sort((a, b) => b.relevance - a.relevance || a.index - b.index);
  const priority = [...ranked.slice(0, 8).map(({ row }) => row), ...pool.slice(0, 4), ...ranked.map(({ row }) => row)];
  const candidates: GrowthCandidate[] = [];
  let bytes = 2;
  for (const row of new Map(priority.map((entry) => [entry.id, entry])).values()) {
    if (!canGroundWorkEvidence(row.actionQuote)) continue;
    const candidate: GrowthCandidate = {
      id: row.id, revision: row.revision, domain: row.domain, actionQuote: row.actionQuote,
      outcomeRecorded: row.outcomeQuote !== null, observedOn: row.observedOn?.toISOString().slice(0, 10) ?? null,
      reportDay: row.reportDay, createdAt: row.createdAt.toISOString(), modelId: row.modelId, source: "user_report"
    };
    const size = Buffer.byteLength(JSON.stringify(candidate), "utf8") + 1;
    if (bytes + size > 8192) continue;
    candidates.push(candidate);
    bytes += size;
    if (candidates.length === 12) break;
  }
  return candidates;
}
