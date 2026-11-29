import {
  PERSONAL_HABIT_FIT_VERSION,
  type AdaptationVerdict,
  type HabitRateKey,
  type HabitStateParameters,
  type PersonalHabitFit
} from "@stepmark/core";
import type { Prisma } from "@/generated/prisma/client";
import type { QuantModelDefinition } from "./quant-models";
import { ensureModelVersion, refreshHabitShadowSnapshot } from "./quant-snapshots";

const DAY = 86_400_000;

export type HabitFitAiStatus = "proposed" | "no_change" | "unavailable" | "insufficient_evidence";
export type HabitFitDecision = "ADOPT" | "REJECT" | "INCONCLUSIVE";

/** What to persist for one fit, or null when the holdout is too small to consume. */
export type HabitFitPlan = {
  scoredDays: number;
  persist: {
    applied: boolean;
    changedKeys: HabitRateKey[];
    persistedKeys: HabitRateKey[];
    status: "ACTIVE" | "CANDIDATE" | "REJECTED";
  } | null;
};

export type HabitChatShadow = { result: PersonalHabitFit; scoredDays: number };
export type HabitLayerSnapshot = {
  mean: number;
  sd: number;
  weights: { global: number; user: number; subject: number };
  source: "global" | "user" | "subject";
};
export type HabitAdaptationRecord = {
  verdict: AdaptationVerdict;
  modelId: string;
  promptVersion: string;
  durationMs: number;
  jobId?: string;
};

export type WriteHabitFitInput = {
  userId: string;
  habitId: string;
  definition: QuantModelDefinition;
  baseline: QuantModelDefinition;
  result: PersonalHabitFit;
  plan: NonNullable<HabitFitPlan["persist"]>;
  scoredDays: number;
  aiStatus: HabitFitAiStatus;
  incumbent: HabitStateParameters;
  shadow?: HabitChatShadow;
  adaptation?: HabitAdaptationRecord;
  layers?: Partial<Record<HabitRateKey, HabitLayerSnapshot>>;
};

function asDate(ms: number | null): Date | null {
  return ms === null ? null : new Date(ms);
}

/**
 * Pure promotion bookkeeping: adoption replaces only keys that actually moved,
 * whereas rejected or unproven candidates stay visible but never become ACTIVE.
 */
export function planHabitFitPersistence(
  result: PersonalHabitFit,
  incumbent: HabitStateParameters
): HabitFitPlan {
  const scoredDays = new Set(result.predictions.map((row) => Math.floor(row.atMs / DAY))).size;
  // Smaller holdouts remain available for the next run instead of being consumed.
  if (!result.candidate || scoredDays < 8) return { scoredDays, persist: null };
  const changedKeys = result.candidateKeys.filter(
    (key) => Math.abs(result.parameters[key] - incumbent[key]) >= 0.005
  );
  const applied = result.validation.decision === "ADOPT" && changedKeys.length > 0;
  return {
    scoredDays,
    persist: {
      applied,
      changedKeys,
      persistedKeys: applied ? changedKeys : result.candidateKeys,
      status: applied
        ? "ACTIVE"
        : result.validation.decision === "REJECT"
          ? "REJECTED"
          : "CANDIDATE"
    }
  };
}

