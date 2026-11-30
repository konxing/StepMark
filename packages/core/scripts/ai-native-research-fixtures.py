#!/usr/bin/env python3
"""Write deterministic research-engine request fixtures (no product data).

Usage:
  python packages/core/scripts/ai-native-research-fixtures.py --write

Requests are UTF-8 JSON Lines: one JSON object per file, directly feedable to
`stepmark-research-engine` on stdin. Expected results are written separately by
`ai-native-research-reference.py` after independent numerical verification.
"""

import argparse
import json
from pathlib import Path

DAY = 86_400_000
ROOT = Path(__file__).resolve().parents[3]
FIXTURES = ROOT / "packages" / "core" / "src" / "ai-native-research" / "fixtures"


def envelope(request_id, payload):
    return {"protocolVersion": 1, "requestId": request_id, "op": "run", "payload": payload}


def payload(job_key, model, mode, stage, input_value, *, as_of=60 * DAY, seed=20261130,
            budget=None, data_origin="synthetic"):
    return {
        "schemaVersion": 2,
        "jobKey": job_key,
        "modelCode": model,
        "mode": mode,
        "stage": stage,
        "inputRevision": "rev-1",
        "asOfMs": as_of,
        "seed": seed,
        "budget": budget or {"maxObservations": 1000, "maxCandidates": 16,
                             "maxIterations": 1000, "maxThreads": 1},
        "dataOrigin": data_origin,
        "input": input_value,
    }


def ability_observation(index, level=None):
    day = index + 1
    return {
        "participantKey": "p1",
        "seriesKey": "ability.thinking",
        "evidenceId": f"o{index:03d}",
        "revision": 1,
        "occurredAtMs": day * DAY,
        "availableAtMs": day * DAY,
        "source": "task_verified",
        "target": "thinking",
        "scale": "ordinal_0_4",
        "value": (index % 5) if level is None else level,
        "taskId": f"task-{index:03d}",
        "rubricVersion": "reasoning-rubric-v2",
        "subdimension": "logic",
        "difficulty": "moderate",
        "assistance": "independent",
        "independentContribution": True,
        "reviewStatus": "system_verified",
        "confidence": 1.0,
    }


VOL_PARAMETERS = {"q": 0.02, "discrimination": 1.2, "thresholds": [-1.5, -0.5, 0.5, 1.5],
                  "calibrated": True}


def volatility_select():
    return envelope("run-volatility-select", payload(
        "job-ability-volatility-select",
        "ability-irt-research-v1", "volatility", "select",
        {
            "participantKey": "p1",
            "seriesKey": "ability.thinking",
            "observations": [ability_observation(i) for i in range(30)],
            "parameters": VOL_PARAMETERS,
            "calibration": {
                "scaleVersion": "reasoning-0-4",
                "calibrationVersion": "cal-2026-11",
                "effectiveFromMs": 0,
                "status": "active",
            },
            "qCandidates": [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16],
        },
        as_of=40 * DAY,
    ))


def volatility_predict():
    locked = {"q": 0.02, "discrimination": 1.2,
              "thresholds": [-1.5, -0.5, 0.5, 1.5], "calibrated": True}
    return envelope("run-volatility-predict", payload(
        "job-ability-volatility-predict",
        "ability-irt-research-v1", "volatility", "predict",
        {
            "participantKey": "p1",
            "seriesKey": "ability.thinking",
            "history": [ability_observation(i) for i in range(24)],
            "target": {
                "targetKey": "thinking-day-25",
                "participantKey": "p1",
                "seriesKey": "ability.thinking",
                "predictAtMs": 25 * DAY - 1,
                "targetFromMs": 25 * DAY,
                "targetThroughMs": 25 * DAY,
                "scale": "ordinal_0_4",
            },
            "locked": locked,
        },
        as_of=40 * DAY,
    ))


