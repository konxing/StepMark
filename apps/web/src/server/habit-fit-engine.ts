import { preparePersonalHabitFit } from "@stepmark/core";
import { HABIT_FITTER_CODE, modelEngineByCode } from "./model-engines";

type PrepareArgs = Parameters<typeof preparePersonalHabitFit>;

/**
 * Single execution adapter for personal habit fitting. Only a registered
 * executable fitter may run; comparison baselines and research models fail
 * loudly instead of being silently fitted.
 */
export function prepareExecutableHabitFit(code: string, ...args: PrepareArgs) {
  const engine = modelEngineByCode(code);
  if (!engine || engine.kind !== "habit" || engine.role !== "fitter" || !engine.executable) {
    throw new Error(`MODEL_NOT_EXECUTABLE:${code}`);
  }
  return preparePersonalHabitFit(...args);
}

export function prepareHabitModelFit(...args: PrepareArgs) {
  return prepareExecutableHabitFit(HABIT_FITTER_CODE, ...args);
}
