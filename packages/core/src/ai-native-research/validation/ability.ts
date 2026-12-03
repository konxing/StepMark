import type { ResearchStage } from "../types.ts";
import {
  type Obj, ABILITY_CODES, Issue, isFiniteNumber, isText, objectAt, arrayAt, checkKeys, strField,
  intField, optIntField, numField, optNumField, boolField, optBoolField, thresholds
} from "./primitives.ts";
import {
  checkEvidence, checkTarget, checkPrediction, checkLabel, checkOrdinalParameters, checkCalibration
} from "./evidence.ts";

export const checkVolatilityInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "select") {
    checkKeys(
      input,
      ["participantKey", "seriesKey", "observations", "parameters", "calibration", "qCandidates"],
      "input"
    );
    strField(input, "participantKey", "input");
    strField(input, "seriesKey", "input");
    for (const [index, row] of arrayAt(input["observations"], "observations").entries()) {
      checkEvidence(row, `observations[${index}]`);
      if ((row as Obj)["scale"] !== "ordinal_0_4") {
        throw new Issue("INVALID_PAYLOAD", `observations[${index}].scale must be ordinal_0_4`);
      }
    }
    checkOrdinalParameters(input["parameters"], "parameters", true);
    if (input["calibration"] !== undefined && input["calibration"] !== null) {
      checkCalibration(input["calibration"], "calibration");
    }
    if (input["qCandidates"] !== undefined && input["qCandidates"] !== null) {
      for (const [index, candidate] of arrayAt(input["qCandidates"], "qCandidates").entries()) {
        if (!isFiniteNumber(candidate) || candidate < 0 || candidate > 1) {
          throw new Issue("INVALID_PAYLOAD", `qCandidates[${index}] must be within 0-1`);
        }
      }
    }
    return;
  }
  if (stage === "predict") {
    checkKeys(input, ["participantKey", "seriesKey", "history", "target", "locked"], "input");
    strField(input, "participantKey", "input");
    strField(input, "seriesKey", "input");
    for (const [index, row] of arrayAt(input["history"], "history").entries()) {
      checkEvidence(row, `history[${index}]`);
      if ((row as Obj)["scale"] !== "ordinal_0_4") {
        throw new Issue("INVALID_PAYLOAD", `history[${index}].scale must be ordinal_0_4`);
      }
    }
    checkTarget(input["target"], "target");
    checkOrdinalParameters(input["locked"], "locked", true);
    return;
  }
  checkKeys(input, ["predictions", "labels", "probabilityTolerance"], "input");
  const seen = new Set<string>();
  for (const [index, row] of arrayAt(input["predictions"], "predictions").entries()) {
    checkPrediction(row, `predictions[${index}]`);
    const key = (row as Obj)["targetKey"] as string;
    if (seen.has(key)) throw new Issue("INVALID_PAYLOAD", `duplicate targetKey ${key}`);
    seen.add(key);
  }
  for (const [index, row] of arrayAt(input["labels"], "labels").entries()) {
    checkLabel(row, `labels[${index}]`);
  }
  optNumField(input, "probabilityTolerance", "input");
};

export const checkMeasurementInput = (input: Obj): void => {
  checkKeys(input, ["abilities", "minimumIndependentTasks"], "input");
  const abilities = arrayAt(input["abilities"], "abilities");
  if (abilities.length === 0) throw new Issue("INVALID_PAYLOAD", "abilities must not be empty");
  const seen = new Set<string>();
  for (const [index, entry] of abilities.entries()) {
    const path = `abilities[${index}]`;
    const obj = objectAt(entry, path);
    checkKeys(obj, ["abilityCode", "seriesKey", "evidence"], path);
    const code = strField(obj, "abilityCode", path);
    if (!(ABILITY_CODES as readonly string[]).includes(code)) {
      throw new Issue("INVALID_PAYLOAD", `unknown abilityCode ${code}`);
    }
    if (seen.has(code)) throw new Issue("INVALID_PAYLOAD", `duplicate abilityCode ${code}`);
    seen.add(code);
    strField(obj, "seriesKey", path);
    for (const [rowIndex, row] of arrayAt(obj["evidence"], `${path}.evidence`).entries()) {
      checkEvidence(row, `${path}.evidence[${rowIndex}]`);
      const rowObj = row as Obj;
      if (rowObj["target"] !== code) {
        throw new Issue("INVALID_PAYLOAD", `${path}.evidence[${rowIndex}].target must equal abilityCode`);
      }
      if (rowObj["scale"] !== "ordinal_0_4") {
        throw new Issue("INVALID_PAYLOAD", `${path}.evidence[${rowIndex}] must use ordinal_0_4`);
      }
    }
  }
  const minimum = optIntField(input, "minimumIndependentTasks", "input");
  if (minimum !== null && (minimum < 1 || minimum > 50)) {
    throw new Issue("INVALID_PAYLOAD", "minimumIndependentTasks must be 1-50");
  }
};

