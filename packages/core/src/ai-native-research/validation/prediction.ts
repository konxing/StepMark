import type { ResearchStage } from "../types.ts";
import {
  type Obj, DEFAULT_TOLERANCE, Issue, isFiniteNumber, isInt, objectAt, arrayAt, checkKeys, strField,
  optStrField, intField, optIntField, numField, optNumField, optBoolField, distribution, levelField
} from "./primitives.ts";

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

export const checkFusionInput = (input: Obj, stage: ResearchStage): void => {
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
  if (review !== null &&
      !["provisional", "user_confirmed", "system_verified", "human_reviewed", "ai_reviewed", "rejected"].includes(review)) {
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

export const checkLaggedInput = (input: Obj, stage: ResearchStage): void => {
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
