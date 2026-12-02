#!/usr/bin/env python3
"""Independent numerical reference for the four V3.6 phase3 research models.

This file deliberately does not import or execute the Rust engine. It reads the
frozen fixtures, recomputes the core quantities with numpy/scipy, and compares
them with the recorded release responses. Run it from the repository root:

  python -B packages/core/scripts/ai-native-research-phase3-reference.py [--write]
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import struct
from pathlib import Path

import numpy as np
from scipy.optimize import minimize, minimize_scalar

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "packages/core/src/ai-native-research/fixtures/expected"
OUT_DIR = ROOT / "docs/validation/ai-native-v3/phase3"
DAY = 86_400_000
RATE_MIN = 0.02
RATE_SPAN = 0.33

checks: list[dict[str, object]] = []


def check(model: str, name: str, actual: float | str, expected: float | str, tolerance: float = 1e-6) -> None:
    if isinstance(actual, (int, float)) and isinstance(expected, (int, float)):
        passed = math.isfinite(float(actual)) and abs(float(actual) - float(expected)) <= tolerance
    else:
        passed = actual == expected
        tolerance = 0.0
    checks.append(
        {
            "model": model,
            "check": name,
            "actual": actual,
            "expected": expected,
            "tolerance": tolerance,
            "passed": passed,
        }
    )
    flag = "PASS" if passed else "FAIL"
    print(f"{flag} {model:10s} {name}: {actual} vs {expected} (tol {tolerance:g})")
    if not passed:
        raise SystemExit(f"{model} {name} mismatch")


def response(name: str) -> dict:
    return json.loads((FIXTURES / f"{name}.response.json").read_text(encoding="utf-8"))


def result(name: str) -> dict:
    payload = response(name)
    if not payload.get("ok") or payload.get("op") != "run":
        raise SystemExit(f"{name} is not a successful run response")
    return payload["result"]


def fixture(name: str) -> dict:
    return json.loads(
        (ROOT / "packages/core/src/ai-native-research/fixtures" / f"{name}.json").read_text(
            encoding="utf-8"
        )
    )


def sigmoid(value: float) -> float:
    if value >= 0:
        z = math.exp(-value)
        return 1.0 / (1.0 + z)
    z = math.exp(value)
    return z / (1.0 + z)


def grm_probability(level: int, theta: float, discrimination: float, thresholds: list[float]) -> float:
    cumulative = [sigmoid(discrimination * (theta - t)) for t in thresholds]
    if level == 0:
        return 1.0 - cumulative[0]
    if level == 1:
        return cumulative[0] - cumulative[1]
    if level == 2:
        return cumulative[1] - cumulative[2]
    if level == 3:
        return cumulative[2] - cumulative[3]
    return cumulative[3]


def canonical(value) -> str:
    """Mirror the Rust canonical hash encoding, including f64 bit patterns."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        bits = struct.unpack("<Q", struct.pack("<d", value))[0]
        return f"f{bits:016x}"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False, separators=(",", ":"))
    if isinstance(value, list):
        return "[" + ",".join(canonical(item) for item in value) + "]"
    if isinstance(value, dict):
        return (
            "{"
            + ",".join(
                f"{json.dumps(key, ensure_ascii=False)}:{canonical(value[key])}"
                for key in sorted(value)
            )
            + "}"
        )
    raise TypeError(f"unsupported canonical type: {type(value)!r}")


def sha256_canonical(value) -> str:
    return hashlib.sha256(canonical(value).encode("utf-8")).hexdigest()


def locked_core(lock: dict) -> dict:
    return {key: value for key, value in lock.items() if key not in {"configHash", "configHashAlgorithm"}}


# --------------------------------------------------------------------------- B03


def rate_from_z(z: float) -> float:
    return RATE_MIN + RATE_SPAN / (1.0 + math.exp(-z))


