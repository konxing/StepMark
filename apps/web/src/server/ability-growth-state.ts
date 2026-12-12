import { abilityCatalog, abilityGrowthCatalogVersion, abilityGrowthModelCode, abilityGrowthParameters, groupAbilityGrowthObservations,
  replayAbilityGrowth, type AbilityCode } from "@stepmark/core";
import { Prisma } from "@/generated/prisma/client";
import { ABILITY_GROWTH_JOB, ABILITY_GROWTH_VERSION } from "./ability-growth-enqueue";
import { dateKey } from "./ability-growth-date";
import { readGrowthInputs } from "./ability-growth-input";
import { needsPracticeBudgetReplay, readGrowthSnapshot, type GrowthSnapshot } from "./ability-growth-snapshot";
import { assessWithinUserGrowth, saveWithinUserGrowthComparison } from "./research/ability-growth-within-user";
import { finishClaim } from "./model-fit/job-store";
import type { JobHandler, JobLease, QueueAttempt } from "./model-fit/contracts";
import { ABILITY_GROWTH_MODEL } from "./quant-models";
import { ensureModelVersion } from "./quant-snapshots";
import { abilityPracticeParameterReason } from "./ability-assessment-protocol";
import { abilityGrowthParameterVersion } from "./ability-growth-replay-policy";

