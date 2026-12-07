import {
  Issue, isFiniteNumber, objectAt, checkKeys, strField, optStrField, intField, numField, optNumField,
  boolField, optBoolField, distribution, levelField, thresholds
} from "./primitives.ts";

export const checkEvidence = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "participantKey",
      "seriesKey",
      "evidenceId",
      "revision",
      "occurredAtMs",
      "availableAtMs",
      "source",
      "target",
      "scale",
      "value",
      "unit",
      "taskId",
      "rubricVersion",
      "subdimension",
      "difficulty",
      "assistance",
      "independentContribution",
      "reviewStatus",
      "confidence",
      "factKey",
      "localDate",
      "deleted"
    ],
    path
  );
  strField(obj, "participantKey", path);
  strField(obj, "seriesKey", path);
  strField(obj, "evidenceId", path);
  const revision = intField(obj, "revision", path);
  if (revision < 1) throw new Issue("INVALID_PAYLOAD", `${path}.revision must be >= 1`);
  const occurred = intField(obj, "occurredAtMs", path);
  const available = intField(obj, "availableAtMs", path);
  if (occurred < 0 || available < occurred) {
    throw new Issue("INVALID_PAYLOAD", `${path} must satisfy 0 <= occurredAtMs <= availableAtMs`);
  }
  const source = strField(obj, "source", path);
  if (
    !["self_report", "ai_interpretation", "task_verified", "task_user_confirmed", "observer_rating", "system"].includes(
      source
    )
  ) {
    throw new Issue("INVALID_PAYLOAD", `${path}.source is not supported`);
  }
  strField(obj, "target", path);
  const scale = strField(obj, "scale", path);
  if (!["ordinal_0_4", "binary", "count", "continuous"].includes(scale)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.scale is not supported`);
  }
  const rawValue = obj["value"];
  if (rawValue !== null && rawValue !== undefined) {
    if (!isFiniteNumber(rawValue)) throw new Issue("INVALID_PAYLOAD", `${path}.value must be a number`);
    if (scale === "ordinal_0_4" && (!Number.isInteger(rawValue) || rawValue < 0 || rawValue > 4)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.value must be an integer 0-4`);
    }
    if (scale === "binary" && rawValue !== 0 && rawValue !== 1) {
      throw new Issue("INVALID_PAYLOAD", `${path}.value must be 0 or 1`);
    }
    if (scale === "count" && (!Number.isInteger(rawValue) || rawValue < 0)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.value must be a non-negative integer`);
    }
    if (scale === "continuous" && typeof obj["unit"] !== "string") {
      throw new Issue("INVALID_PAYLOAD", `${path}.unit is required for continuous values`);
    }
  }
  const difficulty = optStrField(obj, "difficulty", path);
  if (difficulty !== null && !["easy", "moderate", "hard", "unknown"].includes(difficulty)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.difficulty is not supported`);
  }
  const assistance = optStrField(obj, "assistance", path);
  if (
    assistance !== null &&
    !["independent", "ai_assisted", "tool_assisted", "delegated", "unknown"].includes(assistance)
  ) {
    throw new Issue("INVALID_PAYLOAD", `${path}.assistance is not supported`);
  }
  const review = optStrField(obj, "reviewStatus", path);
  if (
    review !== null &&
    !["provisional", "user_confirmed", "system_verified", "human_reviewed", "ai_reviewed", "rejected"].includes(review)
  ) {
    throw new Issue("INVALID_PAYLOAD", `${path}.reviewStatus is not supported`);
  }
  if (review === "ai_reviewed" && source !== "ai_interpretation") {
    throw new Issue("INVALID_PAYLOAD", `${path}.ai_reviewed requires an ai_interpretation source`);
  }
  const confidence = optNumField(obj, "confidence", path);
  if (confidence !== null && (confidence < 0 || confidence > 1)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.confidence must be within 0-1`);
  }
  optBoolField(obj, "independentContribution", path);
  optBoolField(obj, "deleted", path);
  const localDate = optStrField(obj, "localDate", path);
  if (localDate !== null && !/^\d{4}-\d{2}-\d{2}$/u.test(localDate)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.localDate must be YYYY-MM-DD`);
  }
};

