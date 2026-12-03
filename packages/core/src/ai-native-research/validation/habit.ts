import type { ResearchStage } from "../types.ts";
import {
  type Obj, Issue, isFiniteNumber, isText, objectAt, arrayAt, checkKeys, strField, optStrField,
  intField, optIntField, numField, optNumField, boolField, optBoolField, thresholds
} from "./primitives.ts";
import {
  checkEvidence, checkTarget, checkPrediction, checkLabel, checkOrdinalParameters, checkCalibration
} from "./evidence.ts";
import { checkVolatilityInput } from "./ability.ts";

export const checkDualInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "score") {
    checkKeys(input, ["predictions", "labels", "probabilityTolerance"], "input");
    checkVolatilityInput(input, "score");
    return;
  }
  checkKeys(
    input,
    stage === "select"
      ? ["participantKey", "seriesKey", "ratings", "parameters", "calibration", "rateCandidates"]
      : ["participantKey", "seriesKey", "ratings", "target", "locked"],
    "input"
  );
  strField(input, "participantKey", "input");
  strField(input, "seriesKey", "input");
  for (const [index, row] of arrayAt(input["ratings"], "ratings").entries()) {
    checkEvidence(row, `ratings[${index}]`);
    const obj = row as Obj;
    if (!["initiation", "execution"].includes(obj["target"] as string)) {
      throw new Issue("INVALID_PAYLOAD", `ratings[${index}].target must be initiation or execution`);
    }
    if (obj["scale"] !== "ordinal_0_4") {
      throw new Issue("INVALID_PAYLOAD", `ratings[${index}].scale must be ordinal_0_4`);
    }
  }
  if (stage === "select") {
    const parameters = objectAt(input["parameters"], "parameters");
    checkKeys(
      parameters,
      ["discrimination", "thresholds", "calibrated", "baselineRate"],
      "parameters"
    );
    const discrimination = numField(parameters, "discrimination", "parameters");
    if (discrimination <= 0) throw new Issue("INVALID_PAYLOAD", "parameters.discrimination must be positive");
    thresholds(parameters["thresholds"], "parameters.thresholds");
    boolField(parameters, "calibrated", "parameters");
    const baselineRate = optNumField(parameters, "baselineRate", "parameters");
    if (baselineRate !== null && (baselineRate < 0 || baselineRate > 1)) {
      throw new Issue("INVALID_PAYLOAD", "parameters.baselineRate must be within 0-1");
    }
    if (input["calibration"] !== undefined && input["calibration"] !== null) {
      checkCalibration(input["calibration"], "calibration");
    }
    if (input["rateCandidates"] !== undefined && input["rateCandidates"] !== null) {
      for (const [index, rate] of arrayAt(input["rateCandidates"], "rateCandidates").entries()) {
        if (!isFiniteNumber(rate) || rate < 0.02 || rate > 0.35) {
          throw new Issue("INVALID_PAYLOAD", `rateCandidates[${index}] must be 0.02-0.35`);
        }
      }
    }
  } else {
    checkTarget(input["target"], "target");
    const locked = objectAt(input["locked"], "locked");
    checkKeys(locked, ["initiation", "execution"], "locked");
    if (locked["initiation"] !== undefined) {
      checkOrdinalParameters(locked["initiation"], "locked.initiation", false);
    }
    if (locked["execution"] !== undefined) {
      checkOrdinalParameters(locked["execution"], "locked.execution", false);
    }
  }
};