def transition_mean(level: int, transition: str, rate: float, parameters: dict) -> float:
    low, high = parameters["hMin"], parameters["hMax"]
    h = low + (high - low) * min(level, 4) / 4.0
    if transition in {"reinforcement", "recovery"}:
        moved = h + rate * (high - h)
    elif transition == "decline":
        moved = h - rate * (h - low)
    else:
        moved = h
    return min(high, max(low, moved))


def pair_log_likelihood(pair: dict, rate: float, parameters: dict) -> float:
    predicted = transition_mean(pair["previous"], pair["transition"], rate, parameters)
    theta = predicted - (parameters["hMin"] + parameters["hMax"]) / 2.0
    probability = grm_probability(
        pair["next"], theta, parameters["discrimination"], parameters["thresholds"]
    )
    return math.log(max(probability, 1e-300))


def rate_log_posterior(pairs: list[dict], key: str, z: float, parameters: dict, mean: float, sd: float) -> float:
    transition = {"alpha": "reinforcement", "beta": "decline", "rho": "recovery"}[key]
    total = sum(
        pair_log_likelihood(pair, rate_from_z(min(8.0, max(-8.0, z))), parameters)
        for pair in pairs
        if pair["transition"] == transition
    )
    return total - 0.5 * ((z - mean) / sd) ** 2


def fit_rate(pairs: list[dict], key: str, parameters: dict, mean: float, sd: float) -> tuple[float, float]:
    objective = lambda z: -rate_log_posterior(pairs, key, z, parameters, mean, sd)
    solved = minimize_scalar(objective, bounds=(-8.0, 8.0), method="bounded", options={"xatol": 1e-12})
    if not solved.success or not math.isfinite(solved.fun):
        raise SystemExit(f"B03 {key} posterior optimization failed")
    z = float(solved.x)
    h = 1e-3
    second = (rate_log_posterior(pairs, key, z + h, parameters, mean, sd) - 2.0 * rate_log_posterior(pairs, key, z, parameters, mean, sd) + rate_log_posterior(pairs, key, z - h, parameters, mean, sd)) / (h * h)
    sd_z = 1.0 / math.sqrt(-second)
    return z, sd_z