const checkContextRecord = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "sleepHours",
      "fatigue",
      "stress",
      "energy",
      "exerciseMinutes",
      "localTimeMinutes",
      "timezoneOffsetMinutes",
      "source",
      "consent",
      "reportedAtMs"
    ],
    path
  );
  const sleep = optNumField(obj, "sleepHours", path);
  if (sleep !== null && (sleep < 0 || sleep > 16)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.sleepHours must be within 0-16`);
  }
  const exercise = optNumField(obj, "exerciseMinutes", path);
  if (exercise !== null && (exercise < 0 || exercise > 600)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.exerciseMinutes must be within 0-600`);
  }
  const localTime = optNumField(obj, "localTimeMinutes", path);
  if (localTime !== null && (!Number.isInteger(localTime) || localTime < 0 || localTime > 1439)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.localTimeMinutes must be an integer 0-1439`);
  }
  const offset = optIntField(obj, "timezoneOffsetMinutes", path);
  if (offset !== null && (offset < -840 || offset > 840)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.timezoneOffsetMinutes must be within -840-840`);
  }
  for (const key of ["fatigue", "stress", "energy"]) {
    const value = optNumField(obj, key, path);
    if (value !== null && (value < 0 || value > 10)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be within 0-10`);
    }
  }
  const source = strField(obj, "source", path);
  if (!["self_report", "device_authorized"].includes(source)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.source is not supported`);
  }
  optBoolField(obj, "consent", path);
  optIntField(obj, "reportedAtMs", path);
};

const checkContextRating = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkContextRecord(obj["context"], `${path}.context`);
  const evidence: Obj = { ...obj };
  delete evidence["context"];
  checkEvidence(evidence, path);
};

const checkContextBaseline = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "theta",
      "discrimination",
      "thresholds",
      "calibrated",
      "scaleVersion",
      "calibrationVersion",
      "effectiveFromMs",
      "status"
    ],
    path
  );
  numField(obj, "theta", path);
  const discrimination = numField(obj, "discrimination", path);
  if (discrimination <= 0) throw new Issue("INVALID_PAYLOAD", `${path}.discrimination must be positive`);
  thresholds(obj["thresholds"], `${path}.thresholds`);
  boolField(obj, "calibrated", path);
  strField(obj, "scaleVersion", path);
  strField(obj, "calibrationVersion", path);
  intField(obj, "effectiveFromMs", path);
  const status = strField(obj, "status", path);
  if (!["active", "revoked", "none"].includes(status)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.status is not supported`);
  }
};

const checkContextLocked = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "model",
      "taskId",
      "taskVersion",
      "scaleVersion",
      "calibrationVersion",
      "theta",
      "discrimination",
      "thresholds",
      "calibrated",
      "featureNames",
      "coefficients",
      "coefficientSd",
      "lambda",
      "standardization",
      "summaries",
      "effectiveModel",
      "trainingCutoffMs",
      "configHashAlgorithm",
      "configHash"
    ],
    path
  );
  strField(obj, "model", path);
  strField(obj, "taskId", path);
  strField(obj, "taskVersion", path);
  strField(obj, "scaleVersion", path);
  strField(obj, "calibrationVersion", path);
  numField(obj, "theta", path);
  numField(obj, "discrimination", path);
  thresholds(obj["thresholds"], `${path}.thresholds`);
  boolField(obj, "calibrated", path);
  const names = arrayAt(obj["featureNames"], `${path}.featureNames`);
  if (names.length === 0 || names.some((entry) => !isText(entry))) {
    throw new Issue("INVALID_PAYLOAD", `${path}.featureNames must be non-empty strings`);
  }
  const coefficients = arrayAt(obj["coefficients"], `${path}.coefficients`);
  if (coefficients.length !== names.length || coefficients.some((entry) => !isFiniteNumber(entry))) {
    throw new Issue("INVALID_PAYLOAD", `${path}.coefficients must align with featureNames`);
  }
  arrayAt(obj["coefficientSd"], `${path}.coefficientSd`);
  numField(obj, "lambda", path);
  objectAt(obj["standardization"], `${path}.standardization`);
  objectAt(obj["summaries"], `${path}.summaries`);
  const effective = strField(obj, "effectiveModel", path);
  if (!["context", "baseline"].includes(effective)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.effectiveModel is not supported`);
  }
  intField(obj, "trainingCutoffMs", path);
  strField(obj, "configHash", path);
};

