import { QUANT_MODELS } from "./quant-models";

/** The one habit fitter the bounded worker may execute. */
export const HABIT_FITTER_CODE = "habit-state-space-v1";

export type ModelEngineRole = "baseline" | "evidence" | "fitter" | "research";
export type ModelEngine = {
  code: string;
  version: string;
  kind: "habit" | "ability";
  status: "RESEARCH" | "SHADOW" | "ACTIVE" | "RETIRED";
  role: ModelEngineRole;
  /** Only executable fitters may be proposed as personal-model candidates. */
  executable: boolean;
  /** Forecast target this engine produces, when it produces one. */
  prediction: "forward_habit_next_day_ordinal" | "last_value_baseline" | "none";
};

const ROLES: Record<string, Omit<ModelEngine, "code" | "version" | "kind" | "status">> = {
  "habit-evidence-baseline-v1": {
    role: "baseline",
    executable: false,
    prediction: "last_value_baseline"
  },
  "habit-state-space-v1": {
    role: "fitter",
    executable: true,
    prediction: "forward_habit_next_day_ordinal"
  },
  "ability-behavior-evidence-v1": {
    role: "evidence",
    executable: false,
    prediction: "none"
  },
  "ability-dynamic-irt-v1": {
    role: "research",
    executable: false,
    prediction: "none"
  }
};

/**
 * Single registry DTO for every quant model. The registry definition stays the
 * source of truth for code/version; this table only adds the engine role so the
 * fit queue and AI candidate whitelist cannot drift from the deployed set.
 */
export const MODEL_ENGINES: readonly ModelEngine[] = QUANT_MODELS.map((model) => {
  const role = ROLES[model.code];
  if (!role) throw new Error(`MODEL_ENGINE_ROLE_MISSING:${model.code}`);
  return {
    code: model.code,
    version: model.version,
    kind: model.kind,
    status: model.status,
    ...role
  };
});

export function modelEngineByCode(code: string): ModelEngine | null {
  return MODEL_ENGINES.find((engine) => engine.code === code) ?? null;
}

export function executableFitterCodes(kind: "habit" | "ability"): string[] {
  return MODEL_ENGINES.filter((engine) => engine.kind === kind && engine.executable).map(
    (engine) => engine.code
  );
}