const checkHierRating = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  const transition = strField(obj, "transition", path);
  if (!["none", "reinforcement", "decline", "recovery"].includes(transition)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.transition is not supported`);
  }
  const evidence: Obj = { ...obj };
  delete evidence["transition"];
  checkEvidence(evidence, path);
};

const checkPriorRecord = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "sourceScope",
      "measurementVersion",
      "availableAtMs",
      "revision",
      "mean",
      "sd",
      "independentEvidenceCount",
      "sourceRights"
    ],
    path
  );
  strField(obj, "sourceScope", path);
  strField(obj, "measurementVersion", path);
  intField(obj, "availableAtMs", path);
  const revision = intField(obj, "revision", path);
  if (revision < 1) throw new Issue("INVALID_PAYLOAD", `${path}.revision must be >= 1`);
  numField(obj, "mean", path);
  const sd = numField(obj, "sd", path);
  if (sd <= 0 || sd > 5) throw new Issue("INVALID_PAYLOAD", `${path}.sd must be within (0,5]`);
  const count = intField(obj, "independentEvidenceCount", path);
  if (count < 1) throw new Issue("INVALID_PAYLOAD", `${path}.independentEvidenceCount must be >= 1`);
  const rights = arrayAt(obj["sourceRights"], `${path}.sourceRights`);
  if (rights.length === 0 || rights.some((entry) => !isText(entry) || entry.length === 0)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.sourceRights must be non-empty strings`);
  }
};

