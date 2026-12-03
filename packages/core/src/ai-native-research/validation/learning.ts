import type { ResearchStage } from "../types.ts";
import {
  type Obj, Issue, isFiniteNumber, isText, objectAt, arrayAt, checkKeys, strField, optStrField,
  intField, optIntField, numField, optNumField, boolField, optBoolField
} from "./primitives.ts";
import { checkTarget, checkPrediction, checkLabel } from "./evidence.ts";

const checkLearningEvent = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "eventId",
      "revision",
      "kind",
      "atMs",
      "availableAtMs",
      "dose",
      "result",
      "transfer",
      "taskId",
      "taskVersion",
      "consent",
      "source"
    ],
    path
  );
  strField(obj, "eventId", path);
  const revision = intField(obj, "revision", path);
  if (revision < 1) throw new Issue("INVALID_PAYLOAD", `${path}.revision must be >= 1`);
  const kind = strField(obj, "kind", path);
  if (!["practice", "test"].includes(kind)) throw new Issue("INVALID_PAYLOAD", `${path}.kind is not supported`);
  const at = intField(obj, "atMs", path);
  const available = intField(obj, "availableAtMs", path);
  if (at < 0 || available < at) throw new Issue("INVALID_PAYLOAD", `${path} must satisfy 0 <= atMs <= availableAtMs`);
  const source = strField(obj, "source", path);
  if (!["self_report", "task_verified", "task_user_confirmed", "observer_rating", "system"].includes(source)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.source is not supported`);
  }
  const dose = optNumField(obj, "dose", path);
  const result = optIntField(obj, "result", path);
  if (kind === "practice") {
    if (dose === null || dose < 0 || dose > 1) {
      throw new Issue("INVALID_PAYLOAD", `${path}.dose must be within 0-1 for practice`);
    }
    if (result !== null) throw new Issue("INVALID_PAYLOAD", `${path}.result is not allowed for practice`);
  } else {
    if (result === null || (result !== 0 && result !== 1)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.result must be 0 or 1 for test`);
    }
    if (dose !== null) throw new Issue("INVALID_PAYLOAD", `${path}.dose is not allowed for test`);
  }
  optBoolField(obj, "transfer", path);
  optStrField(obj, "taskId", path);
  optStrField(obj, "taskVersion", path);
  optBoolField(obj, "consent", path);
};

