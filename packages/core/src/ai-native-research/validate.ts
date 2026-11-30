import type {
  DescribeResult,
  ResearchPayload,
  ResearchRequest,
  ResearchStage,
  ResearchStatus,
  RunResult,
  ValidationResult
} from "./types.js";

type Obj = Record<string, unknown>;
type ModeStages = Record<string, readonly ResearchStage[]>;

const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_ID_CHARS = 128;
const DEFAULT_TOLERANCE = 1e-6;

const ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;
const STAGES: readonly ResearchStage[] = ["select", "predict", "score", "decide"];

const IMPLEMENTED_MODELS: Record<string, ModeStages> = {
  "ability-irt-research-v1": {
    volatility: ["select", "predict", "score"],
    measurement: ["select"]
  },
  "habit-dual-v1": { dual: ["select", "predict", "score"] },
  "stacking-time-v1": { fusion: ["select", "predict", "score"] },
  "evidence-utility-v1": { utility: ["decide", "score"] },
  "habit-ability-lag-v1": { lagged: ["select", "score"] }
};

const PENDING_MODELS = [
  "habit-hier-map-v1",
  "ability-context-v1",
  "learning-dual-v1",
  "intervention-rule-v1"
];

class Issue extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (message: string): never => {
  throw new Issue("INVALID_PAYLOAD", message);
};

const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

const isText = (value: unknown): value is string => typeof value === "string";

const objectAt = (value: unknown, path: string): Obj => {
  if (!isObj(value)) throw new Issue("INVALID_PAYLOAD", `${path} must be an object`);
  return value;
};

const arrayAt = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) throw new Issue("INVALID_PAYLOAD", `${path} must be an array`);
  return value;
};

const checkKeys = (obj: Obj, allowed: readonly string[], path: string): void => {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Issue("INVALID_PAYLOAD", `unknown field ${key} in ${path}`);
    }
  }
};

const strField = (obj: Obj, key: string, path: string): string => {
  const value = obj[key];
  if (!isText(value) || value.length === 0 || [...value].length > MAX_ID_CHARS) {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a 1-128 char string`);
  }
  return value;
};

const optStrField = (obj: Obj, key: string, path: string): string | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isText(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a string`);
  return value;
};

const intField = (obj: Obj, key: string, path: string): number => {
  const value = obj[key];
  if (!isInt(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a safe integer`);
  return value;
};

const optIntField = (obj: Obj, key: string, path: string): number | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isInt(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a safe integer`);
  return value;
};

const numField = (obj: Obj, key: string, path: string): number => {
  const value = obj[key];
  if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be finite`);
  return value;
};

const optNumField = (obj: Obj, key: string, path: string): number | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be finite`);
  return value;
};

const boolField = (obj: Obj, key: string, path: string): boolean => {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a boolean`);
  }
  return value;
};

const optBoolField = (obj: Obj, key: string, path: string): boolean | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a boolean`);
  }
  return value;
};

const distribution = (value: unknown, length: number, path: string): number[] => {
  const list = arrayAt(value, path);
  if (list.length !== length) throw new Issue("INVALID_PAYLOAD", `${path} must have ${length} entries`);
  let total = 0;
  const out: number[] = [];
  for (const [index, entry] of list.entries()) {
    if (!isFiniteNumber(entry) || entry < 0) {
      throw new Issue("INVALID_PAYLOAD", `${path}[${index}] must be finite and non-negative`);
    }
    total += entry;
    out.push(entry);
  }
  if (Math.abs(total - 1) > DEFAULT_TOLERANCE) {
    throw new Issue("INVALID_PAYLOAD", `${path} must sum to 1 within ${DEFAULT_TOLERANCE}`);
  }
  return out;
};