const checkHierTopic = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "topicKey",
      "seriesKey",
      "dimension",
      "constructKey",
      "measurementVersion",
      "compatible",
      "parameters",
      "calibration",
      "ratings",
      "incumbent",
      "prior"
    ],
    path
  );
  strField(obj, "topicKey", path);
  strField(obj, "seriesKey", path);
  const dimension = strField(obj, "dimension", path);
  if (!["initiation", "execution"].includes(dimension)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.dimension must be initiation or execution`);
  }
  strField(obj, "constructKey", path);
  strField(obj, "measurementVersion", path);
  boolField(obj, "compatible", path);
  const parameters = objectAt(obj["parameters"], `${path}.parameters`);
  checkKeys(parameters, ["hMin", "hMax", "q", "discrimination", "thresholds", "calibrated"], `${path}.parameters`);
  const hMin = numField(parameters, "hMin", `${path}.parameters`);
  const hMax = numField(parameters, "hMax", `${path}.parameters`);
  if (hMin < 0 || hMax > 4 || hMin >= hMax) {
    throw new Issue("INVALID_PAYLOAD", `${path}.parameters must satisfy 0 <= hMin < hMax <= 4`);
  }
  const q = numField(parameters, "q", `${path}.parameters`);
  if (q < 0 || q > 10) throw new Issue("INVALID_PAYLOAD", `${path}.parameters.q must be within 0-10`);
  const discrimination = numField(parameters, "discrimination", `${path}.parameters`);
  if (discrimination <= 0) throw new Issue("INVALID_PAYLOAD", `${path}.parameters.discrimination must be positive`);
  thresholds(parameters["thresholds"], `${path}.parameters.thresholds`);
  boolField(parameters, "calibrated", `${path}.parameters`);
  checkCalibration(obj["calibration"], `${path}.calibration`);
  const ratings = arrayAt(obj["ratings"], `${path}.ratings`);
  for (const [index, rating] of ratings.entries()) checkHierRating(rating, `${path}.ratings[${index}]`);
  const incumbent = objectAt(obj["incumbent"], `${path}.incumbent`);
  checkKeys(incumbent, ["alpha", "beta", "rho"], `${path}.incumbent`);
  for (const key of ["alpha", "beta", "rho"]) {
    const rate = numField(incumbent, key, `${path}.incumbent`);
    if (rate < 0.02 || rate > 0.35) {
      throw new Issue("INVALID_PAYLOAD", `${path}.incumbent.${key} must be within 0.02-0.35`);
    }
  }
  if (obj["prior"] !== undefined && obj["prior"] !== null) {
    checkPriorRecord(obj["prior"], `${path}.prior`);
  }
};

const checkHierLocked = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "model",
      "dimension",
      "hMin",
      "hMax",
      "q",
      "discrimination",
      "thresholds",
      "calibrated",
      "rates",
      "incumbentRates",
      "priorMeanZ",
      "priorSdZ",
      "mapZ",
      "laplaceSdZ",
      "ratesSource",
      "scaleVersion",
      "calibrationVersion",
      "trainingCutoffMs",
      "configHashAlgorithm",
      "configHash"
    ],
    path
  );
  strField(obj, "model", path);
  strField(obj, "dimension", path);
  for (const key of ["hMin", "hMax", "q", "discrimination"]) numField(obj, key, path);
  thresholds(obj["thresholds"], `${path}.thresholds`);
  boolField(obj, "calibrated", path);
  const rates = objectAt(obj["rates"], `${path}.rates`);
  const incumbent = objectAt(obj["incumbentRates"], `${path}.incumbentRates`);
  for (const key of ["alpha", "beta", "rho"]) {
    numField(rates, key, `${path}.rates`);
    numField(incumbent, key, `${path}.incumbentRates`);
  }
  for (const key of ["priorMeanZ", "priorSdZ", "mapZ", "laplaceSdZ"]) {
    objectAt(obj[key], `${path}.${key}`);
  }
  strField(obj, "ratesSource", path);
  strField(obj, "scaleVersion", path);
  strField(obj, "calibrationVersion", path);
  intField(obj, "trainingCutoffMs", path);
  strField(obj, "configHash", path);
};

export const checkHierInput = (input: Obj, stage: ResearchStage): void => {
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
      ["participantKey", "seriesKey", "topicKey", "dimension", "ratings", "target", "locked", "plannedTransition"],
      "input"
    );
    strField(input, "participantKey", "input");
    strField(input, "seriesKey", "input");
    strField(input, "topicKey", "input");
    const dimension = strField(input, "dimension", "input");
    if (!["initiation", "execution"].includes(dimension)) {
      throw new Issue("INVALID_PAYLOAD", "input.dimension must be initiation or execution");
    }
    const ratings = arrayAt(input["ratings"], "input.ratings");
    for (const [index, rating] of ratings.entries()) checkHierRating(rating, `input.ratings[${index}]`);
    checkTarget(input["target"], "input.target");
    if (objectAt(input["target"], "input.target")["scale"] !== "ordinal_0_4") {
      throw new Issue("INVALID_PAYLOAD", "input.target.scale must be ordinal_0_4");
    }
    const planned = optStrField(input, "plannedTransition", "input");
    if (planned !== null && !["none", "reinforcement", "decline", "recovery"].includes(planned)) {
      throw new Issue("INVALID_PAYLOAD", "input.plannedTransition is not supported");
    }
    checkHierLocked(input["locked"], "input.locked");
    return;
  }
  checkKeys(
    input,
    [
      "participantKey",
      "targetTopicKey",
      "topics",
      "priorConfig",
      "groupLayerEnabled",
      "userLayerEnabled",
      "minObservations",
      "minDistinctDates"
    ],
    "input"
  );
  strField(input, "participantKey", "input");
  strField(input, "targetTopicKey", "input");
  const topics = arrayAt(input["topics"], "input.topics");
  if (topics.length === 0) throw new Issue("INVALID_PAYLOAD", "input.topics must not be empty");
  for (const [index, topic] of topics.entries()) checkHierTopic(topic, `input.topics[${index}]`);
  if (input["priorConfig"] !== undefined && input["priorConfig"] !== null) {
    const config = objectAt(input["priorConfig"], "input.priorConfig");
    checkKeys(config, ["muGlobalMean", "tauGroupSd", "tauUserDefaultSd", "tauTopicSd", "tauMinSd"], "input.priorConfig");
    for (const key of ["muGlobalMean", "tauGroupSd", "tauUserDefaultSd", "tauTopicSd", "tauMinSd"]) {
      optNumField(config, key, "input.priorConfig");
    }
  }
  optBoolField(input, "groupLayerEnabled", "input");
  optBoolField(input, "userLayerEnabled", "input");
  optIntField(input, "minObservations", "input");
  optIntField(input, "minDistinctDates", "input");
};
