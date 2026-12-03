import type { ResearchStage } from "../types.ts";
import { type Obj, Issue, objectAt } from "./primitives.ts";
import { checkVolatilityInput, checkMeasurementInput, checkContextInput } from "./ability.ts";
import { checkDualInput, checkHierInput } from "./habit.ts";
import { checkFusionInput, checkLaggedInput } from "./prediction.ts";
import { checkUtilityInput, checkInterventionInput } from "./decision.ts";
import { checkLearningInput } from "./learning.ts";

export type InputValidator = { stages: readonly ResearchStage[]; validate: (input: Obj, stage: ResearchStage) => void };
const models: Readonly<Record<string, Readonly<Record<string, InputValidator>>>> = {
  "ability-irt-research-v1": {
    volatility: { stages: ["select", "predict", "score"], validate: checkVolatilityInput },
    measurement: { stages: ["select"], validate: checkMeasurementInput }
  },
  "habit-dual-v1": { dual: { stages: ["select", "predict", "score"], validate: checkDualInput } },
  "stacking-time-v1": { fusion: { stages: ["select", "predict", "score"], validate: checkFusionInput } },
  "evidence-utility-v1": { utility: { stages: ["decide", "score"], validate: checkUtilityInput } },
  "habit-ability-lag-v1": { lagged: { stages: ["select", "score"], validate: checkLaggedInput } },
  "habit-hier-map-v1": { hierarchical: { stages: ["select", "predict", "score"], validate: checkHierInput } },
  "ability-context-v1": { context: { stages: ["select", "predict", "score"], validate: checkContextInput } },
  "learning-dual-v1": { learning: { stages: ["select", "predict", "score"], validate: checkLearningInput } },
  "intervention-rule-v1": { intervention: { stages: ["decide", "score"], validate: checkInterventionInput } }
};

export function validateModelInput(modelCode: string, mode: string, stage: ResearchStage, input: unknown) {
  const modes = Object.hasOwn(models, modelCode) ? models[modelCode] : undefined;
  if (!modes) throw new Issue("UNKNOWN_MODEL", "modelCode " + modelCode + " is not registered");
  const validator = Object.hasOwn(modes, mode) ? modes[mode] : undefined;
  if (!validator) throw new Issue("UNKNOWN_MODE", "mode " + mode + " is not implemented for " + modelCode);
  if (!validator.stages.includes(stage)) {
    throw new Issue("UNSUPPORTED_STAGE", "stage " + stage + " is not declared by " + modelCode + " / " + mode);
  }
  validator.validate(objectAt(input, "input"), stage);
}