def volatility_score():
    return envelope("run-volatility-score", payload(
        "job-ability-volatility-score",
        "ability-irt-research-v1", "volatility", "score",
        {
            "predictions": [
                {
                    "targetKey": "t1", "predictAtMs": 9 * DAY - 1, "targetFromMs": 9 * DAY,
                    "targetThroughMs": 9 * DAY, "scale": "ordinal_0_4",
                    "probabilities": [0.1, 0.2, 0.3, 0.25, 0.15],
                    "baselineProbabilities": [0.2, 0.2, 0.2, 0.2, 0.2],
                },
                {
                    "targetKey": "t2", "predictAtMs": 10 * DAY - 1, "targetFromMs": 10 * DAY,
                    "targetThroughMs": 10 * DAY, "scale": "ordinal_0_4",
                    "probabilities": [0.05, 0.1, 0.2, 0.3, 0.35],
                    "baselineProbabilities": [0.2, 0.2, 0.2, 0.2, 0.2],
                },
                {
                    "targetKey": "t3", "predictAtMs": 11 * DAY - 1, "targetFromMs": 11 * DAY,
                    "targetThroughMs": 11 * DAY, "scale": "ordinal_0_4",
                    "probabilities": [0.4, 0.3, 0.2, 0.05, 0.05],
                    "baselineProbabilities": [0.2, 0.2, 0.2, 0.2, 0.2],
                },
            ],
            "labels": [
                {"targetKey": "t1", "actual": 2, "labelAvailableAtMs": 9 * DAY},
                {"targetKey": "t2", "actual": 4, "labelAvailableAtMs": 10 * DAY},
                {"targetKey": "t3", "actual": 0, "labelAvailableAtMs": 11 * DAY},
            ],
        },
        as_of=20 * DAY,
    ))


def volatility_missing_calibration():
    input_value = {
        "participantKey": "p1",
        "seriesKey": "ability.thinking",
        "observations": [ability_observation(i) for i in range(30)],
        "parameters": {**VOL_PARAMETERS, "calibrated": False},
    }
    return envelope("run-volatility-missing-calibration", payload(
        "job-ability-volatility-uncalibrated",
        "ability-irt-research-v1", "volatility", "select", input_value, as_of=40 * DAY,
    ))


def volatility_future(altered=False):
    observations = []
    for i in range(24):
        level = (i + 3) % 5 if altered and i >= 16 else i % 5
        observations.append(ability_observation(i, level))
    input_value = {
        "participantKey": "p1",
        "seriesKey": "ability.thinking",
        "observations": observations,
        "parameters": VOL_PARAMETERS,
        "qCandidates": [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16],
    }
    suffix = "altered" if altered else "original"
    return envelope(f"run-volatility-future-{suffix}", payload(
        f"job-ability-volatility-future-{suffix}",
        "ability-irt-research-v1", "volatility", "select", input_value, as_of=40 * DAY,
    ))


def volatility_over_budget():
    input_value = {
        "participantKey": "p1",
        "seriesKey": "ability.thinking",
        "observations": [ability_observation(i) for i in range(30)],
        "parameters": VOL_PARAMETERS,
    }
    return envelope("run-volatility-over-budget", payload(
        "job-ability-volatility-budget",
        "ability-irt-research-v1", "volatility", "select", input_value, as_of=40 * DAY,
        budget={"maxObservations": 10, "maxCandidates": 16, "maxIterations": 1000,
                "maxThreads": 1},
    ))


def evidence_row(ability, evidence_id, day, level, *, assistance="independent",
                 review="system_verified", rubric="v2", subdimension="logic",
                 difficulty="moderate", revision=1, deleted=False, source="task_verified",
                 task_id=None):
    return {
        "participantKey": "p1",
        "seriesKey": f"ability.{ability}",
        "evidenceId": evidence_id,
        "revision": revision,
        "occurredAtMs": day * DAY,
        "availableAtMs": day * DAY,
        "source": source,
        "target": ability,
        "scale": "ordinal_0_4",
        "value": level,
        "taskId": task_id or f"task-{evidence_id}",
        "rubricVersion": rubric,
        "subdimension": subdimension,
        "difficulty": difficulty,
        "assistance": assistance,
        "independentContribution": True,
        "reviewStatus": review,
        "confidence": 1.0,
        **({"deleted": True} if deleted else {}),
    }