const levelField = (obj: Obj, key: string, path: string): number => {
  const value = intField(obj, key, path);
  if (value < 0 || value > 4) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be 0-4`);
  return value;
};

const thresholds = (value: unknown, path: string): readonly number[] => {
  const list = arrayAt(value, path);
  if (list.length !== 4) throw new Issue("INVALID_PAYLOAD", `${path} must have 4 entries`);
  const out: number[] = [];
  for (const [index, entry] of list.entries()) {
    if (!isFiniteNumber(entry)) throw new Issue("INVALID_PAYLOAD", `${path}[${index}] must be finite`);
    if (index > 0 && entry <= (out[index - 1] as number)) {
      throw new Issue("INVALID_PAYLOAD", `${path} must be strictly increasing`);
    }
    out.push(entry);
  }
  return out;
};

const checkEvidence = (value: unknown, path: string): void => {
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
    !["provisional", "user_confirmed", "system_verified", "rejected"].includes(review)
  ) {
    throw new Issue("INVALID_PAYLOAD", `${path}.reviewStatus is not supported`);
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

const checkTarget = (value: unknown, path: string): void => {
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

const checkPrediction = (value: unknown, path: string): void => {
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

const checkLabel = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(obj, ["targetKey", "actual", "labelAvailableAtMs"], path);
  strField(obj, "targetKey", path);
  levelField(obj, "actual", path);
  intField(obj, "labelAvailableAtMs", path);
};

const checkOrdinalParameters = (value: unknown, path: string, requireQ: boolean): void => {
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

const checkCalibration = (value: unknown, path: string): void => {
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

const checkVolatilityInput = (input: Obj, stage: ResearchStage): void => {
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

const checkMeasurementInput = (input: Obj): void => {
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

const checkDualInput = (input: Obj, stage: ResearchStage): void => {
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

const checkFusionTarget = (value: unknown, path: string, requireLabels: boolean): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "targetKey",
      "predictAtMs",
      "targetFromMs",
      "targetThroughMs",
      "scale",
      "actual",
      "labelAvailableAtMs",
      "candidates"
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
  if (requireLabels) {
    levelField(obj, "actual", path);
    const available = intField(obj, "labelAvailableAtMs", path);
    if (available < from) {
      throw new Issue("INVALID_PAYLOAD", `${path} label was available before targetFromMs`);
    }
  }
  const candidates = arrayAt(obj["candidates"], `${path}.candidates`);
  if (candidates.length === 0) throw new Issue("INVALID_PAYLOAD", `${path}.candidates must not be empty`);
  const seen = new Set<string>();
  for (const [index, candidate] of candidates.entries()) {
    const candidatePath = `${path}.candidates[${index}]`;
    const candidateObj = objectAt(candidate, candidatePath);
    checkKeys(
      candidateObj,
      ["candidateId", "candidateVersion", "generatedAtMs", "probabilities"],
      candidatePath
    );
    const id = strField(candidateObj, "candidateId", candidatePath);
    if (seen.has(id)) throw new Issue("INVALID_PAYLOAD", `duplicate candidate ${id} for ${path}`);
    seen.add(id);
    strField(candidateObj, "candidateVersion", candidatePath);
    const generatedAt = intField(candidateObj, "generatedAtMs", candidatePath);
    if (generatedAt > predictAt) {
      throw new Issue("INVALID_PAYLOAD", `candidate ${id} was generated after predictAtMs`);
    }
    distribution(candidateObj["probabilities"], length, `${candidatePath}.probabilities`);
  }
};

const checkFusionInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "score") {
    checkKeys(input, ["targets", "locked", "probabilityTolerance"], "input");
  } else if (stage === "select") {
    checkKeys(
      input,
      ["targets", "incumbentId", "split", "ridgeStrength", "probabilityTolerance"],
      "input"
    );
    strField(input, "incumbentId", "input");
    if (input["split"] !== undefined && input["split"] !== null) {
      const split = objectAt(input["split"], "split");
      checkKeys(split, ["trainFraction"], "split");
      const fraction = numField(split, "trainFraction", "split");
      if (fraction < 0.3 || fraction > 0.7) {
        throw new Issue("INVALID_PAYLOAD", "split.trainFraction must be 0.3-0.7");
      }
    }
    const strength = optNumField(input, "ridgeStrength", "input");
    if (strength !== null && (strength < 0 || strength > 10)) {
      throw new Issue("INVALID_PAYLOAD", "ridgeStrength must be within 0-10");
    }
  } else {
    checkKeys(input, ["targets", "locked", "probabilityTolerance"], "input");
  }
  const seen = new Set<string>();
  const layouts: { ids: string[]; versions: Map<string, string> }[] = [];
  for (const [index, target] of arrayAt(input["targets"], "targets").entries()) {
    checkFusionTarget(target, `targets[${index}]`, stage !== "predict");
    const obj = target as Obj;
    const key = obj["targetKey"] as string;
    if (seen.has(key)) throw new Issue("INVALID_PAYLOAD", `duplicate targetKey ${key}`);
    seen.add(key);
    const ids: string[] = [];
    const versions = new Map<string, string>();
    for (const candidate of obj["candidates"] as Obj[]) {
      const id = candidate["candidateId"] as string;
      ids.push(id);
      versions.set(id, candidate["candidateVersion"] as string);
    }
    layouts.push({ ids: ids.sort(), versions });
  }
  if (layouts.length > 0) {
    const first = layouts[0] as { ids: string[]; versions: Map<string, string> };
    for (const layout of layouts) {
      if (layout.ids.join("|") !== first.ids.join("|")) {
        throw new Issue("INVALID_PAYLOAD", "all targets must share the same candidate set");
      }
      for (const id of layout.ids) {
        if (layout.versions.get(id) !== first.versions.get(id)) {
          throw new Issue("INVALID_PAYLOAD", `candidate ${id} has inconsistent versions`);
        }
      }
    }
    if (stage === "select") {
      const incumbent = input["incumbentId"] as string;
      if (!first.ids.includes(incumbent)) {
        throw new Issue("INVALID_PAYLOAD", "incumbentId is not part of the candidate set");
      }
    }
  }
  if (stage !== "select") {
    const locked = objectAt(input["locked"], "locked");
    checkKeys(
      locked,
      [
        "candidateIds",
        "weights",
        "incumbentId",
        "bestSingleId",
        "ridgeStrength",
        "trainFraction",
        "trainEndMs",
        "method",
        "configHash"
      ],
      "locked"
    );
    const ids = arrayAt(locked["candidateIds"], "locked.candidateIds");
    const weights = arrayAt(locked["weights"], "locked.weights");
    if (ids.length !== weights.length || ids.length < 2) {
      throw new Issue("INVALID_PAYLOAD", "locked candidateIds and weights must align");
    }
    let total = 0;
    for (const [index, weight] of weights.entries()) {
      if (!isFiniteNumber(weight) || weight < 0) {
        throw new Issue("INVALID_PAYLOAD", `locked.weights[${index}] must be finite and non-negative`);
      }
      total += weight;
    }
    if (Math.abs(total - 1) > DEFAULT_TOLERANCE) {
      throw new Issue("INVALID_PAYLOAD", "locked weights must sum to 1");
    }
    strField(locked, "incumbentId", "locked");
    strField(locked, "bestSingleId", "locked");
    intField(locked, "trainEndMs", "locked");
    optStrField(locked, "configHash", "locked");
  }
};

const checkLaggedTarget = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "participantKey",
      "targetKey",
      "taskId",
      "occurredAtMs",
      "availableAtMs",
      "abilityLevel",
      "difficulty",
      "assistance",
      "independentContribution",
      "reviewStatus",
      "seriesKey",
      "targetScale"
    ],
    path
  );
  strField(obj, "participantKey", path);
  strField(obj, "targetKey", path);
  strField(obj, "taskId", path);
  const occurred = intField(obj, "occurredAtMs", path);
  const available = intField(obj, "availableAtMs", path);
  if (occurred < 0 || available < occurred) {
    throw new Issue("INVALID_PAYLOAD", `${path} must satisfy 0 <= occurredAtMs <= availableAtMs`);
  }
  levelField(obj, "abilityLevel", path);
  const difficulty = strField(obj, "difficulty", path);
  if (!["easy", "moderate", "hard"].includes(difficulty)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.difficulty must be easy, moderate or hard`);
  }
  const assistance = optStrField(obj, "assistance", path);
  if (assistance !== null && !["independent", "ai_assisted", "tool_assisted", "delegated"].includes(assistance)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.assistance is not supported`);
  }
  optBoolField(obj, "independentContribution", path);
  const review = optStrField(obj, "reviewStatus", path);
  if (review !== null && !["provisional", "user_confirmed", "system_verified", "rejected"].includes(review)) {
    throw new Issue("INVALID_PAYLOAD", `${path}.reviewStatus is not supported`);
  }
  const targetScale = optStrField(obj, "targetScale", path);
  if (targetScale !== null && targetScale !== "ordinal_0_4") {
    throw new Issue("INVALID_PAYLOAD", `${path}.targetScale must be ordinal_0_4`);
  }
};

const checkHabit = (value: unknown, path: string, indicator: string): void => {
  const obj = objectAt(value, path);
  checkKeys(obj, ["participantKey", "occurredAtMs", "availableAtMs", "value", "taskId", "source"], path);
  strField(obj, "participantKey", path);
  const occurred = intField(obj, "occurredAtMs", path);
  const available = intField(obj, "availableAtMs", path);
  if (occurred < 0 || available < occurred) {
    throw new Issue("INVALID_PAYLOAD", `${path} must satisfy 0 <= occurredAtMs <= availableAtMs`);
  }
  const habitValue = numField(obj, "value", path);
  if (indicator === "practice_volume") {
    if (habitValue < 0) throw new Issue("INVALID_PAYLOAD", `${path}.value must be non-negative`);
  } else if (!Number.isInteger(habitValue) || habitValue < 0 || habitValue > 4) {
    throw new Issue("INVALID_PAYLOAD", `${path}.value must be an integer 0-4`);
  }
  optStrField(obj, "taskId", path);
  optStrField(obj, "source", path);
};

const checkLaggedInput = (input: Obj, stage: ResearchStage): void => {
  const indicator = strField(input, "habitIndicator", "input");
  if (!["initiation", "execution", "practice_volume"].includes(indicator)) {
    throw new Issue("INVALID_PAYLOAD", "habitIndicator is not supported");
  }
  strField(input, "abilityCode", "input");
  for (const [index, row] of arrayAt(input["observations"], "observations").entries()) {
    checkLaggedTarget(row, `observations[${index}]`);
  }
  for (const [index, row] of arrayAt(input["habit"], "habit").entries()) {
    checkHabit(row, `habit[${index}]`, indicator);
  }
  if (stage === "select") {
    checkKeys(
      input,
      ["abilityCode", "habitIndicator", "observations", "habit", "split", "ridgeStrength", "minimumTrainTargets"],
      "input"
    );
    if (input["split"] !== undefined && input["split"] !== null) {
      const split = objectAt(input["split"], "split");
      checkKeys(split, ["trainFraction", "lagCandidatesDays", "windowDays", "innerTrainFraction"], "split");
      const fraction = optNumField(split, "trainFraction", "split");
      if (fraction !== null && (fraction < 0.3 || fraction > 0.9)) {
        throw new Issue("INVALID_PAYLOAD", "split.trainFraction must be 0.3-0.9");
      }
      const window = optIntField(split, "windowDays", "split");
      if (window !== null && (window < 1 || window > 90)) {
        throw new Issue("INVALID_PAYLOAD", "split.windowDays must be 1-90");
      }
      if (split["lagCandidatesDays"] !== undefined) {
        for (const [index, lag] of arrayAt(split["lagCandidatesDays"], "split.lagCandidatesDays").entries()) {
          if (!isInt(lag) || lag < 0 || lag > 60) {
            throw new Issue("INVALID_PAYLOAD", `split.lagCandidatesDays[${index}] must be 0-60`);
          }
        }
      }
    }
    const strength = optNumField(input, "ridgeStrength", "input");
    if (strength !== null && (strength <= 0 || strength > 100)) {
      throw new Issue("INVALID_PAYLOAD", "ridgeStrength must be within (0,100]");
    }
  } else {
    checkKeys(
      input,
      [
        "abilityCode",
        "habitIndicator",
        "observations",
        "habit",
        "locked",
        "minimumTestTargets",
        "minimumParticipants",
        "split",
        "ridgeStrength",
        "minimumTrainTargets"
      ],
      "input"
    );
    const locked = objectAt(input["locked"], "locked");
    checkKeys(
      locked,
      [
        "abilityCode",
        "habitIndicator",
        "lagDays",
        "windowDays",
        "ridgeStrength",
        "innerTrainFraction",
        "trainFraction",
        "trainEndMs",
        "featureNames",
        "normalization",
        "coefficients",
        "configHash"
      ],
      "locked"
    );
    intField(locked, "lagDays", "locked");
    intField(locked, "windowDays", "locked");
    intField(locked, "trainEndMs", "locked");
    const normalization = objectAt(locked["normalization"], "locked.normalization");
    const coefficients = objectAt(locked["coefficients"], "locked.coefficients");
    for (const dimension of ["baseline", "enhanced"]) {
      const norm = objectAt(normalization[dimension], `locked.normalization.${dimension}`);
      const means = arrayAt(norm["means"], `locked.normalization.${dimension}.means`);
      const sds = arrayAt(norm["sds"], `locked.normalization.${dimension}.sds`);
      const coefs = arrayAt(coefficients[dimension], `locked.coefficients.${dimension}`);
      if (means.length !== sds.length || coefs.length !== means.length + 1) {
        throw new Issue("INVALID_PAYLOAD", "locked normalization and coefficients are misaligned");
      }
      for (const [index, value] of means.entries()) {
        if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `locked mean ${index} must be finite`);
      }
      for (const [index, value] of sds.entries()) {
        if (!isFiniteNumber(value) || value <= 0) {
          throw new Issue("INVALID_PAYLOAD", `locked sd ${index} must be positive`);
        }
      }
      for (const [index, value] of coefs.entries()) {
        if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `locked coefficient ${index} must be finite`);
      }
    }
    optStrField(locked, "configHash", "locked");
  }
};

const checkUtilityInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "score") {
    checkKeys(input, ["extractions", "labels"], "input");
    for (const [index, row] of arrayAt(input["extractions"], "extractions").entries()) {
      const obj = objectAt(row, `extractions[${index}]`);
      checkKeys(obj, ["itemKey", "predicted"], `extractions[${index}]`);
      strField(obj, "itemKey", `extractions[${index}]`);
      const predicted = strField(obj, "predicted", `extractions[${index}]`);
      if (!["present", "absent", "abstain"].includes(predicted)) {
        throw new Issue("INVALID_PAYLOAD", "predicted must be present, absent or abstain");
      }
    }
    for (const [index, row] of arrayAt(input["labels"], "labels").entries()) {
      const obj = objectAt(row, `labels[${index}]`);
      checkKeys(obj, ["itemKey", "truth"], `labels[${index}]`);
      strField(obj, "itemKey", `labels[${index}]`);
      const truth = strField(obj, "truth", `labels[${index}]`);
      if (!["present", "absent"].includes(truth)) {
        throw new Issue("INVALID_PAYLOAD", "truth must be present or absent");
      }
    }
    return;
  }
  checkKeys(
    input,
    ["states", "questions", "utility", "posteriorSupported", "minimumNetUtility", "probabilityTolerance"],
    "input"
  );
  const states = arrayAt(input["states"], "states");
  if (states.length < 2) throw new Issue("INVALID_PAYLOAD", "states needs at least two entries");
  let posteriorTotal = 0;
  const stateKeys = new Set<string>();
  for (const [index, row] of states.entries()) {
    const obj = objectAt(row, `states[${index}]`);
    checkKeys(obj, ["stateKey", "posterior"], `states[${index}]`);
    const key = strField(obj, "stateKey", `states[${index}]`);
    if (stateKeys.has(key)) throw new Issue("INVALID_PAYLOAD", `duplicate state ${key}`);
    stateKeys.add(key);
    const posterior = numField(obj, "posterior", `states[${index}]`);
    if (posterior < 0 || posterior > 1) throw new Issue("INVALID_PAYLOAD", "posterior must be within 0-1");
    posteriorTotal += posterior;
  }
  if (Math.abs(posteriorTotal - 1) > DEFAULT_TOLERANCE) {
    throw new Issue("INVALID_PAYLOAD", "state posteriors must sum to 1");
  }
  const questions = arrayAt(input["questions"], "questions");
  if (questions.length === 0) throw new Issue("INVALID_PAYLOAD", "questions must not be empty");
  for (const [index, row] of questions.entries()) {
    const path = `questions[${index}]`;
    const obj = objectAt(row, path);
    checkKeys(
      obj,
      ["questionKey", "answerKeys", "answerProbabilities", "burden", "privacyCost", "consent", "cooldownActive"],
      path
    );
    strField(obj, "questionKey", path);
    const answers = arrayAt(obj["answerKeys"], `${path}.answerKeys`);
    if (answers.length < 2 || answers.length > 8) {
      throw new Issue("INVALID_PAYLOAD", `${path}.answerKeys must have 2-8 entries`);
    }
    const answerKeys = answers.map((answer, answerIndex) => {
      if (!isText(answer)) throw new Issue("INVALID_PAYLOAD", `${path}.answerKeys[${answerIndex}] must be a string`);
      return answer;
    });
    if (new Set(answerKeys).size !== answerKeys.length) {
      throw new Issue("INVALID_PAYLOAD", `${path}.answerKeys must be unique`);
    }
    const rows = arrayAt(obj["answerProbabilities"], `${path}.answerProbabilities`);
    if (rows.length !== states.length) {
      throw new Issue("INVALID_PAYLOAD", `${path}.answerProbabilities must cover every state`);
    }
    const seenStates = new Set<string>();
    for (const [rowIndex, entry] of rows.entries()) {
      const rowPath = `${path}.answerProbabilities[${rowIndex}]`;
      const rowObj = objectAt(entry, rowPath);
      checkKeys(rowObj, ["stateKey", "probabilities"], rowPath);
      const stateKey = strField(rowObj, "stateKey", rowPath);
      if (!stateKeys.has(stateKey)) throw new Issue("INVALID_PAYLOAD", `unknown state ${stateKey}`);
      if (seenStates.has(stateKey)) throw new Issue("INVALID_PAYLOAD", `duplicate state row ${stateKey}`);
      seenStates.add(stateKey);
      distribution(rowObj["probabilities"], answerKeys.length, `${rowPath}.probabilities`);
    }
    const burden = optNumField(obj, "burden", path);
    if (burden !== null && (burden < 0 || burden > 100)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.burden must be 0-100`);
    }
    const privacy = optNumField(obj, "privacyCost", path);
    if (privacy !== null && (privacy < 0 || privacy > 100)) {
      throw new Issue("INVALID_PAYLOAD", `${path}.privacyCost must be 0-100`);
    }
    optBoolField(obj, "consent", path);
    optBoolField(obj, "cooldownActive", path);
  }
  if (input["utility"] !== undefined) {
    const utility = objectAt(input["utility"], "utility");
    checkKeys(utility, ["informationWeight", "burdenWeight", "privacyWeight"], "utility");
    for (const key of ["informationWeight", "burdenWeight", "privacyWeight"]) {
      const value = optNumField(utility, key, "utility");
      if (value !== null && (value < 0 || value > 100)) {
        throw new Issue("INVALID_PAYLOAD", `utility.${key} must be 0-100`);
      }
    }
  }
  const minimum = optNumField(input, "minimumNetUtility", "input");
  if (minimum !== null && (minimum < -100 || minimum > 100)) {
    throw new Issue("INVALID_PAYLOAD", "minimumNetUtility must be within -100-100");
  }
  optBoolField(input, "posteriorSupported", "input");
};

