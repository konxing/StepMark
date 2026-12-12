import { abilityCatalog, abilityCodes, abilityGrowthCatalogVersion, abilityGrowthModelCode, abilityGrowthParameters, abilityGrowthScopeKey,
  onlineForecastPolicy, summarizeAbilityGrowth, weeklyTaskFormLabels, type AbilityGrowthScope, type AbilityGrowthState } from "@stepmark/core";
import type { AbilityScoreSummary } from "@stepmark/contracts";
import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { z } from "zod";
import { ABILITY_GROWTH_DEFERRED, ABILITY_GROWTH_JOB, ABILITY_GROWTH_VERSION, enqueueAbilityGrowthUpdates } from "./ability-growth-enqueue";
import { NATURAL_ABILITY_ASSESSMENT_DEFERRED, NATURAL_ABILITY_ASSESSMENT_JOB, NATURAL_ABILITY_ASSESSMENT_MODEL } from "./ability-assessment-enqueue";
import { dateKey, growthLocalDate } from "./ability-growth-date";
import { needsPracticeBudgetReplay, readGrowthSnapshot } from "./ability-growth-snapshot";
import { abilityGrowthComparisonPolicy } from "./ability-growth-replay-policy";
import { abilityLinksFromAssociations, readAbilityPracticeSources } from "./habit-training-evidence";
import { currentAbilityAssessmentProtocol } from "./ability-assessment-protocol";

const modelWhere = { code: abilityGrowthModelCode, version: ABILITY_GROWTH_VERSION };
const assistanceLabels: Record<string, string> = { independent: "独立完成", tool_assisted: "工具辅助", ai_assisted: "AI 协作" };
const difficultyLabels: Record<string, string> = { easy: "基础任务", moderate: "常规任务", hard: "高要求任务" };

function describeWeeklyMaterials({ repeated, newIndependent }: { repeated: number; newIndependent: number }) {
  const counts = [
    repeated && `同材料复练 ${repeated} 次`,
    newIndependent && `新材料独立表现 ${newIndependent} 次`
  ].filter(Boolean).join("，");
  return `近 7 天可核对的作答中，${counts}。` + (newIndependent
    ? "新材料指在这项能力的可核对记录中首次出现的题目或原文。"
    : "复练成绩计入周变化，换题后的表现还需单独验证。");
}

export function describeScoreBasis(summary: Pick<ReturnType<typeof summarizeAbilityGrowth>,
  "displayScope" | "performanceBase" | "pendingPractice" | "independentTaskCount" | "observedDayCount">) {
  const { displayScope, performanceBase, pendingPractice, independentTaskCount, observedDayCount } = summary;
  if (!displayScope || performanceBase === null) return null;
  const assistance = assistanceLabels[displayScope.assistance] ?? "辅助条件未知";
  return {
    conditions: `${assistance} · ${independentTaskCount} ${displayScope.referenceScope === "written_communication" ? "次作答" : "个任务"} · ${observedDayCount} 天`,
    breakdown: pendingPractice > 0
      ? `任务表现 ${performanceBase.toFixed(2)} · 练习预测 ${pendingPractice < 0.005 ? "不足 0.01" : "+" + pendingPractice.toFixed(2)}（待验证）`
      : null
  };
}

const mae = z.object({ mae: z.number() });
const indexValue = z.number().min(0).max(100);
const onlineCheck = z.object({
  version: z.literal(onlineForecastPolicy.version), count: z.literal(8),
  currentMae: indexValue, combinedMae: indexValue, medianMae: indexValue, lastMae: indexValue,
  bestSmoothingMae: indexValue, supported: z.boolean(), next: indexValue.nullable()
}).refine(check => check.supported === (check.next !== null));
const reviewTargets = z.object({ abilityCodes: z.array(z.enum(abilityCodes)) });
const reviewOutcome = z.object({ assessmentCount: z.number().int().nonnegative(),
  assessmentNotice: z.object({ code: z.string().max(80), message: z.string().max(240) }).nullable() });
