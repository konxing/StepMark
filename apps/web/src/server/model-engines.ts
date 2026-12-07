import { ABILITY_GROWTH_MODEL, QUANT_MODELS } from "./quant-models";
import {
  DELIVERED_RESEARCH_MODELS,
  PENDING_RESEARCH_MODELS,
  type ResearchMode
} from "./research/research-job-definitions";

/** The one habit fitter the bounded worker may execute. */
export const HABIT_FITTER_CODE = "habit-state-space-v1";

export type ModelEngineRole = "baseline" | "evidence" | "fitter" | "state_update" | "research";
export type ModelEngine = {
  code: string;
  version: string;
  kind: "habit" | "ability" | "assistant" | "learning";
  status: "RESEARCH" | "SHADOW" | "ACTIVE" | "RETIRED" | "NOT_IMPLEMENTED";
  role: ModelEngineRole;
  /** Executable in its declared bounded worker role; research remains non-adoptable. */
  executable: boolean;
  /** Forecast target this engine produces, when it produces one. */
  prediction: "forward_habit_next_day_ordinal" | "last_value_baseline" | "none";
  engine: "rust" | "typescript" | "none";
  adoptionAllowed: false;
  researchModes: readonly ResearchMode[];
  unsupportedStatus?: "UNSUPPORTED";
};

const ROLES: Record<string, Pick<ModelEngine, "role" | "executable" | "prediction">> = {
  [ABILITY_GROWTH_MODEL.code]: {
    role: "state_update",
    executable: true,
    prediction: "none"
  },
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
    // Transitional local alias for the two real ability-irt-research-v1 modes.
    executable: true,
    prediction: "none"
  }
};

/**
 * Single registry DTO for every quant model. Actual Rust model/mode metadata is
 * shared with job dispatch; pending entries remain non-executable.
 */
export const MODEL_ENGINES: readonly ModelEngine[] = [
  ...QUANT_MODELS.map((model): ModelEngine => {
    const delivered = DELIVERED_RESEARCH_MODELS.find((candidate) => candidate.code === model.code);
    const role = ROLES[model.code];
    if (!role && !delivered) throw new Error(`MODEL_ENGINE_ROLE_MISSING:${model.code}`);
    const researchModes = delivered?.researchModes ??
      (model.code === "ability-dynamic-irt-v1"
        ? DELIVERED_RESEARCH_MODELS.find((candidate) => candidate.code === "ability-irt-research-v1")
            ?.researchModes ?? []
        : []);
    return {
      code: model.code,
      version: model.version,
      kind: model.kind,
      status: model.status,
      ...(role ?? {
        role: "research" as const,
        executable: true,
        prediction: "none" as const
      }),
      engine: delivered || model.code === "ability-dynamic-irt-v1" ? "rust" :
        model.kind === "habit" || role?.role === "state_update" ? "typescript" : "none",
      adoptionAllowed: false,
      researchModes
    };
  }),
  ...PENDING_RESEARCH_MODELS
];

export function modelEngineByCode(code: string): ModelEngine | null {
  return MODEL_ENGINES.find((engine) => engine.code === code) ?? null;
}

/** Legacy name retained for callers; research-only codes are never fit candidates. */
export function executableFitterCodes(kind: "habit" | "ability"): string[] {
  return MODEL_ENGINES.filter((engine) =>
    engine.kind === kind &&
    engine.executable &&
    (engine.role === "fitter" || engine.code === "ability-dynamic-irt-v1")
  ).map((engine) => engine.code);
}
