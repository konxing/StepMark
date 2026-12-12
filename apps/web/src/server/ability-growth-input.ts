import { abilityCatalog, abilityGrowthRubricVersion, identifyWrittenWeeklyTaskForm, type AbilityCode, type AbilityGrowthObservation } from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import { readDerivedAssessmentContext } from "./ability-assessment";
import { dateKey, growthLocalDate, type GrowthClock } from "./ability-growth-date";
import { canonicalJsonText, sha256Text } from "./evidence-trace";
import { readAbilityPracticeSources, type AbilityPracticeSource } from "./habit-training-evidence";
import { REPORTED_WORK_RUBRICS } from "./work-evidence";
import { naturalWorkEpisodeKey } from "./work-evidence-identity";
import { readGrowthMetadata } from "./work-evidence-context";
import { writtenMaterialKey } from "./work-material";
import { workEvidenceAssessmentRevision } from "./work-evidence-assessment-revision";
import { currentAbilityAssessmentProtocol, legacyAbilityAssessmentProtocolId } from "./ability-assessment-protocol";

export type AbilityGrowthInputDb = Pick<Prisma.TransactionClient,
  "workEvidence" | "habit" | "habitEvent" | "habitAssociation" | "habitReflection" | "auditLog">;

export type GrowthObservationSource = AbilityGrowthObservation & {
  availableAtMs: number | null;
  excerpt: string;
  sourceRefs: { evidenceId: string; revision: number }[];
  clock: GrowthClock;
};

export function scopePracticeToAvailableAssessment(abilityCode: AbilityCode, practice: AbilityPracticeSource,
  observations: readonly GrowthObservationSource[]): AbilityPracticeSource {
  // A practice is a real event, not another assessor's rating. Assign it once
  // to the latest series available when it was recorded; later reassessment
  // must not copy the same practice into several assessor tracks.
  return { ...practice, targets: practice.targets.map((target) => {
    if (target.abilityCode !== abilityCode || target.assessmentProtocolId) return target;
    const known = observations.filter((row) => row.availableAtMs !== null && row.availableAtMs <= practice.availableAtMs &&
      row.localDate <= practice.localDate && row.subdimension === target.subdimension && row.rubricVersion === target.rubricVersion &&
      row.difficulty === target.difficulty && row.assistance === target.assistance && row.referenceScope === target.referenceScope)
      .sort((a, b) => (b.availableAtMs! - a.availableAtMs!) || b.id.localeCompare(a.id))[0];
    return { ...target, assessmentProtocolId: known?.assessmentProtocolId ?? "legacy:unattributed" };
  }) };
}