/** Writes parameters, the validation record and—only on adoption—the shadow snapshot. */
export async function writeHabitFit(
  tx: Pick<
    Prisma.TransactionClient,
    | "personalModelParameter"
    | "modelValidationRun"
    | "modelVersion"
    | "quantStateSnapshot"
    | "habitReflection"
    | "modelFitProposal"
  >,
  input: WriteHabitFitInput
) {
  const { result, plan, aiStatus, incumbent } = input;
  const estimates = result.candidateKeys.map((key) => ({
    parameterKey: key,
    value: result.parameters[key],
    posteriorSd: result.source === "math" ? (result.fit.posteriorSd[key] ?? null) : null
  }));
  const candidateModel = await ensureModelVersion(tx, input.definition);
  const baselineModel = await ensureModelVersion(tx, input.baseline);
  const modelScope = {
    userId: input.userId,
    scopeType: "habit",
    scopeId: input.habitId,
    modelVersionId: candidateModel.id
  };
  if (plan.applied) {
    await tx.personalModelParameter.updateMany({
      where: { ...modelScope, parameterKey: { in: plan.changedKeys }, status: "ACTIVE" },
      data: { status: "SUPERSEDED", reason: "validated_personal_fit" }
    });
  }
  await tx.personalModelParameter.createMany({
    data: estimates
      .filter((estimate) => plan.persistedKeys.includes(estimate.parameterKey))
      .map((estimate) => ({
        ...modelScope,
        ...estimate,
        priorMean: input.layers?.[estimate.parameterKey]?.mean ?? null,
        priorSd: input.layers?.[estimate.parameterKey]?.sd ?? null,
        evidenceCount: result.fit.evidenceCount,
        fittedThrough: asDate(result.window.trainThrough),
        status: plan.status,
        reason: result.validation.reason
      }))
  });
  await tx.modelValidationRun.create({
    data: {
      userId: input.userId,
      subjectType: "habit",
      subjectId: input.habitId,
      candidateModelVersionId: candidateModel.id,
      baselineModelVersionId: baselineModel.id,
      trainFrom: asDate(result.window.trainFrom),
      trainThrough: asDate(result.window.trainThrough),
      testFrom: asDate(result.window.testFrom),
      testThrough: asDate(result.window.testThrough),
      metrics: {
        observationSource: "self_rating",
        candidate: result.candidate,
        baselines: result.baselines,
        holdoutCount: result.holdoutCount,
        scoredDays: input.scoredDays,
        fitterVersion: PERSONAL_HABIT_FIT_VERSION,
        source: result.source,
        aiStatus,
        estimates,
        incumbent: { alpha: incumbent.alpha, beta: incumbent.beta, rho: incumbent.rho },
        layers: input.layers ?? null
      },
      decision: result.validation.decision,
      reason: result.validation.reason,
      rollbackModelVersionId: baselineModel.id
    }
  });
  if (plan.applied) {
    await refreshHabitShadowSnapshot({
      db: tx,
      userId: input.userId,
      habitId: input.habitId
    });
  }
  if (input.shadow) {
    const shadow = input.shadow.result;
    await tx.modelValidationRun.create({
      data: {
        userId: input.userId,
        subjectType: "habit",
        subjectId: input.habitId,
        candidateModelVersionId: candidateModel.id,
        baselineModelVersionId: baselineModel.id,
        trainFrom: asDate(shadow.window.trainFrom),
        trainThrough: asDate(shadow.window.trainThrough),
        testFrom: asDate(shadow.window.testFrom),
        testThrough: asDate(shadow.window.testThrough),
        metrics: {
          observationSource: "chat_coded",
          candidate: shadow.candidate,
          baselines: shadow.baselines,
          holdoutCount: shadow.holdoutCount,
          scoredDays: input.shadow.scoredDays,
          fitterVersion: PERSONAL_HABIT_FIT_VERSION,
          source: shadow.source,
          // Shadow evidence never authorizes adoption of parameters.
          adoptionAllowed: false,
          backtestDecision: shadow.validation.decision
        },
        decision: "INCONCLUSIVE",
        reason: `shadow_chat_coded:${shadow.validation.reason}`,
        rollbackModelVersionId: baselineModel.id
      }
    });
  }
  if (input.adaptation) {
    await tx.modelFitProposal.create({
      data: {
        userId: input.userId,
        jobId: input.adaptation.jobId ?? null,
        subjectType: "habit",
        subjectId: input.habitId,
        aiModelId: input.adaptation.modelId.slice(0, 100),
        promptVersion: input.adaptation.promptVersion.slice(0, 60),
        request: input.adaptation.verdict.request as unknown as Prisma.InputJsonValue,
        outcome: {
          accepted: input.adaptation.verdict.accepted,
          reasons: input.adaptation.verdict.reasons,
          decision: result.validation.decision,
          reason: result.validation.reason,
          changedKeys: plan.changedKeys,
          applied: plan.applied
        },
        accepted: input.adaptation.verdict.accepted,
        durationMs: Math.max(0, Math.round(input.adaptation.durationMs))
      }
    });
  }
}
