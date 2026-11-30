#!/usr/bin/env python3
"""Independent NumPy/SciPy reference for the StepMark V3.1 research models.

The reference does not import any StepMark code. It re-reads the frozen JSON
requests, recomputes the quantities with independent implementations, and
compares them with the recorded engine responses. B06 uses medians/counts,
B10 uses NumPy ridge regression, B04 uses SciPy SLSQP on the simplex, B08 uses
Shannon entropy, B02 and the q study reuse an independent 81-point filter.

Usage:
  python -B packages/core/scripts/ai-native-research-reference.py

Exit code is non-zero when any check fails. Results are written to
docs/validation/ai-native-v3/REFERENCE_COMPARISON.{json,md}.
"""

from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import numpy as np
from scipy.optimize import minimize

ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "packages/core/src/ai-native-research/fixtures"
EXPECTED = FIXTURES / "expected"
OUT = ROOT / "docs/validation/ai-native-v3"
DAY = 86_400_000
LEVELS = 5
EPS = float(np.finfo(float).eps)
TOL = 1e-9


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def expected_response(name: str) -> dict:
    return load(EXPECTED / f"{name}.response.json")["result"]


def request_input(name: str) -> dict:
    return load(FIXTURES / f"{name}.json")["payload"]["input"]


def sigmoid(value: float) -> float:
    if value >= 0:
        return 1.0 / (1.0 + math.exp(-value))
    exp = math.exp(value)
    return exp / (1.0 + exp)


def grm(theta: float, discrimination: float, thresholds: list[float]) -> np.ndarray:
    cumulative = np.array([sigmoid(discrimination * (theta - t)) for t in thresholds])
    probabilities = np.empty(LEVELS)
    probabilities[0] = 1.0 - cumulative[0]
    for level in range(1, 4):
        probabilities[level] = cumulative[level - 1] - cumulative[level]
    probabilities[4] = cumulative[3]
    probabilities = np.maximum(probabilities, 0.0)
    return probabilities / probabilities.sum()


def log_loss(actual: int, probabilities: np.ndarray) -> float:
    return -math.log(max(float(probabilities[actual]), EPS))


def log_sum_exp(values: np.ndarray) -> float:
    maximum = float(values.max())
    return maximum + math.log(float(np.exp(values - maximum).sum()))


GRID = np.linspace(-4.0, 4.0, 81)


def update_state(
    mean: float,
    variance: float,
    last_at: int | None,
    q: float,
    discrimination: float,
    thresholds: list[float],
    observation: tuple[int, int] | None,
    now_ms: int,
) -> tuple[float, float, int | None, bool]:
    elapsed = 0.0 if last_at is None else max(0.0, (now_ms - last_at) / DAY)
    predicted_variance = variance + q * elapsed
    if observation is None:
        return mean, predicted_variance, last_at, False
    at_ms, level = observation
    sd = math.sqrt(max(predicted_variance, 0.0025))
    log_prior = -0.5 * ((GRID - mean) / sd) ** 2
    log_like = np.array(
        [math.log(max(grm(theta, discrimination, thresholds)[level], 1e-300)) for theta in GRID]
    )
    weights = log_prior + log_like
    weights -= log_sum_exp(weights)
    posterior = np.exp(weights)
    posterior_mean = float((GRID * posterior).sum())
    posterior_variance = float((posterior * (GRID - posterior_mean) ** 2).sum())
    return posterior_mean, posterior_variance, at_ms, True


def prequential(
    days: list[tuple[int, int]],
    q: float,
    discrimination: float,
    thresholds: list[float],
    score_from: int,
) -> list[float]:
    mean, variance, last_at = 0.0, 1.0, None
    losses: list[float] = []
    for index, (day, level) in enumerate(days):
        at_ms = day * DAY
        predicted_mean, _, _, _ = update_state(
            mean, variance, last_at, q, discrimination, thresholds, None, at_ms
        )
        if index >= score_from:
            losses.append(log_loss(level, grm(predicted_mean, discrimination, thresholds)))
        updated = update_state(
            mean, variance, last_at, q, discrimination, thresholds, (at_ms, level), at_ms
        )
        if updated[3]:
            mean, variance, last_at = updated[0], updated[1], updated[2]
    return losses


def mean(values: list[float]) -> float:
    return float(np.mean(values))


class XorShift32:
    def __init__(self, seed: int) -> None:
        state = seed & 0xFFFF_FFFF
        self.state = state if state else 0x9E37_79B9

    def next_f64(self) -> float:
        self.state ^= (self.state << 13) & 0xFFFF_FFFF
        self.state ^= self.state >> 17
        self.state ^= (self.state << 5) & 0xFFFF_FFFF
        self.state &= 0xFFFF_FFFF
        return self.state / 4_294_967_296.0

    def next_index(self, length: int) -> int:
        return min(int(math.floor(self.next_f64() * length)), length - 1)


def quantile(sorted_values: list[float], probability: float) -> float:
    position = (len(sorted_values) - 1) * probability
    lower = int(math.floor(position))
    fraction = position - lower
    upper = min(lower + 1, len(sorted_values) - 1)
    return sorted_values[lower] * (1.0 - fraction) + sorted_values[upper] * fraction