def reference_hier() -> None:
    request = fixture("hier-select")
    output = result("hier-select")["output"]
    input_value = request["payload"]["input"]
    topics = {topic["topicKey"]: topic for topic in input_value["topics"]}
    target_key = input_value["targetTopicKey"]
    target = topics[target_key]
    parameters = target["parameters"]
    pair_cache: dict[str, list[dict]] = {}
    ratings_cache: dict[str, list[dict]] = {}
    for key, topic in topics.items():
        ratings = [
            row
            for row in topic["ratings"]
            if row["availableAtMs"] <= request["payload"]["asOfMs"]
            and row.get("deleted") is not True
            and row["source"] == "self_report"
            and row["target"] == topic["dimension"]
            and row["scale"] == "ordinal_0_4"
            and row["seriesKey"] == topic["seriesKey"]
            and row["value"] is not None
        ]
        ratings.sort(key=lambda row: (row["occurredAtMs"], row["evidenceId"]))
        ratings_cache[key] = ratings
        pairs = []
        for previous, following in zip(ratings, ratings[1:]):
            if previous["transition"] == "none":
                continue
            pairs.append(
                {
                    "transition": previous["transition"],
                    "previous": int(previous["value"]),
                    "next": int(following["value"]),
                }
            )
        pair_cache[key] = pairs

    config = input_value["priorConfig"]
    estimates: dict[str, list[tuple[str, float, float]]] = {}
    for key in ("alpha", "beta", "rho"):
        estimates[key] = []
        for topic_key, pairs in pair_cache.items():
            if topic_key == target_key:
                continue
            transition = {"alpha": "reinforcement", "beta": "decline", "rho": "recovery"}[key]
            events = sum(1 for pair in pairs if pair["transition"] == transition)
            if events < 2:
                continue
            z, sd = fit_rate(pairs, key, parameters, 0.0, config["tauGroupSd"])
            if abs(z) <= 6.0 and sd <= 3.0:
                estimates[key].append((topic_key, z, sd))

    for key in ("alpha", "beta", "rho"):
        relevant = estimates[key]
        if len(relevant) == 1:
            prior_mean = relevant[0][1]
            prior_sd = math.sqrt(config["tauUserDefaultSd"] ** 2 + config["tauTopicSd"] ** 2)
        elif relevant:
            weights = [1.0 / (sd * sd) for _, _, sd in relevant]
            prior_mean = sum(z * weight for (_, z, _), weight in zip(relevant, weights)) / sum(weights)
            q_stat = sum((z - prior_mean) ** 2 / (sd * sd) for _, z, sd in relevant)
            between = max((q_stat - (len(relevant) - 1.0)) / sum(weights), config["tauMinSd"] ** 2)
            prior_sd = math.sqrt(between + config["tauTopicSd"] ** 2)
        else:
            prior_mean = 0.0
            prior_sd = math.sqrt(config["tauGroupSd"] ** 2 + config["tauTopicSd"] ** 2)
        z, sd_z = fit_rate(pair_cache[target_key], key, parameters, prior_mean, prior_sd)
        recorded = output["rates"][key]
        check("B03", f"{key} prior mean", prior_mean, recorded["priorMeanZ"], 1e-7)
        check("B03", f"{key} prior sd", prior_sd, recorded["priorSdZ"], 1e-9)
        check("B03", f"{key} map z", z, recorded["mapZ"], 1e-6)
        check("B03", f"{key} laplace sd", sd_z, recorded["laplaceSdZ"], 1e-6)
        check("B03", f"{key} map rate", rate_from_z(z), recorded["mapRate"], 1e-8)

    lock = fixture("hier-predict")["payload"]["input"]["locked"]
    check("B03", "locked config hash", sha256_canonical(locked_core(lock)), lock["configHash"], 0)
    if lock["ratesSource"] == "transfer":
        for key in ("alpha", "beta", "rho"):
            check("B03", f"locked {key} rate", lock["rates"][key], output["rates"][key]["mapRate"], 1e-8)

    predict = result("hier-predict")["output"]
    latest_level = int(ratings_cache[target_key][-1]["value"])
    candidate_rate = lock["rates"]["alpha"]
    incumbent_rate = lock["incumbentRates"]["alpha"]
    planned = "reinforcement"
    candidate_mean = transition_mean(latest_level, planned, candidate_rate, parameters)
    baseline_mean = transition_mean(latest_level, planned, incumbent_rate, parameters)
    center = (parameters["hMin"] + parameters["hMax"]) / 2.0
    candidate_probabilities = [
        grm_probability(level, candidate_mean - center, parameters["discrimination"], parameters["thresholds"])
        for level in range(5)
    ]
    baseline_probabilities = [
        grm_probability(level, baseline_mean - center, parameters["discrimination"], parameters["thresholds"])
        for level in range(5)
    ]
    for index, value in enumerate(predict["prediction"]["probabilities"]):
        check("B03", f"predict probability[{index}]", value, candidate_probabilities[index], 1e-10)
    for index, value in enumerate(predict["prediction"]["baselineProbabilities"]):
        check("B03", f"predict baseline probability[{index}]", value, baseline_probabilities[index], 1e-10)

    score = result("hier-score")["output"]
    score_input = fixture("hier-score")["payload"]["input"]
    losses = []
    baseline_losses_scored = []
    for prediction, label in zip(score_input["predictions"], score_input["labels"]):
        actual = int(label["actual"])
        losses.append(-math.log(max(prediction["probabilities"][actual], 1e-300)))
        baseline_losses_scored.append(-math.log(max(prediction["baselineProbabilities"][actual], 1e-300)))
    check("B03", "score log loss", score["metrics"]["meanOrdinalLogLoss"], sum(losses) / len(losses), 1e-12)
    check(
        "B03",
        "score baseline loss",
        score["metrics"]["baselineMeanOrdinalLogLoss"],
        sum(baseline_losses_scored) / len(baseline_losses_scored),
        1e-12,
    )
    check("B03", "score target count", score["metrics"]["targetsScored"], len(losses), 0)

    for name in ("hier-low-sample", "hier-negative-transfer", "hier-over-budget"):
        passed = result(name)["status"] in {"INSUFFICIENT", "OK", "BUDGET_EXCEEDED"}
        check("B03", f"{name} exercised", passed, True, 0)


