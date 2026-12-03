import type { ResearchStage } from "../types.ts";
import {
  type Obj, DEFAULT_TOLERANCE, Issue, isText, objectAt, arrayAt, checkKeys, strField, optStrField,
  intField, optIntField, numField, optNumField, boolField, optBoolField, distribution
} from "./primitives.ts";

export const checkUtilityInput = (input: Obj, stage: ResearchStage): void => {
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

const checkInterventionDecide = (input: Obj): void => {
  checkKeys(
    input,
    [
      "ownerKey",
      "goal",
      "state",
      "obstacles",
      "strategyWhitelist",
      "history",
      "utility",
      "decisionWindowDays",
      "evidenceStatus"
    ],
    "input"
  );
  strField(input, "ownerKey", "input");
  const goal = objectAt(input["goal"], "input.goal");
  checkKeys(goal, ["goalRef", "goalVersion", "approved", "revoked", "approvedAtMs", "scope"], "input.goal");
  strField(goal, "goalRef", "input.goal");
  strField(goal, "goalVersion", "input.goal");
  boolField(goal, "approved", "input.goal");
  boolField(goal, "revoked", "input.goal");
  intField(goal, "approvedAtMs", "input.goal");
  const scope = arrayAt(goal["scope"], "input.goal.scope");
  if (scope.some((entry) => !isText(entry))) throw new Issue("INVALID_PAYLOAD", "input.goal.scope must be strings");
  const state = objectAt(input["state"], "input.state");
  checkKeys(
    state,
    ["phase", "cooldownUntilMs", "burdenPreference", "maxBurden", "sensitiveConsent", "refusedCandidateIds"],
    "input.state"
  );
  const phase = strField(state, "phase", "input.state");
  if (!["active", "paused", "refused", "cooldown"].includes(phase)) {
    throw new Issue("INVALID_PAYLOAD", "input.state.phase is not supported");
  }
  optIntField(state, "cooldownUntilMs", "input.state");
  const preference = optStrField(state, "burdenPreference", "input.state");
  if (preference !== null && !["low", "medium", "high"].includes(preference)) {
    throw new Issue("INVALID_PAYLOAD", "input.state.burdenPreference is not supported");
  }
  const maxBurden = optNumField(state, "maxBurden", "input.state");
  if (maxBurden !== null && (maxBurden < 0 || maxBurden > 100)) {
    throw new Issue("INVALID_PAYLOAD", "input.state.maxBurden must be within 0-100");
  }
  optBoolField(state, "sensitiveConsent", "input.state");
  if (state["refusedCandidateIds"] !== undefined && state["refusedCandidateIds"] !== null) {
    const refused = arrayAt(state["refusedCandidateIds"], "input.state.refusedCandidateIds");
    if (refused.some((entry) => !isText(entry))) {
      throw new Issue("INVALID_PAYLOAD", "input.state.refusedCandidateIds must be strings");
    }
  }
  const obstacles = arrayAt(input["obstacles"], "input.obstacles");
  for (const [index, obstacle] of obstacles.entries()) {
    const obj = objectAt(obstacle, `input.obstacles[${index}]`);
    checkKeys(obj, ["obstacleKey", "kind", "source", "evidenceRefs", "severity"], `input.obstacles[${index}]`);
    strField(obj, "obstacleKey", `input.obstacles[${index}]`);
    const kind = strField(obj, "kind", `input.obstacles[${index}]`);
    if (!["time", "energy", "cue", "task_size", "difficulty", "feedback", "schedule", "sensitive"].includes(kind)) {
      throw new Issue("INVALID_PAYLOAD", `input.obstacles[${index}].kind is not supported`);
    }
    strField(obj, "source", `input.obstacles[${index}]`);
    const refs = arrayAt(obj["evidenceRefs"], `input.obstacles[${index}].evidenceRefs`);
    if (refs.length === 0 || refs.some((entry) => !isText(entry))) {
      throw new Issue("INVALID_PAYLOAD", `input.obstacles[${index}].evidenceRefs must be non-empty strings`);
    }
    const severity = optNumField(obj, "severity", `input.obstacles[${index}]`);
    if (severity !== null && (severity < 0 || severity > 1)) {
      throw new Issue("INVALID_PAYLOAD", `input.obstacles[${index}].severity must be within 0-1`);
    }
  }
  const whitelist = arrayAt(input["strategyWhitelist"], "input.strategyWhitelist");
  if (whitelist.some((entry) => !isText(entry))) {
    throw new Issue("INVALID_PAYLOAD", "input.strategyWhitelist must be strings");
  }
  const history = arrayAt(input["history"], "input.history");
  for (const [index, row] of history.entries()) {
    const obj = objectAt(row, `input.history[${index}]`);
    checkKeys(
      obj,
      ["feedbackId", "candidateId", "ownerKey", "goalVersion", "closed", "independent", "availableAtMs", "value", "burden", "source"],
      `input.history[${index}]`
    );
    strField(obj, "feedbackId", `input.history[${index}]`);
    strField(obj, "candidateId", `input.history[${index}]`);
    strField(obj, "ownerKey", `input.history[${index}]`);
    strField(obj, "goalVersion", `input.history[${index}]`);
    boolField(obj, "closed", `input.history[${index}]`);
    boolField(obj, "independent", `input.history[${index}]`);
    intField(obj, "availableAtMs", `input.history[${index}]`);
    const value = numField(obj, "value", `input.history[${index}]`);
    if (value < -1 || value > 1) throw new Issue("INVALID_PAYLOAD", `input.history[${index}].value must be within -1-1`);
    optNumField(obj, "burden", `input.history[${index}]`);
    strField(obj, "source", `input.history[${index}]`);
  }
  if (input["utility"] !== undefined && input["utility"] !== null) {
    const utility = objectAt(input["utility"], "input.utility");
    checkKeys(
      utility,
      ["progressWeight", "burdenWeight", "riskWeight", "historyPriorStrength", "priorProgressSd", "minimumNetUtility"],
      "input.utility"
    );
    for (const key of [
      "progressWeight",
      "burdenWeight",
      "riskWeight",
      "historyPriorStrength",
      "priorProgressSd",
      "minimumNetUtility"
    ]) {
      optNumField(utility, key, "input.utility");
    }
  }
  const window = optIntField(input, "decisionWindowDays", "input");
  if (window !== null && (window < 1 || window > 30)) {
    throw new Issue("INVALID_PAYLOAD", "input.decisionWindowDays must be within 1-30");
  }
  const evidence = optStrField(input, "evidenceStatus", "input");
  if (evidence !== null && !["sufficient", "insufficient", "conflicting"].includes(evidence)) {
    throw new Issue("INVALID_PAYLOAD", "input.evidenceStatus is not supported");
  }
};

const checkInterventionDecision = (value: unknown, path: string): void => {
  const obj = objectAt(value, path);
  checkKeys(
    obj,
    [
      "decisionId",
      "ownerKey",
      "goalRef",
      "goalVersion",
      "selectedCandidateId",
      "windowStartMs",
      "windowEndMs",
      "policyHash",
      "policyVersion",
      "policy",
      "expectedProgress",
      "expectedUtility",
      "selectionBasis",
      "rulePriorProgress",
      "burden",
      "risk"
    ],
    path
  );
  for (const key of ["decisionId", "ownerKey", "goalRef", "goalVersion", "selectedCandidateId", "policyHash", "policyVersion"]) {
    strField(obj, key, path);
  }
  const start = intField(obj, "windowStartMs", path);
  const end = intField(obj, "windowEndMs", path);
  if (end <= start) throw new Issue("INVALID_PAYLOAD", `${path}.windowEndMs must be after windowStartMs`);
  const policy = objectAt(obj["policy"], `${path}.policy`);
  if (policy["model"] !== "intervention-rule-v1") {
    throw new Issue("INVALID_PAYLOAD", `${path}.policy.model is not supported`);
  }
  optNumField(obj, "expectedProgress", path);
  optNumField(obj, "expectedUtility", path);
  strField(obj, "selectionBasis", path);
  numField(obj, "rulePriorProgress", path);
  numField(obj, "burden", path);
  numField(obj, "risk", path);
};

export const checkInterventionInput = (input: Obj, stage: ResearchStage): void => {
  if (stage === "decide") {
    checkInterventionDecide(input);
    return;
  }
  checkKeys(input, ["decision", "feedback"], "input");
  checkInterventionDecision(input["decision"], "input.decision");
  const feedback = arrayAt(input["feedback"], "input.feedback");
  for (const [index, row] of feedback.entries()) {
    const obj = objectAt(row, `input.feedback[${index}]`);
    checkKeys(
      obj,
      [
        "feedbackId",
        "decisionId",
        "ownerKey",
        "candidateId",
        "kind",
        "value",
        "burden",
        "availableAtMs",
        "closed",
        "independent",
        "source",
        "refusal"
      ],
      `input.feedback[${index}]`
    );
    strField(obj, "feedbackId", `input.feedback[${index}]`);
    strField(obj, "decisionId", `input.feedback[${index}]`);
    strField(obj, "ownerKey", `input.feedback[${index}]`);
    strField(obj, "candidateId", `input.feedback[${index}]`);
    const kind = optStrField(obj, "kind", `input.feedback[${index}]`) ?? "progress";
    if (!["progress", "burden", "refusal"].includes(kind)) {
      throw new Issue("INVALID_PAYLOAD", `input.feedback[${index}].kind is not supported`);
    }
    if (kind === "progress") {
      const value = numField(obj, "value", `input.feedback[${index}]`);
      if (value < -1 || value > 1) throw new Issue("INVALID_PAYLOAD", `input.feedback[${index}].value must be within -1-1`);
    }
    if (kind === "burden") {
      const burden = numField(obj, "burden", `input.feedback[${index}]`);
      if (burden < 0 || burden > 100) throw new Issue("INVALID_PAYLOAD", `input.feedback[${index}].burden must be within 0-100`);
    }
    if (kind === "refusal") {
      const refusal = optBoolField(obj, "refusal", `input.feedback[${index}]`);
      if (refusal === false) throw new Issue("INVALID_PAYLOAD", `input.feedback[${index}] refusal must be true`);
    }
    intField(obj, "availableAtMs", `input.feedback[${index}]`);
    boolField(obj, "closed", `input.feedback[${index}]`);
    boolField(obj, "independent", `input.feedback[${index}]`);
    strField(obj, "source", `input.feedback[${index}]`);
  }
};
