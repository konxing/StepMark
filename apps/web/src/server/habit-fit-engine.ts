import {
  preparePersonalHabitFit,
  type HabitRateProposal,
  type HabitStateObservation,
  type HabitStateParameters,
  type HabitTrainingSummary,
  type PersonalHabitFit
} from "@stepmark/core";
import { HABIT_FITTER_CODE, modelEngineByCode } from "./model-engines";
import type { NativeExecutionControl, NativeExecutionTrace } from "./native/native-compute-port";

export type HabitFitPrepareOptions = NonNullable<Parameters<typeof preparePersonalHabitFit>[2]>;

export type PreparedExecutableHabitFit = Readonly<{
  canPropose: boolean;
  trainingSummary: () => HabitTrainingSummary;
  evaluate: (proposal?: HabitRateProposal) => Promise<PersonalHabitFit>;
  nativeTraces: () => readonly NativeExecutionTrace[];
}>;

export interface HabitFitNativeEngine {
  readonly engineVersion: string;
  prepare(
    observations: readonly HabitStateObservation[],
    prior: HabitStateParameters,
    options: HabitFitPrepareOptions,
    control: NativeExecutionControl
  ): Promise<PreparedExecutableHabitFit>;
  close?(): Promise<void>;
}

export async function prepareExecutableHabitFit(
  code: string,
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  options: HabitFitPrepareOptions = {},
  native?: HabitFitNativeEngine,
  control?: NativeExecutionControl
): Promise<PreparedExecutableHabitFit> {
  const engine = modelEngineByCode(code);
  if (!engine || engine.kind !== "habit" || engine.role !== "fitter" || !engine.executable) {
    throw new Error(`MODEL_NOT_EXECUTABLE:${code}`);
  }
  if (native) {
    if (!control) throw new Error("NATIVE_INVALID_REQUEST");
    return native.prepare(observations, prior, options, control);
  }
  const prepared = preparePersonalHabitFit(observations, prior, options);
  return {
    canPropose: prepared.canPropose,
    trainingSummary: prepared.trainingSummary,
    evaluate: async (proposal) => prepared.evaluate(proposal),
    nativeTraces: () => []
  };
}

export function prepareHabitModelFit(
  observations: readonly HabitStateObservation[],
  prior: HabitStateParameters,
  options: HabitFitPrepareOptions = {},
  native?: HabitFitNativeEngine,
  control?: NativeExecutionControl
) {
  return prepareExecutableHabitFit(HABIT_FITTER_CODE, observations, prior, options, native, control);
}
