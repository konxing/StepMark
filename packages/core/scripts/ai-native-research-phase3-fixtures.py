#!/usr/bin/env python3
"""Regenerate the V3.6 phase3 research fixtures from fixed synthetic mechanisms.

The generator sends real JSON Lines requests to the release engine, then writes
static fixtures (including hydrated locks/decisions) that the CLI and the
TypeScript validator can replay without any hidden state.

Usage:
  python -B packages/core/scripts/ai-native-research-phase3-fixtures.py
"""

from __future__ import annotations

import importlib.util
import json
import math
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
_PATH_SPEC = importlib.util.spec_from_file_location(
    "research_path", Path(__file__).with_name("ai-native-research-path.py")
)
path_helper = importlib.util.module_from_spec(_PATH_SPEC)
_PATH_SPEC.loader.exec_module(path_helper)
BINARY = path_helper.engine_path(ROOT)
FIXTURES = ROOT / "packages/core/src/ai-native-research/fixtures"
DAY = 86_400_000


def envelope(request_id: str, payload: dict) -> str:
    return json.dumps(
        {"protocolVersion": 1, "requestId": request_id, "op": "run", "payload": payload},
        separators=(",", ":"),
    )


def run(payload: dict, request_id: str) -> dict:
    completed = subprocess.run(
        [str(BINARY)],
        input=envelope(request_id, payload) + "\n",
        encoding="utf-8",
        capture_output=True,
        timeout=120,
    )
    if completed.returncode != 0:
        raise SystemExit(f"ENGINE_EXIT_{completed.returncode}: {completed.stderr[:500]}")
    response = json.loads(completed.stdout)
    if not response.get("ok"):
        raise SystemExit(f"ENGINE_ERROR: {json.dumps(response)[:500]}")
    return response["result"]


def payload(job: str, model: str, mode: str, stage: str, as_of: int, input_value: dict, **overrides) -> dict:
    base = {
        "schemaVersion": 2,
        "jobKey": job,
        "modelCode": model,
        "mode": mode,
        "stage": stage,
        "inputRevision": "rev-1",
        "asOfMs": as_of,
        "seed": 20261202,
        "budget": {
            "maxObservations": 5000,
            "maxCandidates": 64,
            "maxIterations": 2000,
            "maxThreads": 1,
        },
        "dataOrigin": "synthetic",
        "input": input_value,
    }
    base.update(overrides)
    return base


def request(request_id: str, payload_value: dict) -> dict:
    return {"protocolVersion": 1, "requestId": request_id, "op": "run", "payload": payload_value}


def write(name: str, request_value: dict) -> None:
    (FIXTURES / f"{name}.json").write_text(
        json.dumps(request_value, separators=(",", ":")) + "\n", encoding="utf-8"
    )


# ------------------------------------------------------------------------- B03


def hier_parameters() -> dict:
    return {
        "hMin": 0.0,
        "hMax": 4.0,
        "q": 0.02,
        "discrimination": 1.2,
        "thresholds": [-1.5, -0.5, 0.5, 1.5],
        "calibrated": True,
    }


def hier_rating(index: int, series: str, day: int, level: int, transition: str, prefix: str) -> dict:
    return {
        "participantKey": "p1",
        "seriesKey": series,
        "evidenceId": f"{prefix}{index:02d}",
        "revision": 1,
        "occurredAtMs": day * DAY,
        "availableAtMs": day * DAY,
        "source": "self_report",
        "target": "initiation",
        "scale": "ordinal_0_4",
        "value": level,
        "confidence": 1.0,
        "transition": transition,
    }


def hier_ratings(alpha: float, beta: float, rho: float, days: int, series: str, prefix: str) -> list[dict]:
    ratings = []
    level = 2.0
    transitions = ["reinforcement", "decline", "recovery", "reinforcement", "reinforcement"]
    for day in range(days):
        transition = transitions[day % len(transitions)]
        rate = {"reinforcement": alpha, "decline": beta, "recovery": rho}[transition]
        if transition == "reinforcement" or transition == "recovery":
            following = level + rate * (4.0 - level)
        else:
            following = level - rate * level
        ratings.append(
            hier_rating(day, series, day + 1, int(round(min(4.0, max(0.0, level)))), transition, prefix)
        )
        level = min(4.0, max(0.0, following))
    return ratings


