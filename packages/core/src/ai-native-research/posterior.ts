import type { ValidationResult } from "./types.js";

export type PosteriorSourceDto = {
  sourceScope: string;
  measurementVersion: string;
  availableAtMs: number;
  revision: number;
  mean: number;
  sd: number;
  independentEvidenceCount: number;
  sourceRights: string;
};

export type PosteriorTarget = {
  targetScope: string;
  measurementVersion: string;
  asOfMs: number;
};

const isNonEmptyText = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/**
 * Research-only gate for a posterior offered to B08. Passing this validator
 * does not make `posteriorSupported` true; it only rejects a source that is
 * out of scope, stale, unversioned, unlicensed, or statistically unusable.
 */
export const validatePosteriorSource = (
  value: unknown,
  target: PosteriorTarget
): ValidationResult<PosteriorSourceDto> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, errorCode: "INVALID_SOURCE", message: "source must be an object" };
  }
  const source = value as Record<string, unknown>;
  for (const key of [
    "sourceScope",
    "measurementVersion",
    "availableAtMs",
    "revision",
    "mean",
    "sd",
    "independentEvidenceCount",
    "sourceRights"
  ]) {
    if (!(key in source)) {
      return { ok: false, errorCode: "INVALID_SOURCE", message: `${key} is required` };
    }
  }
  if (!isNonEmptyText(source["sourceScope"])) {
    return { ok: false, errorCode: "INVALID_SOURCE", message: "sourceScope must be non-empty" };
  }
  if (source["sourceScope"].trim() === target.targetScope.trim()) {
    return {
      ok: false,
      errorCode: "SAME_SCOPE",
      message: "a posterior may not be reused as its own prior"
    };
  }
  if (!isNonEmptyText(source["measurementVersion"])) {
    return {
      ok: false,
      errorCode: "INVALID_SOURCE",
      message: "measurementVersion must be non-empty"
    };
  }
  if (source["measurementVersion"] !== target.measurementVersion) {
    return {
      ok: false,
      errorCode: "VERSION_MISMATCH",
      message: "measurementVersion does not match the target"
    };
  }
  if (!Number.isSafeInteger(source["availableAtMs"]) || (source["availableAtMs"] as number) < 0) {
    return {
      ok: false,
      errorCode: "INVALID_SOURCE",
      message: "availableAtMs must be a non-negative safe integer"
    };
  }
  if ((source["availableAtMs"] as number) > target.asOfMs) {
    return {
      ok: false,
      errorCode: "FUTURE_POSTERIOR",
      message: "posterior was not available at asOfMs"
    };
  }
  if (!Number.isSafeInteger(source["revision"]) || (source["revision"] as number) < 1) {
    return { ok: false, errorCode: "INVALID_REVISION", message: "revision must be at least 1" };
  }
  if (!isFiniteNumber(source["mean"])) {
    return { ok: false, errorCode: "INVALID_DISTRIBUTION", message: "mean must be finite" };
  }
  if (!isFiniteNumber(source["sd"]) || source["sd"] <= 0 || source["sd"] > 5) {
    return { ok: false, errorCode: "INVALID_DISTRIBUTION", message: "sd must be within (0, 5]" };
  }
  if (
    !Number.isSafeInteger(source["independentEvidenceCount"]) ||
    (source["independentEvidenceCount"] as number) < 1
  ) {
    return {
      ok: false,
      errorCode: "INSUFFICIENT_EVIDENCE",
      message: "independentEvidenceCount must be at least 1"
    };
  }
  if (!isNonEmptyText(source["sourceRights"])) {
    return { ok: false, errorCode: "MISSING_RIGHTS", message: "sourceRights must be non-empty" };
  }
  return { ok: true, value: source as PosteriorSourceDto };
};