const checkInput = (modelCode: string, mode: string, stage: ResearchStage, input: unknown): void => {
  const obj = objectAt(input, "input");
  if (modelCode === "ability-irt-research-v1" && mode === "volatility") {
    checkVolatilityInput(obj, stage);
    return;
  }
  if (modelCode === "ability-irt-research-v1" && mode === "measurement") {
    checkMeasurementInput(obj);
    return;
  }
  if (modelCode === "habit-dual-v1") {
    checkDualInput(obj, stage);
    return;
  }
  if (modelCode === "stacking-time-v1") {
    checkFusionInput(obj, stage);
    return;
  }
  if (modelCode === "evidence-utility-v1") {
    checkUtilityInput(obj, stage);
    return;
  }
  if (modelCode === "habit-ability-lag-v1") {
    checkLaggedInput(obj, stage);
  }
};

const checkBudget = (value: unknown): void => {
  if (value === undefined || value === null) return;
  const budget = objectAt(value, "budget");
  checkKeys(budget, ["maxObservations", "maxCandidates", "maxIterations", "maxThreads"], "budget");
  const ranges: Record<string, [number, number]> = {
    maxObservations: [1, 1_000_000],
    maxCandidates: [1, 1024],
    maxIterations: [1, 1_000_000],
    maxThreads: [1, 8]
  };
  for (const [key, [low, high]] of Object.entries(ranges)) {
    const valueAtKey = optIntField(budget, key, "budget");
    if (valueAtKey !== null && (valueAtKey < low || valueAtKey > high)) {
      throw new Issue("INVALID_PAYLOAD", `budget.${key} must be ${low}-${high}`);
    }
  }
};

