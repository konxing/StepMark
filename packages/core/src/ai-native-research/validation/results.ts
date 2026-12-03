import type { DescribeResult, ResearchStatus, RunResult, ValidationResult } from "../types.ts";
import { STAGES, Issue, isObj, isText, objectAt, arrayAt, strField } from "./primitives.ts";

const STATUSES: readonly ResearchStatus[] = [
  "OK",
  "INSUFFICIENT",
  "INVALID",
  "BUDGET_EXCEEDED",
  "UNSUPPORTED"
];

export const validateRunResult = (value: unknown): ValidationResult<RunResult> => {
  try {
    const result = objectAt(value, "result");
    if (result["schemaVersion"] !== 2) throw new Issue("INVALID_RESULT", "schemaVersion must be 2");
    for (const key of [
      "jobKey",
      "modelCode",
      "mode",
      "engineVersion"
    ]) {
      strField(result, key, "result");
    }
    const stage = strField(result, "stage", "result");
    if (!(STAGES as readonly string[]).includes(stage)) {
      throw new Issue("INVALID_RESULT", "stage is not part of the protocol");
    }
    if (result["engineLanguage"] !== "rust") {
      throw new Issue("INVALID_RESULT", "engineLanguage must be rust");
    }
    if (result["protocolVersion"] !== 1) {
      throw new Issue("INVALID_RESULT", "protocolVersion must be 1");
    }
    const status = strField(result, "status", "result");
    if (!(STATUSES as readonly string[]).includes(status)) {
      throw new Issue("INVALID_RESULT", "status is not supported");
    }
    if (!Array.isArray(result["reasonCodes"]) || result["reasonCodes"].some((code) => !isText(code))) {
      throw new Issue("INVALID_RESULT", "reasonCodes must be strings");
    }
    for (const key of ["output", "metrics", "diagnostics"]) {
      if (!isObj(result[key])) throw new Issue("INVALID_RESULT", `${key} must be an object`);
    }
    if (result["adoptionAllowed"] !== false) {
      throw new Issue("INVALID_RESULT", "research results must return adoptionAllowed:false");
    }
    return { ok: true, value: result as unknown as RunResult };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_RESULT", message: String(error) };
  }
};

export const validateDescribeResult = (value: unknown): ValidationResult<DescribeResult> => {
  try {
    const result = objectAt(value, "result");
    if (result["engineLanguage"] !== "rust") throw new Issue("INVALID_RESULT", "engineLanguage must be rust");
    if (result["protocolVersion"] !== 1) throw new Issue("INVALID_RESULT", "protocolVersion must be 1");
    if (result["schemaVersion"] !== 2) throw new Issue("INVALID_RESULT", "schemaVersion must be 2");
    if (result["adoptionAllowed"] !== false) {
      throw new Issue("INVALID_RESULT", "research results must return adoptionAllowed:false");
    }
    const models = arrayAt(result["models"], "models");
    if (models.length === 0) throw new Issue("INVALID_RESULT", "describe must list implemented models");
    for (const [index, model] of models.entries()) {
      const obj = objectAt(model, `models[${index}]`);
      for (const key of ["modelCode", "modelVersion", "researchStatus", "goal"]) {
        strField(obj, key, `models[${index}]`);
      }
      const modes = arrayAt(obj["modes"], `models[${index}].modes`);
      if (modes.length === 0) throw new Issue("INVALID_RESULT", `models[${index}] has no modes`);
      for (const [modeIndex, mode] of modes.entries()) {
        const modeObj = objectAt(mode, `models[${index}].modes[${modeIndex}]`);
        strField(modeObj, "mode", `models[${index}].modes[${modeIndex}]`);
        strField(modeObj, "goal", `models[${index}].modes[${modeIndex}]`);
        const stages = arrayAt(modeObj["stages"], `models[${index}].modes[${modeIndex}].stages`);
        if (stages.length === 0) throw new Issue("INVALID_RESULT", "mode must declare stages");
        for (const stage of stages) {
          if (!isText(stage) || !(STAGES as readonly string[]).includes(stage)) {
            throw new Issue("INVALID_RESULT", "mode declares an unsupported stage");
          }
        }
      }
    }
    return { ok: true, value: result as unknown as DescribeResult };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_RESULT", message: String(error) };
  }
};