export const abilityGrowthValidationMetrics = z.object({
  mode: z.literal("within_user"), inputRevisionHash: z.string(), comparisonKey: z.string().nullable(), targetCount: z.number(),
  comparisonPolicy: z.literal(abilityGrowthComparisonPolicy),
  online: onlineCheck.nullable(), matchedForm: z.enum(["short_answer", "multi_source_analysis"]).nullable(),
  practicePairs: z.number(), supported: z.boolean(),
  holdout: z.object({ legacyMedian: mae, noPractice: mae, engineeringPrior: mae,
    lastComparable: mae.optional(), recentThreeMedian: mae.optional(), currentModel: mae.optional(), selected: mae.optional() }).nullable(),
  admission: z.object({ rule: z.object({ version: z.literal("simple-baselines-forward-v1") }), supported: z.boolean() }).nullable().optional() });

function sameScope(a: AbilityGrowthScope, b: AbilityGrowthScope) {
  return abilityGrowthScopeKey(a) === abilityGrowthScopeKey(b);
}

/** Reinterpreting the same saved performance is an estimate revision, not a new gain. */
export function projectAbilityPerformanceChange(delta: AbilityScoreSummary["delta"],
  trend: NonNullable<AbilityScoreSummary["trend"]>,
  options: { reason: string | null; scopeChanged: boolean }) {
  const revising = options.scopeChanged || options.reason === "source_correction" || options.reason === "model_revision";
  return revising ? { delta: { value: null, window: "7d" as const, comparable: false }, trend: [] }
    : { delta, trend: delta.comparable ? trend : [] };
}

function scopeDetails(code: AbilityScoreSummary["abilityCode"], scope: AbilityGrowthScope) {
  const task = abilityCatalog[code].referenceScopes.find(({ code: key }) => scope.referenceScope === key)?.label ?? "历史任务范围";
  const protocolId = scope.assessmentProtocolId ?? "legacy:unattributed";
  return { rubricVersion: scope.rubricVersion, difficulty: scope.difficulty, assistance: scope.assistance,
    assessmentProtocolId: protocolId,
    assessmentLabel: `${protocolId.startsWith("legacy:") ? "历史评分" : "评分版本"} ${protocolId.slice(-6)}`,
    referenceScope: scope.referenceScope, label: [task, difficultyLabels[scope.difficulty], assistanceLabels[scope.assistance]].filter(Boolean).join(" · ") };
}