export const checkContextInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "score") {
    checkKeys(input, ["predictions", "labels", "probabilityTolerance"], "input");
    const predictions = arrayAt(input["predictions"], "input.predictions");
    for (const [index, prediction] of predictions.entries()) {
      checkPrediction(prediction, `input.predictions[${index}]`);
    }
    const labels = arrayAt(input["labels"], "input.labels");
    for (const [index, label] of labels.entries()) checkLabel(label, `input.labels[${index}]`);
    return;
  }
  if (stage === "predict") {
    checkKeys(
      input,
      ["participantKey", "seriesKey", "taskId", "taskVersion", "target", "context", "locked", "marginalizeMissing"],
      "input"
    );
    strField(input, "participantKey", "input");
    strField(input, "seriesKey", "input");
    strField(input, "taskId", "input");
    strField(input, "taskVersion", "input");
    checkTarget(input["target"], "input.target");
    if (objectAt(input["target"], "input.target")["scale"] !== "ordinal_0_4") {
      throw new Issue("INVALID_PAYLOAD", "input.target.scale must be ordinal_0_4");
    }
    checkContextRecord(input["context"], "input.context");
    checkContextLocked(input["locked"], "input.locked");
    optBoolField(input, "marginalizeMissing", "input");
    return;
  }
  checkKeys(
    input,
    [
      "participantKey",
      "seriesKey",
      "taskId",
      "taskVersion",
      "baseline",
      "features",
      "contextScales",
      "ridgeLambda",
      "ratings",
      "minObservations",
      "minDistinctDates"
    ],
    "input"
  );
  strField(input, "participantKey", "input");
  strField(input, "seriesKey", "input");
  strField(input, "taskId", "input");
  strField(input, "taskVersion", "input");
  checkContextBaseline(input["baseline"], "input.baseline");
  const features = arrayAt(input["features"], "input.features");
  if (features.length === 0) throw new Issue("INVALID_PAYLOAD", "input.features must not be empty");
  for (const [index, feature] of features.entries()) {
    if (!isText(feature) || !["sleep", "fatigue", "stress", "energy", "timeOfDay", "exercise"].includes(feature)) {
      throw new Issue("INVALID_PAYLOAD", `input.features[${index}] is not supported`);
    }
  }
  if (input["contextScales"] !== undefined && input["contextScales"] !== null) {
    const scales = objectAt(input["contextScales"], "input.contextScales");
    checkKeys(scales, ["fatigue", "stress", "energy"], "input.contextScales");
    for (const key of ["fatigue", "stress", "energy"]) {
      if (scales[key] === undefined || scales[key] === null) continue;
      const range = objectAt(scales[key], `input.contextScales.${key}`);
      checkKeys(range, ["min", "max", "unit"], `input.contextScales.${key}`);
      const min = numField(range, "min", `input.contextScales.${key}`);
      const max = numField(range, "max", `input.contextScales.${key}`);
      if (min >= max) throw new Issue("INVALID_PAYLOAD", `input.contextScales.${key} must satisfy min < max`);
      strField(range, "unit", `input.contextScales.${key}`);
    }
  }
  const ridge = optNumField(input, "ridgeLambda", "input");
  if (ridge !== null && (ridge < 1e-6 || ridge > 100)) {
    throw new Issue("INVALID_PAYLOAD", "input.ridgeLambda must be within 1e-6-100");
  }
  const ratings = arrayAt(input["ratings"], "input.ratings");
  for (const [index, rating] of ratings.entries()) checkContextRating(rating, `input.ratings[${index}]`);
  optIntField(input, "minObservations", "input");
  optIntField(input, "minDistinctDates", "input");
};