function prepareGrowth({ db, job, fence }: QueueAttempt) {
  const abilityCode = job.subjectId as AbilityCode;
  const subject = { userId: job.userId, subjectType: "ability", subjectId: abilityCode };
  const lease: JobLease = { id: job.id, status: "CLAIMED", attempts: fence.attempt, leaseToken: fence.leaseToken };
  async function run(asOf: Date) {
    const model = await ensureModelVersion(db, ABILITY_GROWTH_MODEL);
    const closed = await db.$transaction(async (tx) => {
      const inputs = await readGrowthInputs(tx, job.userId, abilityCode, asOf);
      const protocolId = inputs.assessmentProtocolId ?? "legacy:unattributed";
      const [previousRow, practiceGain, holdout] = await Promise.all([
        tx.quantStateSnapshot.findFirst({ where: { ...subject, modelVersionId: model.id },
          orderBy: [{ calculatedAt: "desc" }, { id: "desc" }], select: { state: true } }),
        tx.personalModelParameter.findFirst({ where: { userId: job.userId, modelVersionId: model.id,
          scopeType: "ability", scopeId: abilityCode, parameterKey: "practiceGain", status: "ACTIVE",
          reason: abilityPracticeParameterReason(protocolId),
          value: { in: [0, 0.05, 0.10, 0.20] } }, select: { id: true, value: true } }),
        // A policy upgrade invalidates old metrics, but the holdout days have
        // still been seen. Keep the latest boundary across policy versions.
        tx.modelValidationRun.findFirst({ where: { ...subject, candidateModelVersionId: model.id, testThrough: { not: null },
          metrics: { path: ["assessmentProtocolId"], equals: protocolId } },
          orderBy: [{ testThrough: "desc" }, { id: "desc" }], select: { testThrough: true } })
      ]);
      return { inputs, previous: previousRow ? readGrowthSnapshot(previousRow.state) : null, practiceGain,
        previousHoldoutThrough: holdout?.testThrough ? dateKey(holdout.testThrough) : null };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    fence.signal.throwIfAborted();
    const { inputs, previous, practiceGain, previousHoldoutThrough } = closed;
    const parameters = { ...abilityGrowthParameters, practiceGain: practiceGain?.value ?? abilityGrowthParameters.practiceGain };
    const parameterVersion = abilityGrowthParameterVersion(inputs.assessmentProtocolId, practiceGain?.id, parameters.practiceGain);
    const sameInputs = previous?.inputRevisionHash === inputs.inputRevisionHash && previous.parameterVersion === parameterVersion &&
      !needsPracticeBudgetReplay(previous);
    const observations = inputs.observations.map(({ availableAtMs: _availableAt, sourceRefs: _refs, excerpt: _excerpt, clock: _clock, ...row }) => row);
    const priorScope = previous?.growth.displaySubdimension ? previous.growth.displayScope : null;
    const hasWeeklyEvidence = previous?.growth.tracks.every(track =>
      track.weeklyEvidence?.every(day => day.materialAttempts !== undefined));
    const growth = sameInputs && hasWeeklyEvidence ? previous.growth : replayAbilityGrowth({ abilityCode, ...inputs, observations, parameters,
      displayScope: priorScope, displaySubdimension: previous?.growth.displaySubdimension ?? null });
    const grouped = groupAbilityGrowthObservations(abilityCode, observations, inputs.throughDate);
    const evidenceThrough = grouped.map(({ localDate }) => localDate).sort().at(-1) ?? null;
    const recentByTrack = new Map<string, GrowthSnapshot["recentEvidence"]>();
    for (const { key, rows } of grouped.sort((a, b) => b.localDate.localeCompare(a.localDate))) {
      const recent = recentByTrack.get(key) ?? [];
      recent.push(...rows.slice(0, 3 - recent.length).map(({ id, revision }) => ({ id, key, revision: revision ?? 0 })));
      recentByTrack.set(key, recent);
    }
    const reason = sameInputs ? previous.reason :
      (job.requestSource === "model_revision" || (previous && (previous.parameterVersion !== parameterVersion ||
        previous.assessmentProtocolId !== inputs.assessmentProtocolId))) ? "model_revision" :
      job.requestSource === "correction" ? "source_correction" :
      inputs.performanceRevisionHash !== previous?.performanceRevisionHash && evidenceThrough ? "new_performance" :
      inputs.practices.length ? "practice_prediction" : null;
    const snapshot: GrowthSnapshot = {
      formatVersion: 1, modelVersion: ABILITY_GROWTH_VERSION, catalogVersion: abilityGrowthCatalogVersion, practiceBudgetVersion: 2,
      parameterVersion, inputRevisionHash: inputs.inputRevisionHash, performanceRevisionHash: inputs.performanceRevisionHash,
      assessmentProtocolId: inputs.assessmentProtocolId,
      evidenceThrough, growth, clock: inputs.clock, jobRevision: job.requestedRevision, reason, recentEvidence: [...recentByTrack.values()].flat()
    };
    const comparison = sameInputs ? null : assessWithinUserGrowth(abilityCode, inputs, growth, previousHoldoutThrough);
    return { model, snapshot, comparison };
  }
  return {
    run,
    completion(value, now) {
      const { model, snapshot, comparison } = value as Awaited<ReturnType<typeof run>>;
      const data = { result: { inputRevisionHash: snapshot.inputRevisionHash, evidenceThrough: snapshot.evidenceThrough },
        modelVersion: ABILITY_GROWTH_VERSION, parameterVersion: snapshot.parameterVersion, engineVersion: "typescript",
        evidenceRevisionHash: snapshot.inputRevisionHash, schemaVersion: 1 };
      return { data, commit: () => db.$transaction(async (tx) => {
        fence.signal.throwIfAborted();
        const completed = await finishClaim(tx, { job, lease }, { data, requireJobIdentity: true,
          authorizedOwner: { deletedAt: null } }, now);
        if (completed.count !== 1) return completed;
        await tx.quantStateSnapshot.create({ data: { ...subject, modelVersionId: model.id,
          state: snapshot as unknown as Prisma.InputJsonValue,
          calculatedAt: now, evidenceThrough: snapshot.evidenceThrough ? new Date(snapshot.evidenceThrough) : null } });
        if (comparison) await saveWithinUserGrowthComparison(tx, { ...subject, candidateModelVersionId: model.id,
          comparison, inputRevisionHash: snapshot.inputRevisionHash });
        return completed;
      }) };
    }
  } satisfies ReturnType<JobHandler["prepare"]>;
}

export const abilityGrowthJobHandler: JobHandler = {
  matches: (job) => job.subjectType === "ability" && job.modelCode === abilityGrowthModelCode &&
    Object.hasOwn(abilityCatalog, job.subjectId) && job.inputPayload !== null &&
    typeof job.inputPayload === "object" && !Array.isArray(job.inputPayload) &&
    job.inputPayload.modelVersion === ABILITY_GROWTH_VERSION,
  available: true,
  prepare: prepareGrowth
};

export { ABILITY_GROWTH_JOB };