export const validateRunPayload = (value: unknown): ValidationResult<ResearchPayload> => {
  try {
    const payload = objectAt(value, "payload");
    checkKeys(
      payload,
      [
        "schemaVersion",
        "jobKey",
        "modelCode",
        "mode",
        "stage",
        "inputRevision",
        "asOfMs",
        "seed",
        "budget",
        "dataOrigin",
        "input"
      ],
      "payload"
    );
    if (payload["schemaVersion"] !== 2) {
      throw new Issue("INVALID_PAYLOAD", "schemaVersion must be 2 for research payloads");
    }
    const jobKey = strField(payload, "jobKey", "payload");
    const modelCode = strField(payload, "modelCode", "payload");
    const mode = strField(payload, "mode", "payload");
    const stageRaw = strField(payload, "stage", "payload");
    if (!(STAGES as readonly string[]).includes(stageRaw)) {
      throw new Issue("INVALID_PAYLOAD", "stage must be select, predict, score or decide");
    }
    const stage = stageRaw as ResearchStage;
    const revision = payload["inputRevision"];
    if (!isText(revision) && !isInt(revision)) {
      throw new Issue("INVALID_PAYLOAD", "inputRevision must be a string or integer");
    }
    const asOfMs = intField(payload, "asOfMs", "payload");
    if (asOfMs < 0) throw new Issue("INVALID_PAYLOAD", "asOfMs must be non-negative");
    intField(payload, "seed", "payload");
    checkBudget(payload["budget"]);
    const dataOrigin = strField(payload, "dataOrigin", "payload");
    if (!["synthetic", "public_research", "authorized_product_sample"].includes(dataOrigin)) {
      throw new Issue("INVALID_PAYLOAD", "dataOrigin is not supported");
    }
    if (PENDING_MODELS.includes(modelCode)) {
      checkInput(modelCode, mode, stage, payload["input"]);
      return {
        ok: true,
        value: payload as unknown as ResearchPayload
      };
    }
    const modes = IMPLEMENTED_MODELS[modelCode];
    if (!modes) throw new Issue("UNKNOWN_MODEL", `modelCode ${modelCode} is not registered`);
    const stages = modes[mode];
    if (!stages) throw new Issue("UNKNOWN_MODE", `mode ${mode} is not implemented for ${modelCode}`);
    if (!stages.includes(stage)) {
      throw new Issue("UNSUPPORTED_STAGE", `stage ${stage} is not declared by ${modelCode} / ${mode}`);
    }
    checkInput(modelCode, mode, stage, payload["input"]);
    return { ok: true, value: payload as unknown as ResearchPayload };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_PAYLOAD", message: String(error) };
  }
};