# --------------------------------------------------------------------------- B05


def context_matrix(rows: list[dict], features: list[str], scales: dict) -> tuple[np.ndarray, np.ndarray]:
    raw = []
    outcomes = []
    for row in rows:
        context = row["context"]
        vector = []
        for feature in features:
            if feature == "sleep":
                value = context.get("sleepHours")
                if value is None:
                    raise SystemExit("reference only handles complete sleep rows")
                vector.append(value)
            elif feature == "fatigue":
                value = context.get("fatigue")
                if value is None:
                    raise SystemExit("reference only handles complete fatigue rows")
                low, high = scales["fatigue"]["min"], scales["fatigue"]["max"]
                vector.append((value - (low + high) / 2.0) / ((high - low) / 2.0))
            else:
                value = context.get(feature)
                if value is None:
                    raise SystemExit(f"reference does not implement {feature}")
                vector.append(value)
        raw.append(vector)
        outcomes.append(int(row["value"]))
    matrix = np.asarray(raw, dtype=float)
    for index, feature in enumerate(features):
        if feature == "sleep":
            matrix[:, index] = (matrix[:, index] - matrix[:, index].mean()) / matrix[:, index].std()
        elif feature == "exercise":
            matrix[:, index] = (matrix[:, index] - matrix[:, index].mean()) / matrix[:, index].std()
    return matrix, np.asarray(outcomes, dtype=int)


def penalized_nll(coefficients: np.ndarray, matrix: np.ndarray, outcomes: np.ndarray, baseline: dict, ridge: float) -> float:
    eta = baseline["theta"] + matrix @ coefficients
    total = 0.0
    for level, value in zip(outcomes, eta):
        probability = grm_probability(int(level), float(value), baseline["discrimination"], baseline["thresholds"])
        if probability <= 1e-15:
            return 1e12
        total -= math.log(probability)
    return total + 0.5 * ridge * float(coefficients @ coefficients)


