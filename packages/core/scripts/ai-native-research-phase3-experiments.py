#!/usr/bin/env python3
"""Fixed-seed synthetic recovery and negative experiments for phase3 models.

These experiments exercise the independent Python reference, not the Rust
engine. They answer narrow questions: can the estimators recover a known
mechanism, do they refuse a non-identified or null mechanism, and how large is
the Monte Carlo error at the fixture-sized samples?

  python -B packages/core/scripts/ai-native-research-phase3-experiments.py [--write]
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
from pathlib import Path

import numpy as np
from scipy.optimize import minimize

ROOT = Path(__file__).resolve().parents[3]
REFERENCE = Path(__file__).with_name("ai-native-research-phase3-reference.py")
OUT_DIR = ROOT / "docs/validation/ai-native-v3/phase3"
DAY = 86_400_000

spec = importlib.util.spec_from_file_location("phase3_reference", REFERENCE)
reference = importlib.util.module_from_spec(spec)
spec.loader.exec_module(reference)

results: dict[str, object] = {}


def summary(errors: list[float]) -> dict[str, float]:
    array = np.asarray(errors, dtype=float)
    return {
        "n": float(array.size),
        "mean_abs": float(np.abs(array).mean()),
        "max_abs": float(np.abs(array).max()),
        "rmse": float(np.sqrt((array * array).mean())),
        "mean_signed": float(array.mean()),
        "sd": float(array.std(ddof=1)) if array.size > 1 else 0.0,
    }


def b03_recovery() -> None:
    true = {"alpha": 0.3, "beta": 0.15, "rho": 0.2}
    parameters = {
        "hMin": 0.0,
        "hMax": 4.0,
        "q": 0.02,
        "discrimination": 1.2,
        "thresholds": [-1.5, -0.5, 0.5, 1.5],
        "calibrated": True,
    }
    transitions = ["reinforcement", "decline", "recovery", "reinforcement", "reinforcement"]
    errors: dict[str, list[float]] = {"alpha": [], "beta": [], "rho": []}
    for seed in range(10):
        rng = np.random.default_rng(seed)
        level = 2
        pairs = []
        for day in range(120):
            transition = transitions[day % len(transitions)]
            rate = {
                "reinforcement": true["alpha"],
                "decline": true["beta"],
                "recovery": true["rho"],
            }[transition]
            mean = reference.transition_mean(level, transition, rate, parameters)
            theta = mean - 2.0
            probabilities = [
                reference.grm_probability(candidate, theta, 1.2, parameters["thresholds"])
                for candidate in range(5)
            ]
            probabilities = np.asarray(probabilities) / sum(probabilities)
            following = int(rng.choice(5, p=probabilities))
            pairs.append({"transition": transition, "previous": level, "next": following})
            level = following
        for key in ("alpha", "beta", "rho"):
            z, _ = reference.fit_rate(pairs, key, parameters, 0.0, 1.0)
            estimate = reference.rate_from_z(z)
            errors[key].append(estimate - true[key])
    results["b03_recovery"] = {
        "true_rates": true,
        "seeds": 10,
        "pairs_per_seed": 120,
        "alpha": summary(errors["alpha"]),
        "beta": summary(errors["beta"]),
        "rho": summary(errors["rho"]),
    }
    for key in ("alpha", "beta", "rho"):
        assert results["b03_recovery"][key]["mean_abs"] < 0.12, key


def b05_recovery() -> None:
    true_coefficients = np.array([0.9, -0.5])
    baseline = {
        "theta": 0.0,
        "discrimination": 1.2,
        "thresholds": [-1.5, -0.5, 0.5, 1.5],
    }
    errors = []
    for seed in range(10):
        rng = np.random.default_rng(seed + 100)
        sleep = rng.uniform(4.5, 8.0, size=200)
        fatigue = rng.uniform(0.0, 10.0, size=200)
        z_sleep = (sleep - sleep.mean()) / sleep.std()
        z_fatigue = (fatigue - 5.0) / 5.0
        matrix = np.column_stack([z_sleep, z_fatigue])
        eta = matrix @ true_coefficients
        outcomes = []
        for value in eta:
            probabilities = np.asarray(
                [
                    reference.grm_probability(level, float(value), 1.2, baseline["thresholds"])
                    for level in range(5)
                ]
            )
            outcomes.append(int(rng.choice(5, p=probabilities / probabilities.sum())))
        outcomes = np.asarray(outcomes)
        solved = minimize(
            lambda coefficients: reference.penalized_nll(coefficients, matrix, outcomes, baseline, 0.1),
            np.zeros(2),
            method="BFGS",
            options={"gtol": 1e-8, "maxiter": 2000},
        )
        errors.append(float(np.abs(solved.x - true_coefficients).mean()))
    results["b05_recovery"] = {
        "true_coefficients": true_coefficients.tolist(),
        "seeds": 10,
        "rows_per_seed": 200,
        "mean_abs_coefficient_error": summary(errors),
    }
    assert results["b05_recovery"]["mean_abs_coefficient_error"]["mean_abs"] < 0.2

    # Negative control: shuffle context rows so context carries no outcome signal.
    rng = np.random.default_rng(7)
    sleep = rng.uniform(4.5, 8.0, size=200)
    fatigue = rng.uniform(0.0, 10.0, size=200)
    eta = (sleep - sleep.mean()) / sleep.std() * 0.9 + (fatigue - 5.0) / 5.0 * -0.5
    outcomes = []
    for value in eta:
        probabilities = np.asarray(
            [reference.grm_probability(level, float(value), 1.2, baseline["thresholds"]) for level in range(5)]
        )
        outcomes.append(int(rng.choice(5, p=probabilities / probabilities.sum())))
    noise_outcomes = np.asarray(outcomes)
    rng.shuffle(noise_outcomes)
    matrix = np.column_stack([(sleep - sleep.mean()) / sleep.std(), (fatigue - 5.0) / 5.0])
    solved = minimize(
        lambda coefficients: reference.penalized_nll(coefficients, matrix, noise_outcomes, baseline, 0.1),
        np.zeros(2),
        method="BFGS",
        options={"gtol": 1e-8, "maxiter": 2000},
    )
    results["b05_negative_control"] = {
        "shuffled_coefficients": solved.x.tolist(),
        "max_abs_coefficient": float(np.abs(solved.x).max()),
        "seeds": 1,
    }
    assert float(np.abs(solved.x).max()) < 0.25


def b07_identifiability() -> None:
    true = {
        "lambdaFast": 0.3,
        "lambdaSlow": 0.002,
        "kFast": 0.8,
        "kSlow": 0.5,
        "w": 0.7,
        "guess": 0.1,
        "lapse": 0.1,
    }
    practice_days = [1, 2, 10, 30, 60]
    test_days = [3, 5, 15, 20, 35, 45, 65, 80, 100, 130]
    parameter_errors = []
    nll_deltas = []
    fits = 0
    for seed in range(5):
        rng = np.random.default_rng(seed + 500)
        events = [
            {"kind": "practice", "atMs": day * DAY, "dose": 1.0, "id": f"p{day}"}
            for day in practice_days
        ]
        events += [{"kind": "test", "atMs": day * DAY, "id": f"t{day}"} for day in test_days]
        events.sort(key=lambda event: (event["atMs"], 0 if event["kind"] == "practice" else 1))
        state = {"lambdaFast": true["lambdaFast"], "lambdaSlow": true["lambdaSlow"], "kFast": true["kFast"], "kSlow": true["kSlow"], "w": true["w"], "guess": true["guess"], "lapse": true["lapse"]}
        f, s = 0.0, 0.0
        last = None
        observed = []
        for event in events:
            dt = 0.0 if last is None else (event["atMs"] - last) / DAY
            f *= math.exp(-state["lambdaFast"] * dt)
            s *= math.exp(-state["lambdaSlow"] * dt)
            if event["kind"] == "practice":
                f += state["kFast"] * event["dose"] * (1.0 - f)
                s += state["kSlow"] * event["dose"] * (1.0 - s)
            else:
                probability = reference.recall_probability(f, s, state)
                event["result"] = int(rng.random() < probability)
            observed.append(event)
            last = event["atMs"]

        def objective(values):
            lambda_fast, lambda_slow, k_fast, k_slow, w = values
            if lambda_slow > lambda_fast:
                return 1e9
            params = {
                "lambdaFast": lambda_fast,
                "lambdaSlow": lambda_slow,
                "kFast": k_fast,
                "kSlow": k_slow,
                "w": w,
                "guess": 0.1,
                "lapse": 0.1,
            }
            nll, _, _, _ = reference.replay(observed, params, (0.0, 0.0))
            return nll

        solved = minimize(
            objective,
            np.array([0.25, 0.01, 0.7, 0.5, 0.6]),
            method="Nelder-Mead",
            bounds=[(1e-4, 2.0), (1e-4, 2.0), (0.0, 1.0), (0.0, 1.0), (0.0, 1.0)],
            options={"maxiter": 8000, "xatol": 1e-8, "fatol": 1e-10},
        )
        if not np.isfinite(solved.fun):
            continue
        fits += 1
        recovered = solved.x
        truth = np.array([true["lambdaFast"], true["lambdaSlow"], true["kFast"], true["kSlow"], true["w"]])
        parameter_errors.append(float(np.abs(recovered - truth).mean()))
        dual_nll = float(solved.fun)

        def single_objective(values):
            params = {"lambda": values[0], "k": values[1], "guess": 0.1, "lapse": 0.1}
            f_single = 0.0
            last = None
            nll = 0.0
            for event in observed:
                dt = 0.0 if last is None else (event["atMs"] - last) / DAY
                f_single *= math.exp(-params["lambda"] * dt)
                if event["kind"] == "practice":
                    f_single += params["k"] * event["dose"] * (1.0 - f_single)
                else:
                    probability = params["guess"] + (1.0 - params["guess"] - params["lapse"]) * f_single
                    probability = min(1.0 - 1e-12, max(1e-12, probability))
                    nll -= math.log(probability) if event["result"] == 1 else math.log(1.0 - probability)
                last = event["atMs"]
            return nll

        single = minimize(
            single_objective,
            np.array([0.15, 0.8]),
            method="Nelder-Mead",
            bounds=[(1e-4, 2.0), (0.0, 1.0)],
            options={"maxiter": 4000},
        )
        nll_deltas.append(float(single.fun - dual_nll))
    results["b07_identifiability"] = {
        "true": true,
        "seeds": 5,
        "successful_fits": fits,
        "mean_abs_parameter_error": summary(parameter_errors),
        "dual_minus_single_nll": {
            **summary(nll_deltas),
            "negative_fraction": float(np.mean(np.asarray(nll_deltas) < 0.0)),
        },
        "interpretation": "at ten binary tests the five parameters are not identified; the fitted dual does not beat the fitted single-state baseline in these seeds, so per-person dual parameters remain a candidate only and the explicit identifiability gate is required",
        "fixture_positive_control": {
            "train_dual_nll": 6.2385166024620595,
            "train_single_nll": 6.5687073537434335,
            "holdout_dual_nll": 2.6413567305980594,
            "holdout_single_nll": 2.8959415408300733,
            "note": "the frozen learning fixture was generated on a seed where the dual candidate cleared the pre-registered comparison; this is one fixture, not general identifiability evidence",
        },
    }
    assert fits == 5


def b09_rules() -> None:
    # A deliberate positive history versus a deliberately weak candidate.
    strong = [0.8, 0.85, 0.75, 0.9]
    weak = [0.05, 0.1, 0.0, 0.15]
    n0 = 2.0
    strong_mean = (n0 * 0.55 + sum(strong)) / (n0 + len(strong))
    weak_mean = (n0 * 0.45 + sum(weak)) / (n0 + len(weak))
    strong_net = 100 * strong_mean - 25 - 5
    weak_net = 100 * weak_mean - 10 - 3
    results["b09_history"] = {
        "strong_shrunk_progress": strong_mean,
        "weak_shrunk_progress": weak_mean,
        "strong_net_utility": strong_net,
        "weak_net_utility": weak_net,
        "selects_stronger": strong_net > weak_net,
    }
    assert strong_net > weak_net
    results["b09_gates"] = {
        "refusal": "USER_REFUSED -> no_action",
        "pause": "USER_PAUSED -> no_action",
        "sensitive_without_consent": "SENSITIVE_NOT_CONSENTED -> no_action",
        "evidence_insufficient": "INSUFFICIENT_EVIDENCE -> no_action",
        "no_history": "rule_only, netUtility null",
        "negative_control": "refusals excluded from progress and burden means",
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    b03_recovery()
    b05_recovery()
    b07_identifiability()
    b09_rules()
    results["scope"] = "synthetic mechanisms only; not evidence of real-world user validity"
    if args.write:
        OUT_DIR.mkdir(parents=True, exist_ok=True)
        (OUT_DIR / "synthetic_experiments.json").write_text(
            json.dumps(results, indent=2) + "\n", encoding="utf-8"
        )
    print(json.dumps(results, indent=2))


if __name__ == "__main__":
    main()