export const validateRequestLine = (line: string): ValidationResult<ResearchRequest> => {
  try {
    if (new TextEncoder().encode(line).length > MAX_FRAME_BYTES) {
      throw new Issue("FRAME_TOO_LARGE", `request frame exceeds ${MAX_FRAME_BYTES} bytes`);
    }
    const nonEmpty = line.split(/\r?\n/u).filter((entry) => entry.trim().length > 0);
    if (nonEmpty.length === 0) throw new Issue("PROTOCOL_INVALID", "empty request");
    if (nonEmpty.length > 1) throw new Issue("PROTOCOL_INVALID", "one request per process is required");
    let value: unknown;
    try {
      value = JSON.parse(nonEmpty[0] as string);
    } catch {
      throw new Issue("INVALID_JSON", "request is not valid JSON");
    }
    const envelope = objectAt(value, "envelope");
    checkKeys(envelope, ["protocolVersion", "requestId", "op", "payload"], "envelope");
    if (envelope["protocolVersion"] !== 1) {
      throw new Issue("PROTOCOL_INVALID", "protocolVersion must be 1");
    }
    const requestId = strField(envelope, "requestId", "envelope");
    const op = strField(envelope, "op", "envelope");
    if (op === "describe") {
      return {
        ok: true,
        value: { protocolVersion: 1, requestId, op: "describe" }
      };
    }
    if (op !== "run") throw new Issue("UNKNOWN_OP", "op must be describe or run");
    if (envelope["payload"] === undefined) {
      throw new Issue("PROTOCOL_INVALID", "run requires a payload");
    }
    const payload = validateRunPayload(envelope["payload"]);
    if (!payload.ok) return payload;
    return {
      ok: true,
      value: { protocolVersion: 1, requestId, op: "run", payload: payload.value }
    };
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "PROTOCOL_INVALID", message: String(error) };
  }
};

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