export async function readGrowthInputs(db: AbilityGrowthInputDb, userId: string, abilityCode: AbilityCode, asOf: Date) {
  const [rows, practiceSources] = await Promise.all([
    db.workEvidence.findMany({
      where: { userId, createdAt: { lte: asOf }, observedOn: { lte: new Date(asOf.getTime() + 14 * 3_600_000) },
        rubric: { notIn: [...REPORTED_WORK_RUBRICS] }, taskId: { not: null }, behaviorLevel: { gte: 0, lte: 4 },
        reviewStatus: { in: ["user_confirmed", "system_verified", "human_reviewed", "ai_reviewed"] },
        independentContribution: true,
        OR: [{ abilityCode }, { abilityCode: null, domain: abilityCode }] },
      orderBy: { id: "asc" },
      select: { id: true, revision: true, taskId: true, observedOn: true, createdAt: true, subdimension: true,
        behaviorLevel: true, assistanceLevel: true, taskDifficulty: true, reviewStatus: true, rubric: true,
        context: true, actionQuote: true, modelId: true }
    }),
    readAbilityPracticeSources(db, userId)
  ]);
  const derivations = new Map(rows.map((row) => [row.id, readDerivedAssessmentContext(row.context)]));
  const refs = [...new Set([...derivations.values()].flatMap((context) => context?.sourceRefs.map((ref) => ref.evidenceId) ?? []))];
  const revisedLegacyIds = rows.filter((row) => row.revision > 0 && !derivations.get(row.id)).map((row) => row.id);
  const [sources, revisions] = await Promise.all([
    refs.length ? db.workEvidence.findMany({ where: { userId, id: { in: refs }, reviewStatus: { not: "rejected" }, createdAt: { lte: asOf } },
      select: { id: true, revision: true, assessmentRevision: true, taskId: true, actionQuote: true, context: true } }) : [],
    revisedLegacyIds.length ? db.auditLog.findMany({ where: { userId, subject: { in: revisedLegacyIds },
      createdAt: { lte: asOf }, action: { startsWith: "work_evidence." } },
      orderBy: { createdAt: "asc" }, select: { subject: true, createdAt: true, details: true } }) : []
  ]);
  const sourceById = new Map(sources.map((source) => [source.id, source]));
  const revisedAt = new Map(revisions.flatMap(({ subject, createdAt, details }) => {
    const revision = details && typeof details === "object" && !Array.isArray(details) ? details.revision : null;
    return typeof revision === "number" ? [[`${subject}:${revision}`, createdAt.getTime()] as const] : [];
  }));
  const observations: GrowthObservationSource[] = [];
  for (const row of rows) {
    if (!row.taskId || !row.observedOn || row.behaviorLevel === null || !row.subdimension) continue;
    if (row.taskDifficulty !== "easy" && row.taskDifficulty !== "moderate" && row.taskDifficulty !== "hard") continue;
    if (row.assistanceLevel !== "independent" && row.assistanceLevel !== "tool_assisted" && row.assistanceLevel !== "ai_assisted") continue;
    if (row.reviewStatus !== "ai_reviewed" && row.reviewStatus !== "human_reviewed" &&
      row.reviewStatus !== "system_verified" && row.reviewStatus !== "user_confirmed") continue;
    const context = derivations.get(row.id);
    if (row.rubric === abilityGrowthRubricVersion || row.reviewStatus === "ai_reviewed") {
      if (!context || context.rubricVersion !== row.rubric || !context.sourceRefs.length ||
        context.sourceRefs.some(({ evidenceId, revision }) => {
          const source = sourceById.get(evidenceId);
          return !source || workEvidenceAssessmentRevision(source) !== revision;
        })) continue;
    }
    const subdimension = !context && abilityCode === "thinking" && row.subdimension === "logic" ? "logical_reasoning" : row.subdimension;
    const dimension = abilityCatalog[abilityCode].subdimensions.find(({ code, label }) =>
      subdimension === code || (!context && subdimension === label));
    if (!dimension) continue;
    const clock = { ...(context?.timeZone === undefined ? {} : { timeZone: context.timeZone }),
      ...(context?.timezoneOffsetMinutes === undefined ? {} : { timezoneOffsetMinutes: context.timezoneOffsetMinutes }) };
    const localDate = dateKey(row.observedOn);
    if ((context && context.occurredLocalDate !== localDate) || localDate > growthLocalDate(asOf, clock)) continue;
    const source = context?.sourceRefs.length === 1 ? sourceById.get(context.sourceRefs[0]!.evidenceId) : undefined;
    const taskId = source ? naturalWorkEpisodeKey(source) : row.taskId;
    const written = abilityCode === "expression" && context?.referenceScope === "written_communication" ? source : undefined;
    const weeklyTaskForm = written && identifyWrittenWeeklyTaskForm(written.actionQuote);
    const metadata = written && readGrowthMetadata(written.context);
    const materialKey = written && writtenMaterialKey([written.actionQuote, ...(metadata?.materials ?? [])], metadata?.materialKey);
    observations.push({
      id: row.id, revision: row.revision, episodeKey: source ? taskId : context?.episodeKey ?? taskId, taskId,
      localDate, rubricVersion: row.rubric, subdimension: dimension.code,
      assessmentProtocolId: context?.assessmentProtocolId ?? context?.assessmentProtocol?.id ?? legacyAbilityAssessmentProtocolId({
        modelId: context?.modelId ?? row.modelId, rubricVersion: row.rubric, reviewStatus: row.reviewStatus,
        ...(context ? { promptVersion: context.promptVersion, assessmentPolicyVersion: context.assessmentPolicyVersion } : {})
      }),
      level: row.behaviorLevel as 0 | 1 | 2 | 3 | 4, difficulty: row.taskDifficulty, assistance: row.assistanceLevel,
      referenceScope: context?.referenceScope ?? "legacy", evidenceTier: context?.evidenceTier ?? "inspectable_artifact",
      reviewStatus: row.reviewStatus, independentContribution: true, taskContext: context?.taskContext ?? "legacy",
      ...(weeklyTaskForm ? { weeklyTaskForm } : {}),
      ...(materialKey ? { materialKey } : {}),
      ...(materialKey && written && /重做|重写|重答|重新(?:做|写|回答)|复练/u.test(written.actionQuote) ? { reportedRepeat: true } : {}),
      supports: context?.support ?? [],
      availableAtMs: row.revision > 0 ? revisedAt.get(`${row.id}:${row.revision}`) ?? null : row.createdAt.getTime(),
      sourceRefs: context?.sourceRefs ?? [], excerpt: context?.support[0]?.excerpt ?? row.actionQuote, clock
    });
  }
  const eligiblePractices = practiceSources.filter((practice) => practice.availableAtMs <= asOf.getTime() &&
    practice.localDate <= growthLocalDate(asOf, practice));
  const episodes = new Set(eligiblePractices.filter(({ targets }) => targets.some((target) => target.abilityCode === abilityCode))
    .map(({ episodeKey }) => episodeKey));
  const practices = eligiblePractices.filter(({ episodeKey }) => episodes.has(episodeKey))
    .map((practice) => scopePracticeToAvailableAssessment(abilityCode, practice, observations))
    .sort((a, b) => a.id.localeCompare(b.id));
  const latestClock = [...observations.map((row) => ({ availableAtMs: row.availableAtMs ?? 0, ...row.clock })), ...practices]
    .filter(({ timeZone, timezoneOffsetMinutes }) => timeZone !== undefined || timezoneOffsetMinutes !== undefined)
    .sort((a, b) => b.availableAtMs - a.availableAtMs)[0];
  const clock: GrowthClock = {
    ...(latestClock?.timeZone === undefined ? {} : { timeZone: latestClock.timeZone }),
    ...(latestClock?.timezoneOffsetMinutes === undefined ? {} : { timezoneOffsetMinutes: latestClock.timezoneOffsetMinutes })
  };
  const throughDate = [growthLocalDate(asOf, clock), ...observations.map(({ localDate }) => localDate), ...practices.map(({ localDate }) => localDate)]
    .reduce((last, day) => day > last ? day : last);
  // Trend-only annotations must not turn existing observations into a new
  // performance revision or trigger a scoring/parameter change.
  const performanceRevisionHash = sha256Text(canonicalJsonText(observations.map(
    ({ weeklyTaskForm: _weeklyTaskForm, materialKey: _materialKey, reportedRepeat: _reportedRepeat, ...row }) => row
  )));
  const assessmentProtocolId = currentAbilityAssessmentProtocol(abilityCode)?.id ??
    [...observations].sort((a, b) => (b.availableAtMs ?? 0) - (a.availableAtMs ?? 0) || b.id.localeCompare(a.id))[0]?.assessmentProtocolId ?? null;
  const inputRevisionHash = sha256Text(canonicalJsonText({ performanceRevisionHash, practices, assessmentProtocolId }));
  return { observations, practices, throughDate, inputRevisionHash, performanceRevisionHash, clock, assessmentProtocolId };
}

export type GrowthInputs = Awaited<ReturnType<typeof readGrowthInputs>>;
