import type { Prisma, PrismaClient } from "@/generated/prisma/client";
import { proposeHabitModelAdaptation } from "./habit-model-fit-ai";
import { runHabitModelFit, type HabitFitRuntime, type HabitModelFitResult } from "./habit-model-fit-service";
import { executableFitterCodes, HABIT_FITTER_CODE } from "./model-engines";
import type { FitJobFence, JobHandler } from "./model-fit/contracts";
import { readPersonalModelAiConsent, resolveExecutionAiAllowed } from "./personal-model-ai-consent";
import { withAiAdmission } from "./ai-admission";
import { ApiError } from "./security";

export const HABIT_FIT_JOB_TYPES = ["habit_fit", "fit"] as const;
const HABIT_MODEL_CODES = executableFitterCodes("habit");

export type FitRunner = (
  db: PrismaClient,
  input: { userId: string; habitId: string },
  fence?: FitJobFence
) => Promise<HabitModelFitResult>;

function defaultHabitFitRunner(baseRuntime: HabitFitRuntime | undefined): FitRunner {
  return async (db, input, fence) => {
    const scope = fence?.consentScope ?? null;
    const consent = scope === "persistent" ? await readPersonalModelAiConsent(db, input.userId) : null;
    const allowed = resolveExecutionAiAllowed(scope, consent);
    const attemptSignal = fence?.signal
      ? (baseRuntime?.control.signal && baseRuntime.control.signal !== fence.signal
        ? AbortSignal.any([baseRuntime.control.signal, fence.signal])
        : fence.signal)
      : baseRuntime?.control.signal;
    const runtime = baseRuntime && attemptSignal
      ? { ...baseRuntime, control: { ...baseRuntime.control, signal: attemptSignal } }
      : baseRuntime;
    return runHabitModelFit(
      db,
      input,
      allowed
        ? {
            adapt: (summary, feedback) =>
              withAiAdmission(db, "background", attemptSignal, (admission) => proposeHabitModelAdaptation({
                admission,
                summary,
                availableModels: HABIT_MODEL_CODES,
                ...(attemptSignal ? { signal: attemptSignal } : {}),
                ...(consent?.grantedAt ? { beforeSend: async () => {
                  const current = await readPersonalModelAiConsent(db, input.userId);
                  if (!current.granted || current.grantedAt?.getTime() !== consent.grantedAt?.getTime()) {
                    throw new ApiError(409, "PERSONAL_MODEL_AI_CONSENT_CHANGED");
                  }
                } } : {}),
                ...(feedback ? { feedback } : {})
              }))
          }
        : undefined,
      fence,
      runtime
    );
  };
}

export function createHabitFitJobHandler(override: FitRunner | undefined, runtime: HabitFitRuntime | undefined): JobHandler {
  const runFit = override ?? defaultHabitFitRunner(runtime);
  return {
    matches: (job) => job.subjectType === "habit" && job.modelCode === HABIT_FITTER_CODE,
    available: true,
    dailyLimit: { jobTypes: HABIT_FIT_JOB_TYPES, max: 2 },
    commitsDuringRun: true,
    keepResultOnRequeue: true,
    prepare: ({ db, job, fence }) => ({
      run: () => runFit(db, { userId: job.userId, habitId: job.subjectId }, fence),
      completion: (result) => ({ data: { result: result as Prisma.InputJsonValue } })
    })
  };
}