export const validateProtocolResponse = (
  value: unknown
): ValidationResult<{ ok: boolean; result?: RunResult | DescribeResult }> => {
  try {
    const response = objectAt(value, "response");
    if (response["protocolVersion"] !== 1) throw new Issue("INVALID_RESULT", "protocolVersion must be 1");
    strField(response, "requestId", "response");
    if (response["ok"] === false) {
      strField(response, "errorCode", "response");
      return { ok: true, value: { ok: false } };
    }
    if (response["ok"] !== true) throw new Issue("INVALID_RESULT", "ok must be boolean");
    const result = objectAt(response["result"], "result");
    if (result["engineLanguage"] !== undefined) {
      const validated = response["op"] === "describe"
        ? validateDescribeResult(result)
        : validateRunResult(result);
      if (!validated.ok) return validated;
      return { ok: true, value: { ok: true, result: validated.value } };
    }
    throw new Issue("INVALID_RESULT", "result is not a research engine result");
  } catch (error) {
    if (error instanceof Issue) {
      return { ok: false, errorCode: error.code, message: error.message };
    }
    return { ok: false, errorCode: "INVALID_RESULT", message: String(error) };
  }
};

export const protocolDescription = (): {
  protocolVersion: 1;
  schemaVersion: 2;
  maxFrameBytes: number;
  maxRequestIdChars: number;
  stages: ResearchStage[];
  distributionTolerance: number;
} => ({
  protocolVersion: 1,
  schemaVersion: 2,
  maxFrameBytes: MAX_FRAME_BYTES,
  maxRequestIdChars: MAX_ID_CHARS,
  stages: [...STAGES],
  distributionTolerance: DEFAULT_TOLERANCE
});