export async function readAbilityGrowthSummaries(db: PrismaClient, userId: string, asOf: Date, options: {
  details?: boolean;
  currentOnly?: boolean;
  comparisonKey?: string | null;
} = {}): Promise<AbilityScoreSummary[]> {
  const activeProtocols = new Map(abilityCodes.map((code) => [code, currentAbilityAssessmentProtocol(code)?.id ?? null]));
  return db.$transaction(async (tx) => {
    const model = await tx.modelVersion.findUnique({ where: { code_version: modelWhere }, select: { id: true } });
    const [rows, jobs, activeReviews] = await Promise.all([
      tx.$queryRaw<{ subjectId: string; state: Prisma.JsonValue }[]>`
        SELECT DISTINCT ON (s."subjectId") s."subjectId", s."state" FROM "QuantStateSnapshot" s
        JOIN "ModelVersion" m ON m."id" = s."modelVersionId"
        WHERE s."userId" = ${userId}::uuid AND s."subjectType" = 'ability' AND m."code" = ${abilityGrowthModelCode}
        ORDER BY s."subjectId", s."calculatedAt" DESC, s."id" DESC
      `,
      tx.modelFitJob.findMany({ where: { userId, subjectType: "ability", jobType: ABILITY_GROWTH_JOB,
        modelCode: abilityGrowthModelCode, subjectId: { in: [...abilityCodes] },
        dedupeKey: { startsWith: `ability-growth:${ABILITY_GROWTH_VERSION}:` } },
        select: { subjectId: true, status: true, requestedRevision: true, lastError: true, requestSource: true } }),
      tx.modelFitJob.findMany({ where: { userId, jobType: NATURAL_ABILITY_ASSESSMENT_JOB, modelCode: NATURAL_ABILITY_ASSESSMENT_MODEL,
        cancelRequestedAt: null, OR: [{ status: { in: ["PENDING", "CLAIMED"] } },
          { status: "SKIPPED", lastError: NATURAL_ABILITY_ASSESSMENT_DEFERRED },
          { status: "DONE", updatedAt: { gte: new Date(asOf.getTime() - 7 * 86_400_000) },
            result: { path: ["assessmentCount"], gte: 0 } }] },
        orderBy: { updatedAt: "desc" }, take: 64, select: { inputPayload: true, status: true, result: true } })
    ]);
    const byCode = new Map(rows.map(({ subjectId, state }) => [subjectId, readGrowthSnapshot(state)]));
    const jobsByCode = new Map(jobs.map((job) => [job.subjectId, job]));
    // Existing users get a deterministic rebuild through the same durable queue.
    // Never present a mixed version-1 snapshot as a version-2 score meanwhile.
    const needsRebuild = new Set(rows.filter(({ subjectId }) => {
      const snapshot = byCode.get(subjectId);
      const activeProtocolId = activeProtocols.get(subjectId as typeof abilityCodes[number]) ?? null;
      return !snapshot || needsPracticeBudgetReplay(snapshot) ||
        (activeProtocolId !== null && snapshot.assessmentProtocolId !== activeProtocolId);
    }).map(({ subjectId }) => subjectId));
    const requeue = [...needsRebuild].filter((code) => !jobsByCode.has(code) || jobsByCode.get(code)?.status === "DONE");
    if (requeue.length) await enqueueAbilityGrowthUpdates(tx, { userId, abilityCodes: requeue, source: "model_revision" });
    const awaitingReview = new Set(activeReviews.flatMap(({ inputPayload, status }) => status !== "DONE"
      ? reviewTargets.safeParse(inputPayload).data?.abilityCodes ?? [] : []));
    const reviewNotices = new Map<string, string | null>();
    const pendingAttributionCodes = new Set<string>();
    for (const review of activeReviews) {
      if (review.status !== "DONE") continue;
      const result = reviewOutcome.safeParse(review.result).data;
      if (!result) continue;
      for (const code of reviewTargets.safeParse(review.inputPayload).data?.abilityCodes ?? []) {
        if (!reviewNotices.has(code)) {
          const pendingAttribution = result.assessmentNotice?.code === "hypothesis_attribution_pending";
          if (pendingAttribution) pendingAttributionCodes.add(code);
          reviewNotices.set(code, result.assessmentCount === 0 || pendingAttribution ? result.assessmentNotice?.message ?? null : null);
        }
      }
    }
    const recentIds = options.details ? rows.flatMap(({ subjectId }) => {
      const job = jobsByCode.get(subjectId);
      return job && job.status !== "DONE" ? [] : byCode.get(subjectId)?.recentEvidence.map(({ id }) => id) ?? [];
    }) : [];
    const [evidence, habits, practices, runs] = await Promise.all([
      recentIds.length ? tx.workEvidence.findMany({ where: { userId, id: { in: recentIds }, reviewStatus: { not: "rejected" } },
        select: { id: true, revision: true, observedOn: true, subdimension: true, assistanceLevel: true,
          actionQuote: true, rubric: true, behaviorLevel: true } }) : [],
      options.details ? tx.habit.findMany({ where: { userId, archivedAt: null,
        associations: { some: { constructCode: { in: abilityCodes.map((code) => abilityCatalog[code].constructCode) } } } },
        select: { id: true, title: true, associations: { select: { constructCode: true, revision: true, updatedAt: true, context: true } } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }] }) : [],
      options.details ? readAbilityPracticeSources(tx, userId) : [],
      options.details && model ? tx.$queryRaw<{ subjectId: string; metrics: Prisma.JsonValue }[]>`
        SELECT DISTINCT ON ("subjectId") "subjectId", "metrics" FROM "ModelValidationRun"
        WHERE "userId" = ${userId}::uuid AND "subjectType" = 'ability' AND "candidateModelVersionId" = ${model.id}::uuid
        ORDER BY "subjectId", "createdAt" DESC, "id" DESC
      ` : []
    ]);
    const evidenceById = new Map(evidence.map((item) => [item.id, item]));
    const validationByCode = new Map(runs.map(({ subjectId, metrics }) => [subjectId, abilityGrowthValidationMetrics.safeParse(metrics)]));
    return abilityCodes.flatMap<AbilityScoreSummary>((abilityCode) => {
      const activeProtocolId = activeProtocols.get(abilityCode) ?? null;
      const { subdimensions } = abilityCatalog[abilityCode];
      const snapshot = byCode.get(abilityCode);
      const day = growthLocalDate(asOf, snapshot?.clock);
      const state: AbilityGrowthState = snapshot?.growth ?? { formatVersion: 1, abilityCode, modelVersion: ABILITY_GROWTH_VERSION,
        catalogVersion: abilityGrowthCatalogVersion, parameters: abilityGrowthParameters, evidenceThrough: null,
        tracks: [], pendingPractice: 0, displayScope: null, displaySubdimension: null };
      const selected = options.comparisonKey ? state.tracks.find(({ key }) => key === options.comparisonKey) : undefined;
      const summary = summarizeAbilityGrowth(state, day, selected ?? (needsRebuild.has(abilityCode) ? null : undefined));
      const tracks = state.tracks.flatMap((track) => track.performanceBase === null ? [] : [{
        subdimension: track.subdimension, label: subdimensions.find(({ code }) => code === track.subdimension)?.label ?? track.subdimension,
        score: track.performanceBase + track.pendingPractice, performanceBase: track.performanceBase, pendingPractice: track.pendingPractice,
        comparisonKey: track.key, scope: scopeDetails(abilityCode, track)
      }]);
      const scope = summary.displayScope ? scopeDetails(abilityCode, summary.displayScope) : null;
      const job = jobsByCode.get(abilityCode);
      const awaitingRequeue = job?.status === "CANCELLED" && job.lastError === "cancelled_by_owner";
      const updating = requeue.includes(abilityCode) || awaitingReview.has(abilityCode) || (job !== undefined && (job.status === "PENDING" || job.status === "CLAIMED" ||
        (job.status === "SKIPPED" && job.lastError === ABILITY_GROWTH_DEFERRED))) || awaitingRequeue;
      const visibleEvidence = snapshot?.recentEvidence.flatMap(({ id, key, revision }) => {
        const row = evidenceById.get(id);
        if (!row?.observedOn || row.revision !== revision || row.behaviorLevel === null) return [];
        const label = subdimensions.find(({ code, label: name }) => row.subdimension === code || row.subdimension === name)?.label;
        return [{ id, comparisonKey: key, label: label ?? row.subdimension ?? summary.title, observedOn: dateKey(row.observedOn),
          rubric: row.rubric, level: row.behaviorLevel, excerpt: row.actionQuote, assistance: row.assistanceLevel }];
      }) ?? [];
      const relatedHabits = habits.flatMap((habit) => {
        const links = abilityLinksFromAssociations(habit.associations).filter((link) => link.abilityCode === abilityCode);
        if (!links.length) return [];
        const latest = practices.find((practice) => practice.habitId === habit.id && practice.targets.some((target) => target.abilityCode === abilityCode));
        return [{ id: habit.id, title: habit.title, reason: links.map((link) => link.reason).join("；"), lastPracticeOn: latest?.localDate ?? null }];
      });
      const comparison = validationByCode.get(abilityCode)?.data;
      const current = !updating && !summary.stale && !needsRebuild.has(abilityCode) && (!job || job.status === "DONE");
      if (options.currentOnly && !current) return [];
      const metrics = comparison?.inputRevisionHash === snapshot?.inputRevisionHash &&
        comparison?.comparisonKey === summary.displayedTrack?.comparisonKey ? comparison : undefined;
      const validation = { mode: "within_user", targetCount: metrics?.targetCount ?? 0, practicePairs: metrics?.practicePairs ?? 0,
        online: current ? metrics?.online ?? null : null,
        matchedLabel: [summary.displayedTrack?.label, metrics?.matchedForm && weeklyTaskFormLabels[metrics.matchedForm],
          scope?.label].filter(Boolean).join(" · "),
        decision: !metrics?.holdout || !metrics.admission ? "insufficient" : metrics.admission.supported ? "candidate" : "no_improvement",
        legacyMae: metrics?.holdout?.legacyMedian.mae ?? null, noPracticeMae: metrics?.holdout?.noPractice.mae ?? null,
        practiceMae: metrics?.holdout?.engineeringPrior.mae ?? null,
        lastComparableMae: metrics?.holdout?.lastComparable?.mae ?? null,
        recentThreeMedianMae: metrics?.holdout?.recentThreeMedian?.mae ?? null,
        currentModelMae: metrics?.holdout?.currentModel?.mae ?? null,
        selectedMae: metrics?.holdout?.selected?.mae ?? null,
        admissionRuleVersion: metrics?.admission?.rule.version ?? null } as const;
      const { displayScope: _scope, performanceBase: _base, lastChange, weeklyComparison, taskCoverageNote, ...publicSummary } = summary;
      const performanceChange = projectAbilityPerformanceChange(summary.delta, weeklyComparison?.trend ?? [], {
        reason: snapshot?.reason ?? null,
        scopeChanged: Boolean(selected && state.displayScope && !sameScope(selected, state.displayScope))
      });
      const separateSeries = state.tracks.some((track) => activeProtocolId !== null && track.assessmentProtocolId !== activeProtocolId) ||
        new Set(state.tracks.map((track) => track.assessmentProtocolId)).size > 1;
      const versionNote = separateSeries || needsRebuild.has(abilityCode)
        ? `${summary.note} 评分方式已变化，各版本分开积累和查看，不比较跨版本涨跌。` : summary.note;
      const note = !performanceChange.delta.comparable
        ? `${versionNote} ${weeklyComparison ? "当前为范围或估计更新，不计作新的表现变化。"
          : "最近 7 天和此前 7 天缺少足够的同类任务，暂不比较表现变化。"}` : versionNote;
      const assessmentNotice = (summary.overallScore === null || pendingAttributionCodes.has(abilityCode)) && !updating
        ? reviewNotices.get(abilityCode) : null;
      return { ...publicSummary, scope, scoreBasis: describeScoreBasis(summary), tracks: options.details ? tracks : [], updating, trend: performanceChange.trend,
        model: { code: abilityGrowthModelCode, version: ABILITY_GROWTH_VERSION, validationLevel: "engineering_prior", calibrated: false },
        displayedTrack: summary.displayedTrack ? { ...summary.displayedTrack, assistance: scope?.assistance ?? "unknown" } : null,
        pendingPractice: summary.displayedTrack ? summary.pendingPractice : null,
        delta: performanceChange.delta,
        ...(taskCoverageNote && current ? { taskCoverageNote } : {}),
        ...(options.details && current && performanceChange.delta.comparable && weeklyComparison?.materials
          ? { weeklyMaterialNote: describeWeeklyMaterials(weeklyComparison.materials) } : {}),
        ...(performanceChange.delta.comparable && weeklyComparison ? { weeklyTaskForms: weeklyComparison.taskForms, weeklyDimensions: weeklyComparison.dimensions } : {}),
        lastChangeReason: selected && state.displayScope && !sameScope(selected, state.displayScope) ? "scope_change" :
          snapshot?.reason === "source_correction" || snapshot?.reason === "model_revision" ? snapshot.reason : lastChange?.reason ?? null,
        note: job?.status === "FAILED" || job?.status === "CANCELLED"
          ? `${note} 最新更新暂未完成。` : note,
        ...(assessmentNotice ? { note: `${note} ${assessmentNotice}` } : {}),
        evidence: visibleEvidence, relatedHabits, ...(options.details && metrics ? { validation } : {}) };
    });
  }, { isolationLevel: "RepeatableRead" });
}