def measurement():
    thinking = [
        evidence_row("thinking", "th-1", 1, 2),
        evidence_row("thinking", "th-2", 2, 3),
        evidence_row("thinking", "th-3", 3, 3),
        evidence_row("thinking", "th-4", 4, 4),
        evidence_row("thinking", "th-4", 5, 4, revision=2),
    ]
    expression = [
        evidence_row("expression", "ex-1", 1, 4, assistance="ai_assisted"),
        evidence_row("expression", "ex-2", 2, 2),
        evidence_row("expression", "ex-3", 3, 3),
    ]
    observation = [
        evidence_row("observation", "ob-1", 1, 2, rubric="v1"),
        evidence_row("observation", "ob-2", 2, 3, rubric="v1"),
        evidence_row("observation", "ob-3", 3, 3, rubric="v2"),
        evidence_row("observation", "ob-4", 4, 1, revision=2, deleted=True),
    ]
    prediction = [
        evidence_row("prediction", "pr-1", 1, 1, source="self_report",
                     review="user_confirmed"),
        evidence_row("prediction", "pr-2", 2, 2, source="self_report",
                     review="user_confirmed"),
    ]
    return envelope("run-measurement", payload(
        "job-ability-measurement",
        "ability-irt-research-v1", "measurement", "select",
        {
            "abilities": [
                {"abilityCode": "thinking", "seriesKey": "ability.thinking",
                 "evidence": thinking},
                {"abilityCode": "expression", "seriesKey": "ability.expression",
                 "evidence": expression},
                {"abilityCode": "observation", "seriesKey": "ability.observation",
                 "evidence": observation},
                {"abilityCode": "prediction", "seriesKey": "ability.prediction",
                 "evidence": prediction},
            ],
            "minimumIndependentTasks": 3,
        },
        as_of=10 * DAY,
    ))


def lagged_rows(habit_effect=True):
    observations = []
    habit = []
    for participant in range(8):
        for step in range(14):
            occurred = (10 + step + participant * 3) * DAY
            observations.append({
                "participantKey": f"p{participant}",
                "targetKey": f"p{participant}-t{step:02d}",
                "taskId": f"p{participant}-task{step:02d}",
                "occurredAtMs": occurred,
                "availableAtMs": occurred + 1000,
                "abilityLevel": step % 5,
                "difficulty": "moderate",
                "assistance": "independent",
                "independentContribution": True,
                "reviewStatus": "system_verified",
            })
            habit.append({
                "participantKey": f"p{participant}",
                "occurredAtMs": occurred - 2 * DAY,
                "availableAtMs": occurred - 2 * DAY + 1000,
                "value": (step % 5) if habit_effect else 2,
                "taskId": f"p{participant}-practice{step:02d}",
            })
    return observations, habit


def lagged_select():
    observations, habit = lagged_rows(True)
    return envelope("run-lagged-select", payload(
        "job-habit-ability-lag-select",
        "habit-ability-lag-v1", "lagged", "select",
        {
            "abilityCode": "thinking",
            "habitIndicator": "initiation",
            "observations": observations,
            "habit": habit,
            "split": {"trainFraction": 0.6, "windowDays": 3,
                      "lagCandidatesDays": [0, 1, 2, 3, 5, 7]},
            "ridgeStrength": 1.0,
        },
        as_of=120 * DAY,
    ))