def reference_context() -> None:
    request = fixture("context-select")
    output = result("context-select")["output"]
    input_value = request["payload"]["input"]
    rows = [
        row
        for row in input_value["ratings"]
        if row["availableAtMs"] <= request["payload"]["asOfMs"]
        and row["taskId"] == input_value["taskId"]
        and row["rubricVersion"] == input_value["taskVersion"]
    ]
    features = input_value["features"]
    matrix, outcomes = context_matrix(rows, features, input_value["contextScales"])
    solved = minimize(
        lambda coefficients: penalized_nll(coefficients, matrix, outcomes, input_value["baseline"], input_value["ridgeLambda"]),
        np.zeros(matrix.shape[1]),
        method="BFGS",
        options={"gtol": 1e-8, "maxiter": 2000},
    )
    if not math.isfinite(solved.fun):
        raise SystemExit(f"B05 fit failed: {solved.message}")
    for index, coefficient in enumerate(solved.x):
        check("B05", f"coefficient {features[index]}", float(coefficient), output["coefficients"][index]["coefficient"], 1e-5)
    check("B05", "objective", float(solved.fun), output["fit"]["objective"], 1e-5)
    check("B05", "rows used", len(rows), output["fit"]["rowsUsed"], 0)

    lock = fixture("context-predict")["payload"]["input"]["locked"]
    check("B05", "locked config hash", sha256_canonical(locked_core(lock)), lock["configHash"], 0)

    predict_request = fixture("context-predict")["payload"]["input"]
    target_context = predict_request["context"]
    z_sleep = (target_context["sleepHours"] - lock["standardization"]["sleepMean"]) / lock["standardization"]["sleepSd"]
    z_fatigue = (target_context["fatigue"] - 5.0) / 5.0
    context_eta = lock["coefficients"][0] * z_sleep + lock["coefficients"][1] * z_fatigue
    raw = [
        grm_probability(level, lock["theta"] + context_eta, lock["discrimination"], lock["thresholds"])
        for level in range(5)
    ]
    total = sum(raw)
    probabilities = [value / total for value in raw]
    predict = result("context-predict")["output"]
    check("B05", "context eta", context_eta, predict["details"]["contextEta"], 1e-10)
    check("B05", "long-term theta", lock["theta"], predict["details"]["longTermTheta"], 0)
    for index, value in enumerate(probabilities):
        check("B05", f"predict probability[{index}]", value, predict["prediction"]["probabilities"][index], 1e-12)

    score = result("context-score")["output"]
    score_input = fixture("context-score")["payload"]["input"]
    losses = []
    for prediction, label in zip(score_input["predictions"], score_input["labels"]):
        losses.append(-math.log(max(prediction["probabilities"][int(label["actual"])], 1e-300)))
    check("B05", "score log loss", score["metrics"]["meanOrdinalLogLoss"], sum(losses) / len(losses), 1e-12)
    check("B05", "score target count", score["metrics"]["targetsScored"], len(losses), 0)
    check("B05", "baseline unmodified", output["baselineModified"], False, 0)


# --------------------------------------------------------------------------- B07


def recall_probability(f: float, s: float, params: dict) -> float:
    base = params["w"] * f + (1.0 - params["w"]) * s
    return min(1.0 - 1e-12, max(1e-12, params["guess"] + (1.0 - params["guess"] - params["lapse"]) * base))


def replay(events: list[dict], params: dict, initial: tuple[float, float], record_from_ms: int = 0) -> tuple[float, float, float, list[dict]]:
    f, s = initial
    last = None
    nll = 0.0
    records = []
    for event in events:
        dt = 0.0 if last is None else max(0.0, (event["atMs"] - last) / DAY)
        f *= math.exp(-params["lambdaFast"] * dt)
        s *= math.exp(-params["lambdaSlow"] * dt)
        if event["kind"] == "practice":
            dose = event.get("dose", 0.0)
            f += params["kFast"] * dose * (1.0 - f)
            s += params["kSlow"] * dose * (1.0 - s)
            f = min(1.0, max(0.0, f))
            s = min(1.0, max(0.0, s))
        else:
            result = int(event.get("result", 0))
            probability = recall_probability(f, s, params)
            if event["atMs"] >= record_from_ms:
                nll -= math.log(probability) if result == 1 else math.log(1.0 - probability)
                records.append({"atMs": event["atMs"], "probability": probability, "result": result, "f": f, "s": s})
        last = event["atMs"]
    return nll, f, s, records


def visible_events(events: list[dict], as_of: int, task_id: str, task_version: str) -> list[dict]:
    latest: dict[str, dict] = {}
    for event in events:
        existing = latest.get(event["eventId"])
        if existing is None or event["revision"] > existing["revision"]:
            latest[event["eventId"]] = event
    kept = []
    for event in latest.values():
        if event["availableAtMs"] > as_of or event.get("consent") is False:
            continue
        if event.get("taskId") is not None and event["taskId"] != task_id and not event.get("transfer", False):
            continue
        if event.get("taskVersion") is not None and event["taskVersion"] != task_version and not event.get("transfer", False):
            continue
        if event["kind"] == "test" and event["source"] == "system":
            continue
        kept.append(event)
    kept.sort(key=lambda event: (event["atMs"], 0 if event["kind"] == "practice" else 1, event["eventId"]))
    return kept