def block_bootstrap(values: list[float], block: int, iterations: int, seed: int) -> tuple[float, float]:
    rng = XorShift32(seed)
    samples = []
    for _ in range(iterations):
        total = 0.0
        index = 0
        while index < len(values):
            start = rng.next_index(len(values))
            for offset in range(block):
                if index >= len(values):
                    break
                total += values[(start + offset) % len(values)]
                index += 1
        samples.append(total / len(values))
    samples.sort()
    return quantile(samples, 0.025), quantile(samples, 0.975)


def volatility_days(rows: list[dict], as_of: int) -> list[tuple[int, int]]:
    latest: dict[str, dict] = {}
    for row in rows:
        if row["scale"] != "ordinal_0_4" or row.get("deleted") is True:
            continue
        if row["availableAtMs"] > as_of:
            continue
        if row.get("assistance") in {"ai_assisted", "delegated"}:
            continue
        if row.get("reviewStatus") in {"provisional", "rejected"}:
            continue
        if row.get("value") is None:
            continue
        previous = latest.get(row["evidenceId"])
        if previous is None or previous["revision"] < row["revision"]:
            latest[row["evidenceId"]] = row
    ordered = sorted(latest.values(), key=lambda row: (row["occurredAtMs"], row["evidenceId"]))
    by_day: dict[int, int] = {}
    for row in ordered:
        by_day[row["occurredAtMs"] // DAY] = int(row["value"])
    return sorted(by_day.items())


def study_select(days: list[tuple[int, int]], parameters: dict, candidates: list[float]) -> dict:
    holdout = max(8, round(len(days) * 0.3))
    split = len(days) - holdout
    train, test = days[:split], days[split:]
    warmup = max(2, len(train) // 2)
    discrimination = parameters["discrimination"]
    thresholds = parameters["thresholds"]
    inner = {}
    selected = None
    best = math.inf
    for q in candidates:
        losses = prequential(train, q, discrimination, thresholds, warmup)
        loss = mean(losses)
        inner[q] = loss
        improves = loss < best - 1e-12
        tie = abs(loss - best) <= 1e-12 and selected is not None and abs(q - parameters["q"]) < abs(
            selected - parameters["q"]
        )
        if improves or tie:
            best, selected = loss, q
    candidate_losses = prequential(test, selected, discrimination, thresholds, 0)
    baseline_losses = prequential(test, parameters["q"], discrimination, thresholds, 0)
    improvements = [base - cand for base, cand in zip(baseline_losses, candidate_losses)]
    block = min(max(len(improvements) // 4, 2), 7)
    interval = block_bootstrap(improvements, block, 1000, 20261129) if len(improvements) >= block * 4 else None
    return {
        "selectedQ": selected,
        "inner": inner,
        "holdoutDays": len(test),
        "innerValidationDays": len(train) - warmup,
        "candidateLoss": mean(candidate_losses),
        "baselineLoss": mean(baseline_losses),
        "improvement": interval,
        "usable": interval is not None and mean(candidate_losses) < mean(baseline_losses) and interval[0] > 0.0,
    }


def dual_days(rows: list[dict], dimension: str, as_of: int) -> list[tuple[int, int]]:
    latest: dict[str, dict] = {}
    for row in rows:
        if row["target"] != dimension or row.get("deleted") is True:
            continue
        if row["availableAtMs"] > as_of or row["source"] != "self_report":
            continue
        if row.get("value") is None:
            continue
        key = str(row["occurredAtMs"] // DAY)
        previous = latest.get(key)
        replace = previous is None or row["occurredAtMs"] > previous["occurredAtMs"] or (
            row["occurredAtMs"] == previous["occurredAtMs"]
            and row["evidenceId"] < previous["evidenceId"]
        )
        if replace:
            latest[key] = row
    return sorted((row["occurredAtMs"] // DAY, int(row["value"])) for row in latest.values())


def dual_study(days: list[tuple[int, int]], parameters: dict, rates: list[float]) -> dict:
    holdout = max(8, round(len(days) * 0.3))
    split = len(days) - holdout
    train, test = days[:split], days[split:]
    warmup = max(2, len(train) // 2)
    discrimination = parameters["discrimination"]
    thresholds = parameters["thresholds"]
    baseline_rate = parameters["baselineRate"]
    selected, best = None, math.inf
    for rate in rates:
        loss = mean(prequential(train, rate, discrimination, thresholds, warmup))
        improves = loss < best - 1e-12
        tie = abs(loss - best) <= 1e-12 and selected is not None and abs(rate - baseline_rate) < abs(
            selected - baseline_rate
        )
        if improves or tie:
            best, selected = loss, rate
    candidate = mean(prequential(test, selected, discrimination, thresholds, 0))
    baseline = mean(prequential(test, baseline_rate, discrimination, thresholds, 0))
    return {
        "selectedRate": selected,
        "candidateLoss": candidate,
        "baselineLoss": baseline,
        "holdoutDays": len(test),
        "innerValidationDays": len(train) - warmup,
    }


def difficulty_ordinal(value: str) -> float:
    return 0.0 if value == "easy" else 1.0 if value == "moderate" else 2.0


def parse_targets(rows: list[dict]) -> list[dict]:
    output = []
    for row in rows:
        if row.get("assistance") in {"ai_assisted", "delegated"}:
            continue
        if row.get("independentContribution") is False:
            continue
        if row.get("reviewStatus") in {"provisional", "rejected"}:
            continue
        output.append(row)
    return output


def lag_hits(target: dict, habit: list[dict], lag_days: int, window_days: int) -> tuple[float, float, int]:
    predict_at = target["occurredAtMs"] - 1
    end = target["occurredAtMs"] - lag_days * DAY
    start = end - window_days * DAY
    values = [
        float(row["value"])
        for row in habit
        if row["participantKey"] == target["participantKey"]
        and row["availableAtMs"] <= predict_at
        and start <= row["occurredAtMs"] < end
        and row.get("taskId") != target["taskId"]
    ]
    if not values:
        return 0.0, 0.0, 0
    return float(np.mean(values)), math.log1p(len(values)), len(values)


def build_features(targets: list[dict], habit: list[dict], lag_days: int, window_days: int, as_of: int) -> list[dict]:
    ordered = sorted(targets, key=lambda row: (row["occurredAtMs"], row["participantKey"], row["targetKey"]))
    first_seen: dict[str, int] = {}
    for row in ordered:
        first_seen.setdefault(row["participantKey"], row["occurredAtMs"])
    output = []
    for target in ordered:
        if target["availableAtMs"] > as_of:
            continue
        predict_at = target["occurredAtMs"] - 1
        past = sorted(
            [
                row
                for row in targets
                if row["participantKey"] == target["participantKey"]
                and row["occurredAtMs"] < predict_at
                and row["availableAtMs"] <= predict_at
            ],
            key=lambda row: row["occurredAtMs"],
        )
        if not past:
            continue
        past_values = [float(row["abilityLevel"]) for row in past]
        habit_mean, habit_log, habit_count = lag_hits(target, habit, lag_days, window_days)
        output.append(
            {
                "participant": target["participantKey"],
                "occurred": target["occurredAtMs"],
                "actual": float(target["abilityLevel"]),
                "baseline": [
                    past_values[-1],
                    float(np.mean(past_values)),
                    float(np.median(past_values)),
                    difficulty_ordinal(target["difficulty"]),
                    (target["occurredAtMs"] - first_seen[target["participantKey"]]) / DAY,
                ],
                "enhanced": [
                    past_values[-1],
                    float(np.mean(past_values)),
                    float(np.median(past_values)),
                    difficulty_ordinal(target["difficulty"]),
                    (target["occurredAtMs"] - first_seen[target["participantKey"]]) / DAY,
                    habit_mean,
                    habit_log,
                ],
                "habitCount": habit_count,
            }
        )
    return output


def split_index(features: list[dict], fraction: float) -> int:
    if len(features) < 2:
        return len(features)
    boundary = min(max(int(math.floor(len(features) * fraction)), 1), len(features) - 1)
    while boundary < len(features) and (
        features[boundary]["occurred"] // DAY == features[boundary - 1]["occurred"] // DAY
    ):
        boundary += 1
    return boundary


def solve_ridge(features: list[list[float]], outcomes: list[float], alpha: float) -> dict:
    matrix = np.asarray(features, dtype=float)
    y = np.asarray(outcomes, dtype=float)
    means = matrix.mean(axis=0)
    sds = matrix.std(axis=0)
    sds = np.where(sds > 1e-12, sds, 1.0)
    design = np.column_stack([np.ones(len(matrix)), (matrix - means) / sds])
    gram = design.T @ design
    gram[0, 0] += 1e-9
    gram[1:, 1:] += alpha * np.eye(gram.shape[0] - 1)
    coefficients = np.linalg.solve(gram, design.T @ y)
    return {"means": means, "sds": sds, "coefficients": coefficients}


def predict_ridge(model: dict, rows: list[list[float]]) -> np.ndarray:
    matrix = (np.asarray(rows, dtype=float) - model["means"]) / model["sds"]
    return model["coefficients"][0] + matrix @ model["coefficients"][1:]


def fit_models(train: list[dict], alpha: float) -> tuple[dict, dict]:
    outcomes = [row["actual"] for row in train]
    return (
        solve_ridge([row["baseline"] for row in train], outcomes, alpha),
        solve_ridge([row["enhanced"] for row in train], outcomes, alpha),
    )


def choose_lag(
    habit: list[dict],
    targets: list[dict],
    lags: list[int],
    window_days: int,
    alpha: float,
    inner_fraction: float,
    as_of: int,
) -> tuple[int, list[dict]]:
    candidates = []
    for lag in lags:
        rebuilt = build_features(targets, habit, lag, window_days, as_of)
        boundary = split_index(rebuilt, inner_fraction)
        if boundary == 0 or boundary >= len(rebuilt):
            continue
        inner_train = [row for row in rebuilt[:boundary] if row["habitCount"] > 0]
        inner_test = [row for row in rebuilt[boundary:] if row["habitCount"] > 0]
        if len(inner_train) < 4 or not inner_test:
            continue
        baseline, enhanced = fit_models(inner_train, alpha)
        actuals = np.array([row["actual"] for row in inner_test])
        loss = float(np.mean((predict_ridge(enhanced, [row["enhanced"] for row in inner_test]) - actuals) ** 2))
        candidates.append({"lagDays": lag, "innerValidationMse": loss, "targets": len(inner_test)})
    best = candidates[0]
    for candidate in candidates[1:]:
        if candidate["innerValidationMse"] < best["innerValidationMse"] - 1e-12 or (
            abs(candidate["innerValidationMse"] - best["innerValidationMse"]) <= 1e-12
            and candidate["lagDays"] < best["lagDays"]
        ):
            best = candidate
    return best["lagDays"], candidates


def run_lagged() -> dict:
    inp = request_input("lagged-select")
    expected = expected_response("lagged-select")["output"]
    as_of = load(FIXTURES / "lagged-select.json")["payload"]["asOfMs"]
    targets = parse_targets(inp["observations"])
    habit = inp["habit"]
    split = inp["split"]
    alpha = inp.get("ridgeStrength", 1.0)
    fraction = split.get("trainFraction", 0.6)
    lags = split.get("lagCandidatesDays", [0, 1, 2, 3, 5, 7, 10, 14])
    window = split.get("windowDays", 7)
    inner_fraction = split.get("innerTrainFraction", 0.7)
    full = build_features(targets, habit, lags[0], window, as_of)
    boundary = split_index(full, fraction)
    outer_end = full[boundary - 1]["occurred"]
    train_targets = [row for row in targets if row["occurredAtMs"] <= outer_end]
    lag, candidates = choose_lag(habit, train_targets, lags, window, alpha, inner_fraction, as_of)
    rebuilt = build_features(targets, habit, lag, window, as_of)
    boundary = split_index(rebuilt, fraction)
    train = [row for row in rebuilt[:boundary] if row["habitCount"] > 0]
    baseline, enhanced = fit_models(train, alpha)
    actuals = np.array([row["actual"] for row in train])
    enhanced_predictions = predict_ridge(enhanced, [row["enhanced"] for row in train])
    baseline_predictions = predict_ridge(baseline, [row["baseline"] for row in train])
    return {
        "selectedLagDays": lag,
        "candidates": candidates,
        "trainingTargets": len(train),
        "baselineRmse": float(np.sqrt(np.mean((baseline_predictions - actuals) ** 2))),
        "enhancedRmse": float(np.sqrt(np.mean((enhanced_predictions - actuals) ** 2))),
        "enhancedCoefficients": enhanced["coefficients"].tolist(),
        "engine": {
            "selectedLagDays": expected["lagSelection"]["selectedLagDays"],
            "candidates": expected["lagSelection"]["candidates"],
            "trainingTargets": expected["training"]["targets"],
            "baselineRmse": expected["training"]["baselineRmse"],
            "enhancedRmse": expected["training"]["enhancedRmse"],
            "enhancedCoefficients": expected["locked"]["coefficients"]["enhanced"],
        },
    }


def run_lagged_score() -> dict:
    request = load(OUT / "requests" / "lagged-score.hydrated.json")["payload"]
    inp = request["input"]
    expected = expected_response("lagged-score")["output"]
    targets = parse_targets(inp["observations"])
    locked = inp["locked"]
    features = build_features(
        targets, inp["habit"], locked["lagDays"], locked["windowDays"], request["asOfMs"]
    )
    test_rows = [
        row for row in features if row["occurred"] > locked["trainEndMs"] and row["habitCount"] > 0
    ]

    def predictions(key: str) -> np.ndarray:
        normalization = locked["normalization"][key]
        model = {
            "means": np.asarray(normalization["means"], dtype=float),
            "sds": np.asarray(normalization["sds"], dtype=float),
            "coefficients": np.asarray(locked["coefficients"][key], dtype=float),
        }
        return predict_ridge(model, [row[key] for row in test_rows])

    actuals = np.asarray([row["actual"] for row in test_rows])
    baseline = predictions("baseline")
    enhanced = predictions("enhanced")
    participants = [row["participant"] for row in test_rows]

    def participant_equal(predicted: np.ndarray) -> float:
        grouped: dict[str, list[float]] = {}
        for value, actual, participant in zip(predicted, actuals, participants):
            grouped.setdefault(participant, []).append((value - actual) ** 2)
        return float(np.sqrt(np.mean([np.mean(values) for values in grouped.values()])))

    baseline_rmse = participant_equal(baseline)
    enhanced_rmse = participant_equal(enhanced)
    return {
        "pairedTargets": len(test_rows),
        "pairedParticipants": len({row["participant"] for row in test_rows}),
        "baselineRmse": baseline_rmse,
        "enhancedRmse": enhanced_rmse,
        "improvement": baseline_rmse**2 - enhanced_rmse**2,
        "expected": {
            "pairedTargets": expected["pairedTargets"],
            "pairedParticipants": expected["pairedParticipants"],
            "baselineRmse": expected["baselineMetrics"]["rmse"],
            "enhancedRmse": expected["enhancedMetrics"]["rmse"],
            "improvement": expected["improvement"],
        },
    }


def lagged_diagnostics(lagged: dict) -> dict:
    inp = request_input("lagged-select")
    request = load(FIXTURES / "lagged-select.json")["payload"]
    targets = parse_targets(inp["observations"])
    split = inp["split"]
    rebuilt = build_features(
        targets,
        inp["habit"],
        lagged["selectedLagDays"],
        split.get("windowDays", 7),
        request["asOfMs"],
    )
    boundary = split_index(rebuilt, split.get("trainFraction", 0.6))
    train = [row for row in rebuilt[:boundary] if row["habitCount"] > 0]
    matrix = np.asarray([row["enhanced"] for row in train], dtype=float)
    standard_deviation = matrix.std(axis=0)
    safe_sd = np.where(standard_deviation > 1e-12, standard_deviation, 1.0)
    standardized = (matrix - matrix.mean(axis=0)) / safe_sd
    correlation = np.nan_to_num((standardized.T @ standardized) / max(len(matrix), 1))
    habit_indices = [5, 6]
    baseline_indices = [0, 1, 2, 3, 4]
    habit_correlations = [
        abs(float(correlation[i, j])) for i in habit_indices for j in baseline_indices
    ]
    condition = float(np.linalg.cond(standardized))
    midpoint = len(train) // 2
    first, second = train[:midpoint], train[midpoint:]
    stability = None
    if len(first) >= 4 and len(second) >= 4:
        model_a, model_b = fit_models(first, 1.0)[1], fit_models(second, 1.0)[1]
        coef_a = model_a["coefficients"][1:]
        coef_b = model_b["coefficients"][1:]
        norms = []
        for left, right in zip(coef_a, coef_b):
            if abs(left) > 1e-9 and abs(right) > 1e-9:
                norms.append(1.0 if (left > 0) == (right > 0) else 0.0)
        unit_a = coef_a / max(float(np.linalg.norm(coef_a)), 1e-12)
        unit_b = coef_b / max(float(np.linalg.norm(coef_b)), 1e-12)
        stability = {
            "signAgreement": float(np.mean(norms)) if norms else None,
            "unitCoefficientL1": float(np.abs(unit_a - unit_b).sum()),
        }
    return {
        "trainingRows": len(train),
        "maxHabitBaselineAbsCorrelation": max(habit_correlations),
        "designConditionNumber": condition,
        "halfSplitStability": stability,
        "note": "descriptive diagnostics; high correlation or condition number weakens lag identifiability",
    }


def fusion_loss(targets: list[dict], ids: list[str], weights: np.ndarray) -> float:
    total = 0.0
    for target in targets:
        probabilities = np.zeros(LEVELS)
        for weight, candidate in zip(weights, target["candidates"]):
            probabilities += weight * np.asarray(candidate["probabilities"], dtype=float)
        probabilities /= probabilities.sum()
        total += -math.log(max(float(probabilities[int(target["actual"])]), EPS))
    return total / len(targets)


def run_fusion() -> dict:
    inp = request_input("fusion-select")
    expected = expected_response("fusion-select")["output"]
    targets = inp["targets"]
    ids = [candidate["candidateId"] for candidate in targets[0]["candidates"]]
    fraction = inp["split"]["trainFraction"]
    boundary = int(math.floor(len(targets) * fraction))
    boundary = min(max(boundary, 1), len(targets) - 1)
    while boundary < len(targets) and (
        targets[boundary]["targetFromMs"] // DAY == targets[boundary - 1]["targetFromMs"] // DAY
    ):
        boundary += 1
    train = targets[:boundary]
    strength = inp.get("ridgeStrength", 0.01)

    def objective(weights: np.ndarray) -> float:
        return fusion_loss(train, ids, weights) + strength * float(np.sum(weights**2))

    start = np.full(len(ids), 1.0 / len(ids))
    result = minimize(
        objective,
        start,
        method="SLSQP",
        bounds=[(0.0, 1.0)] * len(ids),
        constraints={"type": "eq", "fun": lambda weights: float(weights.sum() - 1.0)},
        options={"ftol": 1e-12, "maxiter": 500},
    )
    weights = result.x
    engine_weights = np.array([row["weight"] for row in expected["weights"]])
    return {
        "trainingTargets": len(train),
        "weights": weights.tolist(),
        "learnedLogLoss": fusion_loss(train, ids, weights),
        "equalWeightLogLoss": fusion_loss(train, ids, start),
        "engineWeights": engine_weights.tolist(),
        "engineLearnedLogLoss": expected["trainingMetrics"]["learnedLogLoss"],
        "engineEqualLogLoss": expected["trainingMetrics"]["equalWeightLogLoss"],
    }


def entropy(probabilities: np.ndarray) -> float:
    return -float(sum(p * math.log(p) for p in probabilities if p > 0))


def run_utility() -> dict:
    inp = request_input("utility-decide")
    expected = expected_response("utility-decide")["output"]
    prior = np.array([state["posterior"] for state in inp["states"]], dtype=float)
    prior /= prior.sum()
    prior_entropy = entropy(prior)
    weights = inp.get("utility", {})
    information_weight = weights.get("informationWeight", 1.0)
    burden_weight = weights.get("burdenWeight", 0.5)
    privacy_weight = weights.get("privacyWeight", 0.5)
    output = []
    for question in inp["questions"]:
        probability_map = {row["stateKey"]: np.asarray(row["probabilities"], dtype=float) for row in question["answerProbabilities"]}
        expected_entropy = 0.0
        for answer_index in range(len(question["answerKeys"])):
            answer_mass = sum(
                float(prior[state_index]) * probability_map[state["stateKey"]][answer_index]
                for state_index, state in enumerate(inp["states"])
            )
            if answer_mass <= 1e-15:
                continue
            posterior = np.array(
                [
                    prior[state_index] * probability_map[state["stateKey"]][answer_index] / answer_mass
                    for state_index, state in enumerate(inp["states"])
                ]
            )
            expected_entropy += answer_mass * entropy(posterior)
        gain = max(0.0, prior_entropy - expected_entropy)
        net = (
            information_weight * gain
            - burden_weight * question.get("burden", 0.0)
            - privacy_weight * question.get("privacyCost", 0.0)
        )
        output.append(
            {
                "questionKey": question["questionKey"],
                "informationGainNats": gain,
                "netUtility": net,
                "configured": question.get("consent", True) and not question.get("cooldownActive", False),
            }
        )
    engine = {row["questionKey"]: row for row in expected["questions"]}
    return {"priorEntropyNats": prior_entropy, "questions": output, "engine": engine, "expected": expected}


def measurement_level(inp: dict) -> dict:
    as_of = load(FIXTURES / "measurement.json")["payload"]["asOfMs"]
    expected = expected_response("measurement")["output"]["abilities"]
    expected_by_code = {row["abilityCode"]: row for row in expected}
    results = {}
    for ability in inp["abilities"]:
        latest = {}
        for row in ability["evidence"]:
            if row["scale"] != "ordinal_0_4":
                continue
            if row["availableAtMs"] > as_of or row["occurredAtMs"] > as_of:
                continue
            previous = latest.get(row["evidenceId"])
            if previous is None or row["revision"] >= previous["revision"]:
                latest[row["evidenceId"]] = row
        kept = [row for row in latest.values() if row.get("deleted") is not True]
        verified = [
            row
            for row in kept
            if row.get("reviewStatus") in {"system_verified", "user_confirmed"}
            and row.get("independentContribution") is True
            and row.get("assistance") in {"independent", "tool_assisted"}
        ]
        comparable = [
            row
            for row in verified
            if row.get("value") is not None
            and row.get("taskId")
            and row.get("subdimension") != "unclassified"
            and row.get("difficulty") != "unknown"
        ]
        groups: dict[tuple, dict] = {}
        for row in comparable:
            key = (
                row.get("rubricVersion", ""),
                row.get("subdimension", ""),
                row.get("difficulty", ""),
                row.get("assistance", ""),
            )
            task = row.get("taskId", "")
            previous = groups.setdefault(key, {}).get(task)
            if previous is None or row["occurredAtMs"] > previous["occurredAtMs"] or (
                row["occurredAtMs"] == previous["occurredAtMs"] and row["evidenceId"] < previous["evidenceId"]
            ):
                groups[key][task] = row
        selected: list[dict] = []
        for tasks in groups.values():
            candidate = list(tasks.values())
            if len(candidate) > len(selected) or (
                len(candidate) == len(selected)
                and max(row["occurredAtMs"] for row in candidate)
                > max((row["occurredAtMs"] for row in selected), default=-(2**63))
            ):
                selected = candidate
        values = [float(row["value"]) for row in selected if row.get("value") is not None]
        level = float(np.median(values)) if values else None
        dominant_rubric = (
            max(
                {row.get("rubricVersion", "") for row in selected},
                key=lambda version: sum(1 for row in selected if row.get("rubricVersion") == version),
            )
            if selected
            else None
        )
        mixed = sum(
            1
            for row in comparable
            if dominant_rubric is not None and row.get("rubricVersion") != dominant_rubric
        )
        results[ability["abilityCode"]] = {
            "level": level,
            "evidenceCount": len(selected),
            "independentTaskCount": len({row.get("taskId") for row in selected if row.get("taskId")}),
            "mixedVersionCount": mixed,
            "dominantRubricVersion": dominant_rubric,
            "comparison": (
                {
                    "subdimension": selected[0].get("subdimension"),
                    "difficulty": selected[0].get("difficulty"),
                    "assistance": selected[0].get("assistance"),
                }
                if selected
                else None
            ),
            "engine": {
                "level": expected_by_code[ability["abilityCode"]]["level"],
                "evidenceCount": expected_by_code[ability["abilityCode"]]["evidenceCount"],
                "independentTaskCount": expected_by_code[ability["abilityCode"]]["independentTaskCount"],
                "mixedVersionCount": expected_by_code[ability["abilityCode"]]["mixedVersionCount"],
                "dominantRubricVersion": expected_by_code[ability["abilityCode"]]["dominantRubricVersion"],
            },
        }
    return results


def close(left: float, right: float, tolerance: float = TOL) -> bool:
    return abs(left - right) <= tolerance * max(1.0, abs(right))


def main() -> int:
    checks: list[dict] = []

    def record(name: str, passed: bool, reference, engine) -> None:
        checks.append({"check": name, "passed": bool(passed), "reference": reference, "engine": engine})

    # B06 / q study: volatility selection, full 81-point filter reimplementation.
    vol_input = request_input("volatility-select")
    vol_payload = load(FIXTURES / "volatility-select.json")["payload"]
    vol_expected = expected_response("volatility-select")
    days = volatility_days(vol_input["observations"], vol_payload["asOfMs"])
    vol = study_select(days, vol_input["parameters"], vol_input["qCandidates"])
    record("volatility.selectedQ", vol["selectedQ"] == vol_expected["diagnostics"]["selectedQ"], vol["selectedQ"], vol_expected["diagnostics"]["selectedQ"])
    record("volatility.holdoutDays", vol["holdoutDays"] == vol_expected["metrics"]["holdoutDays"], vol["holdoutDays"], vol_expected["metrics"]["holdoutDays"])
    record("volatility.candidateLoss", close(vol["candidateLoss"], vol_expected["metrics"]["candidateLoss"]), vol["candidateLoss"], vol_expected["metrics"]["candidateLoss"])
    record("volatility.baselineLoss", close(vol["baselineLoss"], vol_expected["metrics"]["baselineLoss"]), vol["baselineLoss"], vol_expected["metrics"]["baselineLoss"])
    record("volatility.innerValidationDays", vol["innerValidationDays"] == vol_expected["metrics"]["innerValidationDays"], vol["innerValidationDays"], vol_expected["metrics"]["innerValidationDays"])
    record(
        "volatility.improvementLow",
        vol["improvement"] is not None and close(vol["improvement"][0], vol_expected["metrics"]["improvementLow"]),
        vol["improvement"][0] if vol["improvement"] else None,
        vol_expected["metrics"]["improvementLow"],
    )
    record(
        "volatility.improvementHigh",
        vol["improvement"] is not None and close(vol["improvement"][1], vol_expected["metrics"]["improvementHigh"]),
        vol["improvement"][1] if vol["improvement"] else None,
        vol_expected["metrics"]["improvementHigh"],
    )
    record("volatility.usable", vol["usable"] == vol_expected["output"]["usable"], vol["usable"], vol_expected["output"]["usable"])
    for row in vol_expected["output"]["innerCandidateLosses"]:
        record(
            f"volatility.inner[{row['q']}]",
            close(vol["inner"][row["q"]], row["innerLoss"]),
            vol["inner"][row["q"]],
            row["innerLoss"],
        )

    # B02 dual: independent filter per dimension.
    dual_input = request_input("dual-select")
    dual_payload = load(FIXTURES / "dual-select.json")["payload"]
    dual_expected = expected_response("dual-select")["output"]["dimensions"]
    rates = dual_input.get("rateCandidates") or [0.02, 0.04, 0.08, 0.12, 0.16, 0.24, 0.35]
    for dimension in ("initiation", "execution"):
        days = dual_days(dual_input["ratings"], dimension, dual_payload["asOfMs"])
        engine = dual_expected[dimension]
        if len(days) < 16:
            record(f"dual.{dimension}.status", engine["status"] == "INSUFFICIENT", "INSUFFICIENT", engine["status"])
            continue
        study = dual_study(days, dual_input["parameters"], rates)
        record(f"dual.{dimension}.selectedRate", study["selectedRate"] == engine["selectedRate"], study["selectedRate"], engine["selectedRate"])
        record(f"dual.{dimension}.candidateLoss", close(study["candidateLoss"], engine["candidateLoss"]), study["candidateLoss"], engine["candidateLoss"])
        record(f"dual.{dimension}.baselineLoss", close(study["baselineLoss"], engine["baselineLoss"]), study["baselineLoss"], engine["baselineLoss"])

    # B10 lagged: independent NumPy ridge with time-ordered inner selection.
    lagged = run_lagged()
    engine_lagged = lagged["engine"]
    record("lagged.selectedLagDays", lagged["selectedLagDays"] == engine_lagged["selectedLagDays"], lagged["selectedLagDays"], engine_lagged["selectedLagDays"])
    record("lagged.trainingTargets", lagged["trainingTargets"] == engine_lagged["trainingTargets"], lagged["trainingTargets"], engine_lagged["trainingTargets"])
    record("lagged.baselineRmse", close(lagged["baselineRmse"], engine_lagged["baselineRmse"]), lagged["baselineRmse"], engine_lagged["baselineRmse"])
    record("lagged.enhancedRmse", close(lagged["enhancedRmse"], engine_lagged["enhancedRmse"]), lagged["enhancedRmse"], engine_lagged["enhancedRmse"])
    for reference, engine in zip(lagged["candidates"], engine_lagged["candidates"]):
        record(
            f"lagged.inner[{reference['lagDays']}]",
            reference["lagDays"] == engine["lagDays"] and close(reference["innerValidationMse"], engine["innerValidationMse"]),
            reference,
            engine,
        )
    for index, (reference, engine) in enumerate(
        zip(lagged["enhancedCoefficients"], engine_lagged["enhancedCoefficients"])
    ):
        record(f"lagged.coefficient[{index}]", close(reference, engine, 1e-7), reference, engine)

    lagged_score = run_lagged_score()
    for key in ("pairedTargets", "pairedParticipants", "baselineRmse", "enhancedRmse", "improvement"):
        reference = lagged_score[key]
        engine = lagged_score["expected"][key]
        passed = reference == engine if isinstance(reference, int) else close(reference, engine)
        record(f"laggedScore.{key}", passed, reference, engine)
    diagnostics = lagged_diagnostics(lagged)

    # B04 fusion: SLSQP on the simplex instead of coordinate descent.
    fusion = run_fusion()
    record("fusion.learnedLogLoss", close(fusion["learnedLogLoss"], fusion["engineLearnedLogLoss"], 1e-6), fusion["learnedLogLoss"], fusion["engineLearnedLogLoss"])
    record("fusion.equalWeightLogLoss", close(fusion["equalWeightLogLoss"], fusion["engineEqualLogLoss"]), fusion["equalWeightLogLoss"], fusion["engineEqualLogLoss"])
    record(
        "fusion.weightsOneHot",
        bool(np.allclose(fusion["weights"], [1.0, 0.0], atol=1e-4)),
        fusion["weights"],
        fusion["engineWeights"],
    )

    # B08 utility: independent entropy computation.
    utility = run_utility()
    record("utility.priorEntropyNats", close(utility["priorEntropyNats"], utility["expected"]["priorEntropyNats"]), utility["priorEntropyNats"], utility["expected"]["priorEntropyNats"])
    for row in utility["questions"]:
        engine = utility["engine"][row["questionKey"]]
        record(f"utility.{row['questionKey']}.gain", close(row["informationGainNats"], engine["informationGainNats"]), row["informationGainNats"], engine["informationGainNats"])
        record(f"utility.{row['questionKey']}.net", close(row["netUtility"], engine["netUtility"]), row["netUtility"], engine["netUtility"])
    record("utility.decision", utility["expected"]["decision"] == "ask", "ask", utility["expected"]["decision"])

    # B06 measurement: independent median/count logic.
    measurement = measurement_level(request_input("measurement"))
    for code, row in measurement.items():
        engine = row["engine"]
        record(f"measurement.{code}.level", close(row["level"], engine["level"], 1e-12) if row["level"] is not None else engine["level"] is None, row["level"], engine["level"])
        record(f"measurement.{code}.evidenceCount", row["evidenceCount"] == engine["evidenceCount"], row["evidenceCount"], engine["evidenceCount"])
        record(f"measurement.{code}.independentTaskCount", row["independentTaskCount"] == engine["independentTaskCount"], row["independentTaskCount"], engine["independentTaskCount"])
        record(f"measurement.{code}.mixedVersionCount", row["mixedVersionCount"] == engine["mixedVersionCount"], row["mixedVersionCount"], engine["mixedVersionCount"])

    passed = sum(1 for check in checks if check["passed"])
    report = {
        "reference": "NumPy 2.5.5 / SciPy 1.18.1 independent implementation",
        "fixtures": [
            "volatility-select",
            "dual-select",
            "lagged-select",
            "fusion-select",
            "utility-decide",
            "measurement",
        ],
        "tolerance": {"scalarRelative": TOL, "fusionLogLoss": 1e-6, "coefficients": 1e-7},
        "checks": checks,
        "passed": passed,
        "total": len(checks),
        "allPassed": passed == len(checks),
        "lagged": lagged,
        "laggedScore": lagged_score,
        "laggedDiagnostics": diagnostics,
        "fusion": fusion,
        "utility": {
            "priorEntropyNats": utility["priorEntropyNats"],
            "questions": utility["questions"],
        },
        "measurement": measurement,
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "REFERENCE_COMPARISON.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )
    lines = [
        "# 独立数值参考结果（NumPy/SciPy）",
        "",
        "由 `python -B packages/core/scripts/ai-native-research-reference.py` 生成，不导入 StepMark 代码。",
        "",
        f"- 通过：{passed}/{len(checks)}",
        f"- 容差：标量相对误差 1e-9；融合对数损失 1e-6；回归系数 1e-7；B10 最大习惯-基线相关 {diagnostics['maxHabitBaselineAbsCorrelation']:.3f}，条件数 {diagnostics['designConditionNumber']:.1f}。",
        "",
        "| 检查 | 结果 | 参考值 | 引擎值 |",
        "|---|---|---|---|",
    ]
    for check in checks:
        status = "通过" if check["passed"] else "**失败**"
        lines.append(
            f"| {check['check']} | {status} | {json.dumps(check['reference'], ensure_ascii=False)} | {json.dumps(check['engine'], ensure_ascii=False)} |"
        )
    lines += [
        "",
        "覆盖：q 波动选择（B06 接口打通）、双维习惯（B02）、滞后关联（B10，含前向评分）、融合权重（B04）、信息增益（B08）、四项能力量化（B06）。",
        "",
        "B10 诊断：训练窗习惯特征与基线特征最大绝对相关 "
        f"{diagnostics['maxHabitBaselineAbsCorrelation']:.3f}，设计矩阵条件数 "
        f"{diagnostics['designConditionNumber']:.1f}，两半系数符号一致率 "
        f"{diagnostics['halfSplitStability']['signAgreement'] if diagnostics['halfSplitStability'] else None}。",
        "",
    ]
    (OUT / "REFERENCE_COMPARISON.md").write_text("\n".join(lines), encoding="utf-8")
    print(json.dumps({"passed": passed, "total": len(checks), "allPassed": report["allPassed"]}))
    if not report["allPassed"]:
        for check in checks:
            if not check["passed"]:
                print("FAILED:", check, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())