def placeholder_locked():
    return {
        "abilityCode": "thinking",
        "habitIndicator": "initiation",
        "lagDays": 2,
        "windowDays": 3,
        "ridgeStrength": 1.0,
        "innerTrainFraction": 0.7,
        "trainFraction": 0.6,
        "trainEndMs": 0,
        "featureNames": {
            "baseline": ["lastAbility", "meanPastAbility", "medianPastAbility",
                         "difficultyOrdinal", "timeTrendDays"],
            "enhanced": ["lastAbility", "meanPastAbility", "medianPastAbility",
                         "difficultyOrdinal", "timeTrendDays", "habitMean", "habitLogCount"],
        },
        "normalization": {
            "baseline": {"means": [0.0] * 5, "sds": [1.0] * 5},
            "enhanced": {"means": [0.0] * 7, "sds": [1.0] * 7},
        },
        "coefficients": {
            "baseline": [0.0] * 6,
            "enhanced": [0.0] * 8,
        },
    }


def lagged_score(locked):
    observations, habit = lagged_rows(True)
    return envelope("run-lagged-score", payload(
        "job-habit-ability-lag-score",
        "habit-ability-lag-v1", "lagged", "score",
        {
            "abilityCode": "thinking",
            "habitIndicator": "initiation",
            "observations": observations,
            "habit": habit,
            "locked": locked,
            "minimumTestTargets": 8,
            "minimumParticipants": 5,
        },
        as_of=120 * DAY,
    ))


def habit_ratings(dimension, days):
    return [{
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "evidenceId": f"{dimension}-{index:02d}",
        "revision": 1,
        "occurredAtMs": (index + 1) * DAY,
        "availableAtMs": (index + 1) * DAY,
        "source": "self_report",
        "target": dimension,
        "scale": "ordinal_0_4",
        "value": index % 5,
        "confidence": 1.0,
    } for index in range(days)]


HABIT_PARAMETERS = {"discrimination": 1.2, "thresholds": [-1.5, -0.5, 0.5, 1.5],
                    "calibrated": True, "baselineRate": 0.05}
HABIT_CALIBRATION = {"scaleVersion": "habit-0-4", "calibrationVersion": "cal-2026-11",
                     "effectiveFromMs": 0, "status": "active"}


def dual_select():
    return envelope("run-dual-select", payload(
        "job-habit-dual-select",
        "habit-dual-v1", "dual", "select",
        {
            "participantKey": "p1",
            "seriesKey": "habit.main",
            "ratings": habit_ratings("initiation", 30),
            "parameters": HABIT_PARAMETERS,
            "calibration": HABIT_CALIBRATION,
            "rateCandidates": [0.02, 0.04, 0.08, 0.12, 0.16, 0.24, 0.35],
        },
        as_of=60 * DAY,
    ))


def dual_predict():
    locked = {"initiation": {"rate": 0.02, "discrimination": 1.2,
                             "thresholds": [-1.5, -0.5, 0.5, 1.5], "calibrated": True}}
    return envelope("run-dual-predict", payload(
        "job-habit-dual-predict",
        "habit-dual-v1", "dual", "predict",
        {
            "participantKey": "p1",
            "seriesKey": "habit.main",
            "ratings": habit_ratings("initiation", 30),
            "target": {
                "targetKey": "habit-initiation-day-31",
                "participantKey": "p1",
                "seriesKey": "habit.main",
                "predictAtMs": 31 * DAY - 1,
                "targetFromMs": 31 * DAY,
                "targetThroughMs": 31 * DAY,
                "scale": "ordinal_0_4",
            },
            "locked": locked,
        },
        as_of=60 * DAY,
    ))


def fusion_target(index):
    actual = index % 5
    one_hot = [0.0] * 5
    one_hot[actual] = 1.0
    uniform = [0.2] * 5
    target_from = (index + 1) * DAY
    return {
        "targetKey": f"t{index:02d}",
        "predictAtMs": target_from - 1,
        "targetFromMs": target_from,
        "targetThroughMs": target_from,
        "scale": "ordinal_0_4",
        "actual": actual,
        "labelAvailableAtMs": target_from,
        "candidates": [
            {"candidateId": "perfect", "candidateVersion": "1",
             "generatedAtMs": target_from - 10, "probabilities": one_hot},
            {"candidateId": "uniform", "candidateVersion": "1",
             "generatedAtMs": target_from - 10, "probabilities": uniform},
        ],
    }