const checkLearningLocked = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "model",
      "stateModel",
      "lambdaFast",
      "lambdaSlow",
      "kFast",
      "kSlow",
      "w",
      "guess",
      "lapse",
      "initial",
      "taskId",
      "taskVersion",
      "trainingCutoffMs",
      "covariance",
      "uncertaintyAvailable",
      "baselineHalfLifeDays",
      "configHashAlgorithm",
      "configHash"
    ],
    path
  );
  strField(obj, "model", path);
  const stateModel = strField(obj, "stateModel", path);
  if (!["dual", "single"].includes(stateModel)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.stateModel is not supported`);
  }
  for (const key of ["lambdaFast", "lambdaSlow", "kFast", "kSlow", "w", "guess", "lapse", "baselineHalfLifeDays"]) {
    numField(obj, key, path);
  }
  const initial = objectAt(obj["initial"], `${path}.initial`);
  numField(initial, "f", `${path}.initial`);
  numField(initial, "s", `${path}.initial`);
  strField(obj, "taskId", path);
  strField(obj, "taskVersion", path);
  intField(obj, "trainingCutoffMs", path);
  if (obj["covariance"] !== undefined && obj["covariance"] !== null) {
    const rows = arrayAt(obj["covariance"], `${path}.covariance`);
    for (const [index, row] of rows.entries()) {
      const values = arrayAt(row, `${path}.covariance[${index}]`);
      if (values.some((entry) => !isFiniteNumber(entry))) {
        throw new Issue("INVALID_PAYLOAD", `${path}.covariance must be finite`);
      }
    }
  }
  boolField(obj, "uncertaintyAvailable", path);
  strField(obj, "configHash", path);
};

export const checkLearningInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "score") {
    checkKeys(input, ["predictions", "labels", "taskId", "taskVersion", "probabilityTolerance"], "input");
    const predictions = arrayAt(input["predictions"], "input.predictions");
    for (const [index, prediction] of predictions.entries()) {
      checkPrediction(prediction, `input.predictions[${index}]`);
      if (objectAt(prediction, `input.predictions[${index}]`)["scale"] !== "binary") {
        throw new Issue("INVALID_PAYLOAD", `input.predictions[${index}].scale must be binary`);
      }
    }
    const labels = arrayAt(input["labels"], "input.labels");
    for (const [index, label] of labels.entries()) checkLabel(label, `input.labels[${index}]`);
    return;
  }
  if (stage === "predict") {
    checkKeys(input, ["participantKey", "seriesKey", "taskId", "taskVersion", "events", "target", "locked"], "input");
    strField(input, "participantKey", "input");
    strField(input, "seriesKey", "input");
    strField(input, "taskId", "input");
    strField(input, "taskVersion", "input");
    const events = arrayAt(input["events"], "input.events");
    for (const [index, event] of events.entries()) checkLearningEvent(event, `input.events[${index}]`);
    const target = objectAt(input["target"], "input.target");
    const transfer = optBoolField(target, "transfer", "input.target");
    const targetTask = optStrField(target, "taskId", "input.target");
    const targetVersion = optStrField(target, "taskVersion", "input.target");
    const baseTarget: Obj = { ...target };
    delete baseTarget["transfer"];
    delete baseTarget["taskId"];
    delete baseTarget["taskVersion"];
    checkTarget(baseTarget, "input.target");
    if (baseTarget["scale"] !== "binary") {
      throw new Issue("INVALID_PAYLOAD", "input.target.scale must be binary");
    }
    if (transfer === true && targetTask === null) {
      throw new Issue("INVALID_PAYLOAD", "input.target.taskId is required for a transfer target");
    }
    if (targetVersion !== null && !isText(targetVersion)) {
      throw new Issue("INVALID_PAYLOAD", "input.target.taskVersion must be a string");
    }
    checkLearningLocked(input["locked"], "input.locked");
    return;
  }
  checkKeys(
    input,
    ["participantKey", "seriesKey", "taskId", "taskVersion", "events", "initial", "fixed", "minTests", "minTestDates"],
    "input"
  );
  strField(input, "participantKey", "input");
  strField(input, "seriesKey", "input");
  strField(input, "taskId", "input");
  strField(input, "taskVersion", "input");
  const events = arrayAt(input["events"], "input.events");
  for (const [index, event] of events.entries()) checkLearningEvent(event, `input.events[${index}]`);
  if (input["initial"] !== undefined && input["initial"] !== null) {
    const initial = objectAt(input["initial"], "input.initial");
    checkKeys(initial, ["f", "s"], "input.initial");
    for (const key of ["f", "s"]) {
      const value = optNumField(initial, key, "input.initial");
      if (value !== null && (value < 0 || value > 1)) {
        throw new Issue("INVALID_PAYLOAD", `input.initial.${key} must be within 0-1`);
      }
    }
  }
  if (input["fixed"] !== undefined && input["fixed"] !== null) {
    const fixed = objectAt(input["fixed"], "input.fixed");
    checkKeys(fixed, ["guess", "lapse"], "input.fixed");
    for (const key of ["guess", "lapse"]) {
      const value = optNumField(fixed, key, "input.fixed");
      if (value !== null && (value < 0 || value > 0.5)) {
        throw new Issue("INVALID_PAYLOAD", `input.fixed.${key} must be within 0-0.5`);
      }
    }
  }
  optIntField(input, "minTests", "input");
  optIntField(input, "minTestDates", "input");
};