def hier_topic(topic_key: str, series: str, ratings: list[dict], incumbent: list[float], compatible: bool = True) -> dict:
    return {
        "topicKey": topic_key,
        "seriesKey": series,
        "dimension": "initiation",
        "constructKey": "habit-automaticity",
        "measurementVersion": "habit-0-4",
        "compatible": compatible,
        "parameters": hier_parameters(),
        "calibration": {
            "scaleVersion": "habit-0-4",
            "calibrationVersion": "cal-2026-12",
            "effectiveFromMs": 0,
            "status": "active",
        },
        "ratings": ratings,
        "incumbent": {"alpha": incumbent[0], "beta": incumbent[1], "rho": incumbent[2]},
    }


def hier_input(topics: list[dict]) -> dict:
    return {
        "participantKey": "p1",
        "targetTopicKey": "reading",
        "topics": topics,
        "priorConfig": {
            "muGlobalMean": 0.0,
            "tauGroupSd": 1.0,
            "tauUserDefaultSd": 1.0,
            "tauTopicSd": 0.5,
            "tauMinSd": 0.05,
        },
    }


def main() -> None:
    FIXTURES.mkdir(parents=True, exist_ok=True)

    reading = hier_ratings(0.25, 0.15, 0.20, 48, "habit.reading", "r")
    reading_train = reading[:40]
    exercise = hier_ratings(0.30, 0.10, 0.18, 40, "habit.exercise", "x")
    hier_select_input = hier_input(
        [
            hier_topic("reading", "habit.reading", reading_train, [0.05, 0.05, 0.05]),
            hier_topic("exercise", "habit.exercise", exercise, [0.08, 0.06, 0.06]),
        ]
    )
    hier_select = payload(
        "job-hier-select", "habit-hier-map-v1", "hierarchical", "select", 40 * DAY, hier_select_input
    )
    hier_select_result = run(hier_select, "gen-hier-select")
    if hier_select_result["status"] not in ("OK", "INSUFFICIENT"):
        raise SystemExit(f"hier select unexpected: {hier_select_result['status']}")
    write("hier-select", request("run-hier-select", hier_select))
    hier_locked = hier_select_result["output"]["locked"]

    hier_predict_input = {
        "participantKey": "p1",
        "seriesKey": "habit.reading",
        "topicKey": "reading",
        "dimension": "initiation",
        "ratings": reading_train,
        "target": {
            "targetKey": "habit-41",
            "participantKey": "p1",
            "seriesKey": "habit.reading",
            "predictAtMs": 41 * DAY - 1,
            "targetFromMs": 41 * DAY,
            "targetThroughMs": 41 * DAY,
            "scale": "ordinal_0_4",
        },
        "plannedTransition": reading[39]["transition"],
        "locked": hier_locked,
    }
    hier_predict = payload(
        "job-hier-predict", "habit-hier-map-v1", "hierarchical", "predict", 40 * DAY, hier_predict_input
    )
    hier_predict_result = run(hier_predict, "gen-hier-predict")
    write("hier-predict", request("run-hier-predict", hier_predict))
    hier_predictions = [hier_predict_result["output"]["prediction"]]
    hier_labels = [
        {
            "targetKey": "habit-41",
            "actual": reading[40]["value"],
            "labelAvailableAtMs": 41 * DAY + 1,
        }
    ]
    for day in range(42, 49):
        target_key = f"habit-{day}"
        candidate_input = {
            **hier_predict_input,
            "target": {
                **hier_predict_input["target"],
                "targetKey": target_key,
                "predictAtMs": day * DAY - 1,
                "targetFromMs": day * DAY,
                "targetThroughMs": day * DAY,
            },
            "plannedTransition": reading[day - 2]["transition"],
        }
        candidate = payload(
            f"job-hier-predict-{day}",
            "habit-hier-map-v1",
            "hierarchical",
            "predict",
            40 * DAY,
            candidate_input,
        )
        candidate_result = run(candidate, f"gen-hier-predict-{day}")
        hier_predictions.append(candidate_result["output"]["prediction"])
        hier_labels.append(
            {
                "targetKey": target_key,
                "actual": reading[day - 1]["value"],
                "labelAvailableAtMs": day * DAY + 1,
            }
        )
    hier_score = payload(
        "job-hier-score",
        "habit-hier-map-v1",
        "hierarchical",
        "score",
        60 * DAY,
        {
            "predictions": hier_predictions,
            "labels": hier_labels,
        },
    )
    write("hier-score", request("run-hier-score", hier_score))

    # B03 negatives.
    low = hier_input([hier_topic("reading", "habit.reading", reading[:6], [0.05, 0.05, 0.05])])
    write(
        "hier-low-sample",
        request(
            "run-hier-low-sample",
            payload("job-hier-low", "habit-hier-map-v1", "hierarchical", "select", 60 * DAY, low),
        ),
    )
    revoked = hier_input([hier_topic("reading", "habit.reading", reading, [0.05, 0.05, 0.05])])
    revoked["topics"][0]["calibration"]["status"] = "revoked"
    write(
        "hier-missing-calibration",
        request(
            "run-hier-missing-calibration",
            payload("job-hier-cal", "habit-hier-map-v1", "hierarchical", "select", 60 * DAY, revoked),
        ),
    )
    duplicate = hier_input(
        [hier_topic("reading", "habit.reading", reading + [dict(reading[0])], [0.05, 0.05, 0.05])]
    )
    write(
        "hier-duplicate-revision",
        request(
            "run-hier-duplicate-revision",
            payload("job-hier-dup", "habit-hier-map-v1", "hierarchical", "select", 60 * DAY, duplicate),
        ),
    )
    tampered = json.loads(json.dumps(hier_locked))
    tampered["rates"]["alpha"] = round(float(tampered["rates"]["alpha"]) + 0.01, 6)
    write(
        "hier-bad-hash",
        request(
            "run-hier-bad-hash",
            payload(
                "job-hier-hash",
                "habit-hier-map-v1",
                "hierarchical",
                "predict",
                60 * DAY,
                {**hier_predict_input, "locked": tampered},
            ),
        ),
    )
    missing_hash = json.loads(json.dumps(hier_locked))
    missing_hash.pop("configHash", None)
    missing_hash.pop("configHashAlgorithm", None)
    write(
        "hier-missing-hash",
        request(
            "run-hier-missing-hash",
            payload(
                "job-hier-missing-hash",
                "habit-hier-map-v1",
                "hierarchical",
                "predict",
                60 * DAY,
                {**hier_predict_input, "locked": missing_hash},
            ),
        ),
    )
    write(
        "hier-over-budget",
        request(
            "run-hier-over-budget",
            payload(
                "job-hier-budget",
                "habit-hier-map-v1",
                "hierarchical",
                "select",
                60 * DAY,
                hier_select_input,
                budget={"maxObservations": 5, "maxCandidates": 16, "maxIterations": 500, "maxThreads": 1},
            ),
        ),
    )
    write(
        "hier-wrong-scale",
        request(
            "run-hier-wrong-scale",
            payload(
                "job-hier-scale",
                "habit-hier-map-v1",
                "hierarchical",
                "predict",
                60 * DAY,
                {
                    **hier_predict_input,
                    "target": {**hier_predict_input["target"], "scale": "binary"},
                },
            ),
        ),
    )
    write(
        "hier-duplicate-target",
        request(
            "run-hier-duplicate-target",
            payload(
                "job-hier-dup-target",
                "habit-hier-map-v1",
                "hierarchical",
                "score",
                60 * DAY,
                {
                    "predictions": [hier_predictions[0], hier_predictions[0]],
                    "labels": [{"targetKey": "habit-41", "actual": 3, "labelAvailableAtMs": 41 * DAY + 1}],
                },
            ),
        ),
    )
    invalid_probability = json.loads(json.dumps(hier_predictions[0]))
    invalid_probability["probabilities"] = [0.4, 0.3, 0.2, 0.05, 0.0]
    write(
        "hier-invalid-probability",
        request(
            "run-hier-invalid-probability",
            payload(
                "job-hier-prob",
                "habit-hier-map-v1",
                "hierarchical",
                "score",
                60 * DAY,
                {
                    "predictions": [invalid_probability],
                    "labels": [{"targetKey": "habit-41", "actual": 3, "labelAvailableAtMs": 41 * DAY + 1}],
                },
            ),
        ),
    )
    future = hier_input([hier_topic("reading", "habit.reading", reading, [0.05, 0.05, 0.05])])
    write(
        "hier-future-rating",
        request(
            "run-hier-future-rating",
            payload("job-hier-future", "habit-hier-map-v1", "hierarchical", "select", 20 * DAY, future),
        ),
    )
    negative_transfer = hier_input(
        [
            hier_topic("reading", "habit.reading", reading, [0.25, 0.15, 0.20]),
            hier_topic(
                "exercise",
                "habit.exercise",
                hier_ratings(0.34, 0.02, 0.02, 40, "habit.exercise", "y"),
                [0.34, 0.02, 0.02],
            ),
        ]
    )
    write(
        "hier-negative-transfer",
        request(
            "run-hier-negative-transfer",
            payload("job-hier-neg", "habit-hier-map-v1", "hierarchical", "select", 60 * DAY, negative_transfer),
        ),
    )

    # -------------------------------------------------------------------- B05

    def context_rating(day: int, sleep: float | None, fatigue: float | None) -> dict:
        eta = (
            1.2 * (sleep - 8.0) - 0.25 * (fatigue - 5.0)
            if sleep is not None and fatigue is not None
            else 0.0
        )
        level = int(round(min(4.0, max(0.0, 2.0 + 1.4 * eta))))
        return {
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "evidenceId": f"c{day:02d}",
            "revision": 1,
            "occurredAtMs": day * DAY,
            "availableAtMs": day * DAY,
            "source": "task_verified",
            "target": "thinking",
            "scale": "ordinal_0_4",
            "value": level,
            "taskId": "task-logic",
            "rubricVersion": "rubric-v1",
            "assistance": "independent",
            "independentContribution": True,
            "reviewStatus": "system_verified",
            "confidence": 1.0,
            "localDate": f"2026-12-{(day % 28) + 1:02d}",
            "context": {
                "sleepHours": sleep,
                "fatigue": fatigue,
                "stress": 5,
                "energy": 5,
                "exerciseMinutes": 20.0 + (day % 7) * 5.0,
                "localTimeMinutes": 480 + (day % 8) * 60,
                "timezoneOffsetMinutes": 480,
                "source": "self_report",
                "consent": True,
                "reportedAtMs": day * DAY,
            },
        }

    context_rows = [
        context_rating(day, 4.5 + (day % 8) * 0.5, float(day % 11)) for day in range(1, 101)
    ]

    def context_baseline(calibrated: bool = True) -> dict:
        return {
            "theta": 0.0,
            "discrimination": 1.2,
            "thresholds": [-1.5, -0.5, 0.5, 1.5],
            "calibrated": calibrated,
            "scaleVersion": "ability-0-4",
            "calibrationVersion": "cal-2026-12",
            "effectiveFromMs": 0,
            "status": "active",
        }

    context_input = {
        "participantKey": "p1",
        "seriesKey": "ability.logic",
        "taskId": "task-logic",
        "taskVersion": "rubric-v1",
        "baseline": context_baseline(),
        "features": ["sleep", "fatigue"],
        "contextScales": {
            "fatigue": {"min": 0, "max": 10, "unit": "scale_0_10"},
            "stress": {"min": 0, "max": 10, "unit": "scale_0_10"},
            "energy": {"min": 0, "max": 10, "unit": "scale_0_10"},
        },
        "ridgeLambda": 0.1,
        "ratings": context_rows,
    }
    context_select = payload(
        "job-context-select", "ability-context-v1", "context", "select", 60 * DAY, context_input
    )
    context_select_result = run(context_select, "gen-context-select")
    if context_select_result["status"] != "OK":
        raise SystemExit(f"context select unexpected: {context_select_result}")
    write("context-select", request("run-context-select", context_select))
    context_locked = context_select_result["output"]["locked"]

    context_target_context = {
        "sleepHours": 4.5,
        "fatigue": 5,
        "stress": 5,
        "energy": 5,
        "exerciseMinutes": 20,
        "localTimeMinutes": 600,
        "timezoneOffsetMinutes": 480,
        "source": "self_report",
        "consent": True,
    }
    context_variants = [
        (4.5, 5),
        (5.0, 6),
        (5.5, 7),
        (6.0, 8),
        (6.5, 3),
        (7.0, 4),
        (7.5, 9),
        (8.0, 2),
    ]
    context_predict_input = {
        "participantKey": "p1",
        "seriesKey": "ability.logic",
        "taskId": "task-logic",
        "taskVersion": "rubric-v1",
        "target": {
            "targetKey": "context-next-61",
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "predictAtMs": 61 * DAY - 1,
            "targetFromMs": 61 * DAY,
            "targetThroughMs": 61 * DAY,
            "scale": "ordinal_0_4",
        },
        "context": context_target_context,
        "locked": context_locked,
    }
    context_predict = payload(
        "job-context-predict", "ability-context-v1", "context", "predict", 60 * DAY, context_predict_input
    )
    context_predict_result = run(context_predict, "gen-context-predict")
    write("context-predict", request("run-context-predict", context_predict))
    context_predictions = [context_predict_result["output"]["prediction"]]
    context_labels = [
        {
            "targetKey": "context-next-61",
            "actual": int(round(min(4.0, max(0.0, 2.0 + 1.4 * (1.2 * (4.5 - 8.0) - 0.25 * (5 - 5)))))),
            "labelAvailableAtMs": 61 * DAY + 1,
        }
    ]
    for offset, (sleep, fatigue) in enumerate(context_variants[1:], start=1):
        day = 61 + offset
        target_key = f"context-next-{day}"
        candidate_input = {
            **context_predict_input,
            "target": {
                **context_predict_input["target"],
                "targetKey": target_key,
                "predictAtMs": day * DAY - 1,
                "targetFromMs": day * DAY,
                "targetThroughMs": day * DAY,
            },
            "context": {
                **context_target_context,
                "sleepHours": sleep,
                "fatigue": fatigue,
            },
        }
        candidate = payload(
            f"job-context-predict-{day}",
            "ability-context-v1",
            "context",
            "predict",
            60 * DAY,
            candidate_input,
        )
        candidate_result = run(candidate, f"gen-context-predict-{day}")
        context_predictions.append(candidate_result["output"]["prediction"])
        eta = 1.2 * (sleep - 8.0) - 0.25 * (fatigue - 5.0)
        context_labels.append(
            {
                "targetKey": target_key,
                "actual": int(round(min(4.0, max(0.0, 2.0 + 1.4 * eta)))),
                "labelAvailableAtMs": day * DAY + 1,
            }
        )
    context_score = payload(
        "job-context-score",
        "ability-context-v1",
        "context",
        "score",
        70 * DAY,
        {
            "predictions": context_predictions,
            "labels": context_labels,
        },
    )
    write("context-score", request("run-context-score", context_score))

    write(
        "context-low-sample",
        request(
            "run-context-low-sample",
            payload(
                "job-context-low",
                "ability-context-v1",
                "context",
                "select",
                60 * DAY,
                {**context_input, "ratings": context_rows[:6]},
            ),
        ),
    )
    bad_context = json.loads(json.dumps(context_input))
    bad_context["ratings"][0]["context"]["fatigue"] = 99
    write(
        "context-invalid-context",
        request(
            "run-context-invalid-context",
            payload("job-context-bad", "ability-context-v1", "context", "select", 60 * DAY, bad_context),
        ),
    )
    write(
        "context-missing-calibration",
        request(
            "run-context-missing-calibration",
            payload(
                "job-context-cal",
                "ability-context-v1",
                "context",
                "select",
                60 * DAY,
                {**context_input, "baseline": context_baseline(False)},
            ),
        ),
    )
    tampered_context = json.loads(json.dumps(context_locked))
    tampered_context["coefficients"][0] = float(tampered_context["coefficients"][0]) + 1.0
    write(
        "context-bad-hash",
        request(
            "run-context-bad-hash",
            payload(
                "job-context-hash",
                "ability-context-v1",
                "context",
                "predict",
                60 * DAY,
                {**context_predict_input, "locked": tampered_context},
            ),
        ),
    )
    write(
        "context-wrong-scale",
        request(
            "run-context-wrong-scale",
            payload(
                "job-context-scale",
                "ability-context-v1",
                "context",
                "predict",
                60 * DAY,
                {
                    **context_predict_input,
                    "target": {**context_predict_input["target"], "scale": "binary"},
                },
            ),
        ),
    )

    # -------------------------------------------------------------------- B07

    class XorShift:
        def __init__(self, seed: int):
            state = seed & 0xFFFFFFFF
            self.state = state if state else 0x9E3779B9

        def next(self) -> float:
            self.state ^= (self.state << 13) & 0xFFFFFFFF
            self.state ^= self.state >> 17
            self.state ^= (self.state << 5) & 0xFFFFFFFF
            self.state &= 0xFFFFFFFF
            return self.state / 4294967296.0

    def simulate_learning(seed: int) -> list[dict]:
        params = {"lf": 0.3, "ls": 0.002, "kf": 0.8, "ks": 0.5, "w": 0.7, "guess": 0.1, "lapse": 0.1}
        practice_days = [1, 2, 10, 30, 60]
        test_days = [3, 5, 15, 20, 35, 45, 65, 80, 100, 130]
        schedule = [(day, "practice") for day in practice_days] + [(day, "test") for day in test_days]
        schedule.sort(key=lambda row: (row[0], 0 if row[1] == "practice" else 1))
        f = s = 0.0
        last_at = None
        rng = XorShift(seed)
        events = []
        for index, (day, kind) in enumerate(schedule):
            at = day * DAY
            dt = 0.0 if last_at is None else max(0.0, (at - last_at) / DAY)
            f *= math.exp(-params["lf"] * dt)
            s *= math.exp(-params["ls"] * dt)
            if kind == "practice":
                events.append(
                    {
                        "eventId": f"p{index:02d}",
                        "revision": 1,
                        "kind": "practice",
                        "atMs": at,
                        "availableAtMs": at,
                        "dose": 1.0,
                        "source": "self_report",
                        "consent": True,
                    }
                )
                f += params["kf"] * 1.0 * (1.0 - f)
                s += params["ks"] * 1.0 * (1.0 - s)
            else:
                p = params["guess"] + (1.0 - params["guess"] - params["lapse"]) * (
                    params["w"] * f + (1.0 - params["w"]) * s
                )
                result = 1 if rng.next() < p else 0
                events.append(
                    {
                        "eventId": f"t{index:02d}",
                        "revision": 1,
                        "kind": "test",
                        "atMs": at,
                        "availableAtMs": at,
                        "result": result,
                        "source": "task_verified",
                        "consent": True,
                    }
                )
            last_at = at
        return events

    learning_events = simulate_learning(2)
    learning_input = {
        "participantKey": "p1",
        "seriesKey": "learning.nback",
        "taskId": "nback-2",
        "taskVersion": "v1",
        "events": learning_events,
        "initial": {"f": 0.0, "s": 0.0},
        "fixed": {"guess": 0.1, "lapse": 0.1},
    }
    learning_select = payload(
        "job-learning-select", "learning-dual-v1", "learning", "select", 160 * DAY, learning_input
    )
    learning_select_result = run(learning_select, "gen-learning-select")
    if learning_select_result["output"].get("chosenModel") != "dual":
        raise SystemExit(f"learning select did not identify dual: {learning_select_result['output']['reason']}")
    write("learning-select", request("run-learning-select", learning_select))
    learning_locked = learning_select_result["output"]["locked"]

    learning_predict_input = {
        "participantKey": "p1",
        "seriesKey": "learning.nback",
        "taskId": "nback-2",
        "taskVersion": "v1",
        "events": learning_events,
        "target": {
            "targetKey": "recall-161",
            "participantKey": "p1",
            "seriesKey": "learning.nback",
            "predictAtMs": 161 * DAY - 1,
            "targetFromMs": 161 * DAY,
            "targetThroughMs": 161 * DAY,
            "scale": "binary",
        },
        "locked": learning_locked,
    }
    learning_predict = payload(
        "job-learning-predict", "learning-dual-v1", "learning", "predict", 160 * DAY, learning_predict_input
    )
    learning_predict_result = run(learning_predict, "gen-learning-predict")
    write("learning-predict", request("run-learning-predict", learning_predict))
    learning_predictions = [learning_predict_result["output"]["prediction"]]
    learning_actuals = [1, 1, 0, 1, 1, 1, 0, 1]
    learning_labels = [
        {
            "targetKey": "recall-161",
            "actual": learning_actuals[0],
            "labelAvailableAtMs": 161 * DAY,
        }
    ]
    for offset, actual in enumerate(learning_actuals[1:], start=1):
        day = 161 + offset
        target_key = f"recall-{day}"
        candidate_input = {
            **learning_predict_input,
            "target": {
                **learning_predict_input["target"],
                "targetKey": target_key,
                "predictAtMs": day * DAY - 1,
                "targetFromMs": day * DAY,
                "targetThroughMs": day * DAY,
            },
        }
        candidate = payload(
            f"job-learning-predict-{day}",
            "learning-dual-v1",
            "learning",
            "predict",
            160 * DAY,
            candidate_input,
        )
        candidate_result = run(candidate, f"gen-learning-predict-{day}")
        learning_predictions.append(candidate_result["output"]["prediction"])
        learning_labels.append(
            {
                "targetKey": target_key,
                "actual": actual,
                "labelAvailableAtMs": day * DAY,
            }
        )
    learning_score = payload(
        "job-learning-score",
        "learning-dual-v1",
        "learning",
        "score",
        180 * DAY,
        {
            "predictions": learning_predictions,
            "labels": learning_labels,
            "taskId": "nback-2",
            "taskVersion": "v1",
        },
    )
    write("learning-score", request("run-learning-score", learning_score))

    write(
        "learning-low-sample",
        request(
            "run-learning-low-sample",
            payload(
                "job-learning-low",
                "learning-dual-v1",
                "learning",
                "select",
                160 * DAY,
                {**learning_input, "events": learning_events[:8]},
            ),
        ),
    )
    narrow_events = []
    for day in range(30):
        at = (day + 1) * DAY
        if day % 2 == 0:
            narrow_events.append(
                {
                    "eventId": f"np{day:02d}",
                    "revision": 1,
                    "kind": "practice",
                    "atMs": at,
                    "availableAtMs": at,
                    "dose": 0.8,
                    "source": "self_report",
                    "consent": True,
                }
            )
        else:
            narrow_events.append(
                {
                    "eventId": f"nt{day:02d}",
                    "revision": 1,
                    "kind": "test",
                    "atMs": at,
                    "availableAtMs": at,
                    "result": day % 2,
                    "source": "task_verified",
                    "consent": True,
                }
            )
    write(
        "learning-single-scale",
        request(
            "run-learning-single-scale",
            payload(
                "job-learning-single",
                "learning-dual-v1",
                "learning",
                "select",
                40 * DAY,
                {**learning_input, "events": narrow_events},
            ),
        ),
    )
    write(
        "learning-transfer",
        request(
            "run-learning-transfer",
            payload(
                "job-learning-transfer",
                "learning-dual-v1",
                "learning",
                "predict",
                160 * DAY,
                {
                    **learning_predict_input,
                    "target": {
                        **learning_predict_input["target"],
                        "targetKey": "transfer-151",
                        "transfer": True,
                        "taskId": "nback-3",
                    },
                },
            ),
        ),
    )
    tampered_learning = json.loads(json.dumps(learning_locked))
    tampered_learning["lambdaFast"] = float(tampered_learning["lambdaFast"]) / 2.0
    write(
        "learning-bad-hash",
        request(
            "run-learning-bad-hash",
            payload(
                "job-learning-hash",
                "learning-dual-v1",
                "learning",
                "predict",
                160 * DAY,
                {**learning_predict_input, "locked": tampered_learning},
            ),
        ),
    )
    invalid_dose = json.loads(json.dumps(learning_input))
    invalid_dose["events"][0]["dose"] = 2
    write(
        "learning-invalid-dose",
        request(
            "run-learning-invalid-dose",
            payload("job-learning-dose", "learning-dual-v1", "learning", "select", 160 * DAY, invalid_dose),
        ),
    )
    write(
        "learning-over-budget",
        request(
            "run-learning-over-budget",
            payload(
                "job-learning-budget",
                "learning-dual-v1",
                "learning",
                "select",
                160 * DAY,
                learning_input,
                budget={"maxObservations": 5, "maxCandidates": 16, "maxIterations": 500, "maxThreads": 1},
            ),
        ),
    )

    # -------------------------------------------------------------------- B09

    def intervention_input(obstacles: list[dict], history: list[dict]) -> dict:
        return {
            "ownerKey": "owner-1",
            "goal": {
                "goalRef": "goal-reading",
                "goalVersion": "goal-v1",
                "approved": True,
                "revoked": False,
                "approvedAtMs": 0,
                "scope": ["habit"],
            },
            "state": {
                "phase": "active",
                "burdenPreference": "medium",
                "maxBurden": 40,
                "sensitiveConsent": False,
            },
            "obstacles": obstacles,
            "strategyWhitelist": [
                "task_decomposition",
                "difficulty_adjustment",
                "cue",
                "feedback",
                "rest",
                "replanning",
            ],
            "history": history,
            "utility": {
                "progressWeight": 100,
                "burdenWeight": 1,
                "riskWeight": 1,
                "historyPriorStrength": 2,
                "priorProgressSd": 0.25,
                "minimumNetUtility": 0,
            },
            "decisionWindowDays": 7,
            "evidenceStatus": "sufficient",
        }

    def obstacle(key: str, kind: str, severity: float) -> dict:
        return {
            "obstacleKey": key,
            "kind": kind,
            "source": "self_report",
            "evidenceRefs": [f"evidence-{key}"],
            "severity": severity,
        }

    intervention_decide_input = intervention_input([obstacle("size", "task_size", 0.8)], [])
    intervention_decide = payload(
        "job-intervention-decide",
        "intervention-rule-v1",
        "intervention",
        "decide",
        10 * DAY,
        intervention_decide_input,
    )
    intervention_decide_result = run(intervention_decide, "gen-intervention-decide")
    write("intervention-decide", request("run-intervention-decide", intervention_decide))
    decision = intervention_decide_result["output"]["decisionIdentity"]
    decision_id = decision["decisionId"]

    intervention_feedback = [
        {
            "feedbackId": "s1",
            "decisionId": decision_id,
            "ownerKey": "owner-1",
            "candidateId": "task_decomposition",
            "kind": "progress",
            "value": 0.5,
            "availableAtMs": 11 * DAY,
            "closed": True,
            "independent": True,
            "source": "self_report",
        },
        {
            "feedbackId": "s2",
            "decisionId": decision_id,
            "ownerKey": "owner-1",
            "candidateId": "task_decomposition",
            "kind": "progress",
            "value": 0.7,
            "availableAtMs": 12 * DAY,
            "closed": True,
            "independent": True,
            "source": "self_report",
        },
        {
            "feedbackId": "s3",
            "decisionId": decision_id,
            "ownerKey": "owner-1",
            "candidateId": "task_decomposition",
            "kind": "refusal",
            "availableAtMs": 12 * DAY,
            "closed": True,
            "independent": True,
            "source": "self_report",
            "refusal": True,
        },
    ]
    intervention_score = payload(
        "job-intervention-score",
        "intervention-rule-v1",
        "intervention",
        "score",
        20 * DAY,
        {"decision": decision, "feedback": intervention_feedback},
    )
    write("intervention-score", request("run-intervention-score", intervention_score))

    history = [
        {
            "feedbackId": "h1",
            "candidateId": "task_decomposition",
            "ownerKey": "owner-1",
            "goalVersion": "goal-v1",
            "closed": True,
            "independent": True,
            "availableAtMs": DAY,
            "value": 0.9,
            "burden": 10,
            "source": "self_report",
        },
        {
            "feedbackId": "h2",
            "candidateId": "task_decomposition",
            "ownerKey": "owner-1",
            "goalVersion": "goal-v1",
            "closed": True,
            "independent": True,
            "availableAtMs": 2 * DAY,
            "value": 0.8,
            "burden": 10,
            "source": "self_report",
        },
        {
            "feedbackId": "h3",
            "candidateId": "cue",
            "ownerKey": "owner-1",
            "goalVersion": "goal-v1",
            "closed": True,
            "independent": True,
            "availableAtMs": 3 * DAY,
            "value": 0.05,
            "burden": 4,
            "source": "self_report",
        },
    ]
    write(
        "intervention-history",
        request(
            "run-intervention-history",
            payload(
                "job-intervention-history",
                "intervention-rule-v1",
                "intervention",
                "decide",
                10 * DAY,
                intervention_input(
                    [obstacle("size", "task_size", 0.8), obstacle("trigger", "cue", 0.5)], history
                ),
            ),
        ),
    )
    refused = intervention_input([obstacle("size", "task_size", 0.8)], [])
    refused["state"]["phase"] = "refused"
    write(
        "intervention-refused",
        request(
            "run-intervention-refused",
            payload("job-intervention-refused", "intervention-rule-v1", "intervention", "decide", 10 * DAY, refused),
        ),
    )
    sensitive = intervention_input([obstacle("mood", "sensitive", 0.9)], [])
    write(
        "intervention-sensitive",
        request(
            "run-intervention-sensitive",
            payload("job-intervention-sensitive", "intervention-rule-v1", "intervention", "decide", 10 * DAY, sensitive),
        ),
    )
    tampered_decision = json.loads(json.dumps(decision))
    tampered_decision["selectedCandidateId"] = "cue"
    write(
        "intervention-tampered-decision",
        request(
            "run-intervention-tampered-decision",
            payload(
                "job-intervention-tampered",
                "intervention-rule-v1",
                "intervention",
                "score",
                20 * DAY,
                {"decision": tampered_decision, "feedback": intervention_feedback},
            ),
        ),
    )
    missing_decision_hash = json.loads(json.dumps(decision))
    missing_decision_hash.pop("decisionId", None)
    write(
        "intervention-missing-decision-hash",
        request(
            "run-intervention-missing-decision-hash",
            payload(
                "job-intervention-missing",
                "intervention-rule-v1",
                "intervention",
                "score",
                20 * DAY,
                {"decision": missing_decision_hash, "feedback": intervention_feedback},
            ),
        ),
    )
    future_feedback = json.loads(json.dumps(intervention_feedback))
    write(
        "intervention-future-feedback",
        request(
            "run-intervention-future-feedback",
            payload(
                "job-intervention-future",
                "intervention-rule-v1",
                "intervention",
                "score",
                11 * DAY,
                {"decision": decision, "feedback": future_feedback},
            ),
        ),
    )
    duplicate_feedback = json.loads(json.dumps(intervention_feedback))
    duplicate_feedback.append(dict(duplicate_feedback[0]))
    write(
        "intervention-duplicate-feedback",
        request(
            "run-intervention-duplicate-feedback",
            payload(
                "job-intervention-duplicate",
                "intervention-rule-v1",
                "intervention",
                "score",
                20 * DAY,
                {"decision": decision, "feedback": duplicate_feedback},
            ),
        ),
    )
    print(f"wrote fixtures to {FIXTURES}")


if __name__ == "__main__":
    main()