def fusion_select():
    return envelope("run-fusion-select", payload(
        "job-fusion-select",
        "stacking-time-v1", "fusion", "select",
        {
            "targets": [fusion_target(i) for i in range(20)],
            "incumbentId": "uniform",
            "split": {"trainFraction": 0.5},
            "ridgeStrength": 0.01,
        },
        as_of=100 * DAY,
    ))


def fusion_score():
    locked = {
        "candidateIds": ["perfect", "uniform"],
        "weights": [1.0, 0.0],
        "incumbentId": "uniform",
        "bestSingleId": "perfect",
        "ridgeStrength": 0.01,
        "trainFraction": 0.5,
        "trainEndMs": 10 * DAY,
        "method": "hand_locked_for_fixture",
    }
    return envelope("run-fusion-score", payload(
        "job-fusion-score",
        "stacking-time-v1", "fusion", "score",
        {"targets": [fusion_target(i) for i in range(20)], "locked": locked},
        as_of=100 * DAY,
    ))


def utility_decide():
    return envelope("run-utility-decide", payload(
        "job-evidence-utility-decide",
        "evidence-utility-v1", "utility", "decide",
        {
            "states": [
                {"stateKey": "s0", "posterior": 0.5},
                {"stateKey": "s1", "posterior": 0.5},
            ],
            "questions": [
                {
                    "questionKey": "diagnostic",
                    "answerKeys": ["yes", "no"],
                    "answerProbabilities": [
                        {"stateKey": "s0", "probabilities": [0.95, 0.05]},
                        {"stateKey": "s1", "probabilities": [0.05, 0.95]},
                    ],
                    "burden": 0.1,
                    "privacyCost": 0.1,
                },
                {
                    "questionKey": "irrelevant",
                    "answerKeys": ["yes", "no"],
                    "answerProbabilities": [
                        {"stateKey": "s0", "probabilities": [0.5, 0.5]},
                        {"stateKey": "s1", "probabilities": [0.5, 0.5]},
                    ],
                },
            ],
            "utility": {"informationWeight": 1.0, "burdenWeight": 0.2,
                        "privacyWeight": 0.2},
        },
        as_of=1000,
    ))


def utility_no_action():
    return envelope("run-utility-no-action", payload(
        "job-evidence-utility-no-action",
        "evidence-utility-v1", "utility", "decide",
        {
            "states": [
                {"stateKey": "s0", "posterior": 0.7},
                {"stateKey": "s1", "posterior": 0.3},
            ],
            "questions": [
                {
                    "questionKey": "blocked",
                    "answerKeys": ["yes", "no"],
                    "answerProbabilities": [
                        {"stateKey": "s0", "probabilities": [0.9, 0.1]},
                        {"stateKey": "s1", "probabilities": [0.1, 0.9]},
                    ],
                    "consent": False,
                },
                {
                    "questionKey": "flat",
                    "answerKeys": ["yes", "no"],
                    "answerProbabilities": [
                        {"stateKey": "s0", "probabilities": [0.5, 0.5]},
                        {"stateKey": "s1", "probabilities": [0.5, 0.5]},
                    ],
                },
            ],
            "utility": {},
        },
        as_of=1000,
    ))


def utility_extraction():
    return envelope("run-utility-extraction", payload(
        "job-evidence-utility-extraction",
        "evidence-utility-v1", "utility", "score",
        {
            "extractions": [
                {"itemKey": "a", "predicted": "present"},
                {"itemKey": "b", "predicted": "present"},
                {"itemKey": "c", "predicted": "absent"},
                {"itemKey": "d", "predicted": "abstain"},
            ],
            "labels": [
                {"itemKey": "a", "truth": "present"},
                {"itemKey": "b", "truth": "absent"},
                {"itemKey": "c", "truth": "present"},
                {"itemKey": "d", "truth": "present"},
            ],
        },
        as_of=1000,
    ))