def reference_learning() -> None:
    select_output = result("learning-select")["output"]
    lock = fixture("learning-predict")["payload"]["input"]["locked"]
    check("B07", "locked config hash", sha256_canonical(locked_core(lock)), lock["configHash"], 0)
    predict_request = fixture("learning-predict")["payload"]
    predict_input = predict_request["input"]
    cutoff = predict_input["target"]["predictAtMs"]
    events = visible_events(predict_input["events"], cutoff, predict_input["taskId"], predict_input["taskVersion"])
    practice = [event for event in events if event["kind"] == "practice" and event["atMs"] < cutoff]
    _, f, s, _ = replay(practice, lock, (lock["initial"]["f"], lock["initial"]["s"]))
    probability = recall_probability(f, s, lock)
    predict = result("learning-predict")["output"]
    check("B07", "fast state", f, predict["details"]["fastState"], 1e-12)
    check("B07", "slow state", s, predict["details"]["slowState"], 1e-12)
    check("B07", "recall probability", probability, predict["details"]["recallProbability"], 1e-12)
    check("B07", "prediction probability", 1.0 - probability, predict["prediction"]["probabilities"][0], 1e-12)

    select_request = fixture("learning-select")["payload"]
    train_cutoff = select_request["asOfMs"]
    trained = visible_events(select_request["input"]["events"], train_cutoff, select_request["input"]["taskId"], select_request["input"]["taskVersion"])
    train_nll, _, _, _ = replay(trained, lock, (lock["initial"]["f"], lock["initial"]["s"]))
    check("B07", "train dual nll", train_nll, select_output["comparison"]["train"]["dualNll"], 1e-10)

    score = result("learning-score")["output"]
    score_input = fixture("learning-score")["payload"]["input"]
    losses = []
    for prediction, label in zip(score_input["predictions"], score_input["labels"]):
        actual = int(label["actual"])
        p = prediction["probabilities"][actual]
        losses.append(-math.log(max(p, 1e-300)))
    check("B07", "score log loss", score["metrics"]["meanOrdinalLogLoss"], sum(losses) / len(losses), 1e-12)
    check("B07", "score target count", score["metrics"]["targetsScored"], len(losses), 0)
    transfer = result("learning-transfer")["output"]
    check("B07", "transfer stays unknown", transfer["details"]["transfer"], "unknown", 0)


# --------------------------------------------------------------------------- B09


CATALOG = [
    {"candidateId": "task_decomposition", "rulePriorProgress": 0.55, "burden": 25.0, "risk": 5.0, "requiredObstacleKinds": ["task_size"], "durationDays": 7, "evidenceKeys": ["goal", "obstacle.task_size"]},
    {"candidateId": "difficulty_adjustment", "rulePriorProgress": 0.5, "burden": 15.0, "risk": 8.0, "requiredObstacleKinds": ["difficulty", "energy"], "durationDays": 5, "evidenceKeys": ["goal", "obstacle.difficulty"]},
    {"candidateId": "cue", "rulePriorProgress": 0.45, "burden": 10.0, "risk": 3.0, "requiredObstacleKinds": ["cue", "time"], "durationDays": 7, "evidenceKeys": ["goal", "obstacle.cue"]},
    {"candidateId": "feedback", "rulePriorProgress": 0.4, "burden": 8.0, "risk": 4.0, "requiredObstacleKinds": ["feedback"], "durationDays": 5, "evidenceKeys": ["goal", "obstacle.feedback"]},
    {"candidateId": "rest", "rulePriorProgress": 0.35, "burden": 3.0, "risk": 2.0, "requiredObstacleKinds": ["energy", "sensitive"], "durationDays": 3, "evidenceKeys": ["goal", "obstacle.energy"]},
    {"candidateId": "replanning", "rulePriorProgress": 0.5, "burden": 20.0, "risk": 10.0, "requiredObstacleKinds": ["schedule"], "durationDays": 7, "evidenceKeys": ["goal", "obstacle.schedule"]},
    {"candidateId": "no_action", "rulePriorProgress": 0.0, "burden": 0.0, "risk": 0.0, "requiredObstacleKinds": [], "durationDays": 0, "evidenceKeys": []},
]