export const checkTarget = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    ["targetKey", "participantKey", "seriesKey", "predictAtMs", "targetFromMs", "targetThroughMs", "scale"],
    path
  );
  strField(obj, "targetKey", path);
  optStrField(obj, "participantKey", path);
  optStrField(obj, "seriesKey", path);
  const predictAt = intField(obj, "predictAtMs", path);
  const from = intField(obj, "targetFromMs", path);
  const through = intField(obj, "targetThroughMs", path);
  if (!(predictAt < from && from <= through)) {
    throw new Issue("INVALID_PAYLOAD", `${path} must satisfy predictAtMs < targetFromMs <= targetThroughMs`);
  }
  const scale = strField(obj, "scale", path);
  if (!["ordinal_0_4", "binary"].includes(scale)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.scale is not supported`);
  }
};

export const checkPrediction = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "targetKey",
      "predictAtMs",
      "targetFromMs",
      "targetThroughMs",
      "scale",
      "dimension",
      "probabilities",
      "baselineProbabilities"
    ],
    path
  );
  strField(obj, "targetKey", path);
  const predictAt = intField(obj, "predictAtMs", path);
  const from = intField(obj, "targetFromMs", path);
  const through = intField(obj, "targetThroughMs", path);
  if (!(predictAt < from && from <= through)) {
    throw new Issue("INVALID_PAYLOAD", `${path} must satisfy predictAtMs < targetFromMs <= targetThroughMs`);
  }
  const scale = strField(obj, "scale", path);
  const length = scale === "ordinal_0_4" ? 5 : scale === "binary" ? 2 : 0;
  if (length === 0) throw new Issue("INVALID_PAYLOAD", `${path}.scale is not supported`);
  optStrField(obj, "dimension", path);
  distribution(obj["probabilities"], length, `${path}.probabilities`);
  if (obj["baselineProbabilities"] !== undefined && obj["baselineProbabilities"] !== null) {
    distribution(obj["baselineProbabilities"], length, `${path}.baselineProbabilities`);
  }
};

export const checkLabel = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(obj, ["targetKey", "actual", "labelAvailableAtMs"], path);
  strField(obj, "targetKey", path);
  levelField(obj, "actual", path);
  intField(obj, "labelAvailableAtMs", path);
};

export const checkOrdinalParameters = (value: unknown, path: string, requireQ: boolean): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    requireQ
      ? ["q", "discrimination", "thresholds", "calibrated"]
      : ["rate", "discrimination", "thresholds", "calibrated", "configHash"],
    path
  );
  if (requireQ) {
    const q = numField(obj, "q", path);
    if (q < 0 || q > 1) throw new Issue("INVALID_PAYLOAD", `${path}.q must be within 0-1`);
  } else {
    const rate = numField(obj, "rate", path);
    if (rate < 0 || rate > 1) throw new Issue("INVALID_PAYLOAD", `${path}.rate must be within 0-1`);
  }
  const discrimination = numField(obj, "discrimination", path);
  if (discrimination <= 0) throw new Issue("INVALID_PAYLOAD", `${path}.discrimination must be positive`);
  thresholds(obj["thresholds"], `${path}.thresholds`);
  boolField(obj, "calibrated", path);
  optStrField(obj, "configHash", path);
};

export const checkCalibration = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(obj, ["scaleVersion", "calibrationVersion", "effectiveFromMs", "status"], path);
  strField(obj, "scaleVersion", path);
  strField(obj, "calibrationVersion", path);
  intField(obj, "effectiveFromMs", path);
  const status = strField(obj, "status", path);
  if (!["active", "revoked", "none"].includes(status)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.status is not supported`);
  }
};