def unknown_mode():
    return envelope("run-unknown-mode", payload(
        "job-unknown-mode",
        "ability-irt-research-v1", "not-a-mode", "select",
        {"participantKey": "p1", "seriesKey": "ability.thinking", "observations": []},
        as_of=1000,
    ))


def invalid_duplicate_target():
    prediction = {
        "targetKey": "same", "predictAtMs": 1, "targetFromMs": 2, "targetThroughMs": 2,
        "scale": "ordinal_0_4", "probabilities": [0.2, 0.2, 0.2, 0.2, 0.2],
    }
    return envelope("run-invalid-duplicate-target", payload(
        "job-invalid-duplicate-target",
        "ability-irt-research-v1", "volatility", "score",
        {
            "predictions": [prediction, {**prediction, "targetKey": "same"}],
            "labels": [{"targetKey": "same", "actual": 0, "labelAvailableAtMs": 2}],
        },
        as_of=10,
    ))


def invalid_scale_mismatch():
    observation = ability_observation(0)
    observation["scale"] = "binary"
    observation["value"] = 1
    return envelope("run-invalid-scale-mismatch", payload(
        "job-invalid-scale-mismatch",
        "ability-irt-research-v1", "volatility", "select",
        {
            "participantKey": "p1",
            "seriesKey": "ability.thinking",
            "observations": [observation],
            "parameters": VOL_PARAMETERS,
        },
        as_of=10 * DAY,
    ))


def invalid_fusion_misaligned():
    targets = [fusion_target(i) for i in range(20)]
    targets[5]["candidates"].pop()
    return envelope("run-invalid-fusion-misaligned", payload(
        "job-invalid-fusion-misaligned",
        "stacking-time-v1", "fusion", "select",
        {"targets": targets, "incumbentId": "uniform"},
        as_of=100 * DAY,
    ))


def build():
    fixtures = {
        "describe.json": {"protocolVersion": 1, "requestId": "cap-1", "op": "describe"},
        "volatility-select.json": volatility_select(),
        "volatility-predict.json": volatility_predict(),
        "volatility-score.json": volatility_score(),
        "volatility-missing-calibration.json": volatility_missing_calibration(),
        "volatility-future-original.json": volatility_future(False),
        "volatility-future-altered.json": volatility_future(True),
        "volatility-over-budget.json": volatility_over_budget(),
        "measurement.json": measurement(),
        "lagged-select.json": lagged_select(),
        "lagged-score.json": lagged_score(placeholder_locked()),
        "dual-select.json": dual_select(),
        "dual-predict.json": dual_predict(),
        "fusion-select.json": fusion_select(),
        "fusion-score.json": fusion_score(),
        "utility-decide.json": utility_decide(),
        "utility-no-action.json": utility_no_action(),
        "utility-extraction.json": utility_extraction(),
        "unknown-mode.json": unknown_mode(),
        "invalid-duplicate-target.json": invalid_duplicate_target(),
        "invalid-scale-mismatch.json": invalid_scale_mismatch(),
        "invalid-fusion-misaligned.json": invalid_fusion_misaligned(),
    }
    return fixtures


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true")
    args = parser.parse_args()
    fixtures = build()
    if args.write:
        FIXTURES.mkdir(parents=True, exist_ok=True)
        for name, value in fixtures.items():
            (FIXTURES / name).write_text(
                json.dumps(value, separators=(",", ":"), ensure_ascii=False) + "\n",
                encoding="utf-8",
            )
        print(f"wrote {len(fixtures)} fixtures to {FIXTURES}")
    else:
        print(json.dumps(sorted(fixtures), indent=2))


if __name__ == "__main__":
    main()