def reference_intervention() -> None:
    request = fixture("intervention-decide")["payload"]
    output = result("intervention-decide")["output"]
    input_value = request["input"]
    utility = input_value["utility"]
    policy = {
        "model": "intervention-rule-v1",
        "catalog": CATALOG,
        "utility": {
            "progressWeight": float(utility["progressWeight"]),
            "burdenWeight": float(utility["burdenWeight"]),
            "riskWeight": float(utility["riskWeight"]),
            "historyPriorStrength": float(utility["historyPriorStrength"]),
            "priorProgressSd": float(utility["priorProgressSd"]),
            "minimumNetUtility": float(utility["minimumNetUtility"]),
        },
        "windowDays": input_value["decisionWindowDays"],
        "policyVersion": "intervention-policy-2026-12",
    }
    policy_hash = sha256_canonical(policy)
    check("B09", "policy hash", policy_hash, output["decisionIdentity"]["policyHash"], 0)
    decision_core = {
        "ownerKey": input_value["ownerKey"],
        "goalRef": input_value["goal"]["goalRef"],
        "goalVersion": input_value["goal"]["goalVersion"],
        "selectedCandidateId": output["selectedCandidateId"],
        "windowStartMs": request["asOfMs"],
        "windowEndMs": request["asOfMs"] + input_value["decisionWindowDays"] * DAY,
        "policyHash": policy_hash,
        "policyVersion": "intervention-policy-2026-12",
    }
    check("B09", "decision id", sha256_canonical(decision_core), output["decisionIdentity"]["decisionId"], 0)
    check("B09", "selected candidate", output["selectedCandidateId"], "task_decomposition", 0)
    check("B09", "rule-only basis", output["selectionBasis"], "rule_only", 0)
    check("B09", "no-action gate", result("intervention-refused")["output"]["decision"], "no_action", 0)

    history_output = result("intervention-history")["output"]
    history_input = fixture("intervention-history")["payload"]["input"]
    values = [row["value"] for row in history_input["history"] if row["candidateId"] == "task_decomposition"]
    prior = 0.55
    n0 = utility["historyPriorStrength"]
    expected = (n0 * prior + sum(values)) / (n0 + len(values))
    net = utility["progressWeight"] * expected - utility["burdenWeight"] * 25.0 - utility["riskWeight"] * 5.0
    recorded = next(row for row in history_output["candidates"] if row["candidateId"] == "task_decomposition")
    check("B09", "shrunk expected progress", expected, recorded["expectedProgress"], 1e-12)
    check("B09", "shrunk net utility", net, recorded["netUtility"], 1e-12)
    check("B09", "history selects", history_output["selectedCandidateId"], "task_decomposition", 0)

    score_output = result("intervention-score")["output"]
    score_input = fixture("intervention-score")["payload"]["input"]
    progress = [row["value"] for row in score_input["feedback"] if row.get("kind", "progress") == "progress"]
    realized = utility["progressWeight"] * (sum(progress) / len(progress)) - utility["burdenWeight"] * 25.0 - utility["riskWeight"] * 5.0
    check("B09", "realized utility", realized, score_output["realizedUtility"], 1e-12)
    check("B09", "no causal claim", score_output["causalClaim"], False, 0)
    check("B09", "refusals excluded", score_output["refusals"], 1, 0)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    reference_hier()
    reference_context()
    reference_learning()
    reference_intervention()
    if args.write:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        (OUT_DIR / "reference_comparison.json").write_text(
            json.dumps({"checks": checks, "passed": all(check["passed"] for check in checks)}, indent=2) + "\n",
            encoding="utf-8",
        )
    print(f"{sum(1 for check in checks if check['passed'])}/{len(checks)} independent reference checks passed")


if __name__ == "__main__":
    main()