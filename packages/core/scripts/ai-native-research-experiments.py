#!/usr/bin/env python3
"""Synthetic recovery and failure experiments for the StepMark V3.1 models.

Each experiment generates a known data mechanism, sends one JSON Lines `run`
request to the release engine binary, and reports what the engine recovered.
These are mechanism checks, not product-validity evidence.

Usage:
  python -B packages/core/scripts/ai-native-research-experiments.py

Results are written to docs/validation/ai-native-v3/SYNTHETIC_RECOVERY.{json,md}.
"""

from __future__ import annotations

import importlib.util
import json
import math
import subprocess
import sys
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[3]
_PATH_SPEC = importlib.util.spec_from_file_location(
    "research_path", Path(__file__).with_name("ai-native-research-path.py")
)
path_helper = importlib.util.module_from_spec(_PATH_SPEC)
_PATH_SPEC.loader.exec_module(path_helper)
BINARY = path_helper.engine_path(ROOT)
OUT = ROOT / "docs/validation/ai-native-v3"
DAY = 86_400_000
THRESHOLDS = [-1.5, -0.5, 0.5, 1.5]
DISCRIMINATION = 1.2
Q_CANDIDATES = [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16]
RATE_CANDIDATES = [0.02, 0.04, 0.08, 0.12, 0.16, 0.24, 0.35]


def budget() -> dict:
    return {
        "maxObservations": 4000,
        "maxCandidates": 16,
        "maxIterations": 1000,
        "maxThreads": 1,
    }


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
        raise SystemExit(f"ENGINE_EXIT_{completed.returncode}: {completed.stderr[:400]}")
    response = json.loads(completed.stdout)
    if not response.get("ok"):
        raise SystemExit(f"ENGINE_ERROR: {json.dumps(response)[:400]}")
    return response["result"]


def base_payload(job: str, model: str, mode: str, as_of: int, seed: int, input_value: dict) -> dict:
    return {
        "schemaVersion": 2,
        "jobKey": job,
        "modelCode": model,
        "mode": mode,
        "stage": "select",
        "inputRevision": "rev-1",
        "asOfMs": as_of,
        "seed": seed,
        "budget": budget(),
        "dataOrigin": "synthetic",
        "input": input_value,
    }


def grm_probabilities(theta: float) -> np.ndarray:
    cumulative = np.array(
        [1.0 / (1.0 + math.exp(-DISCRIMINATION * (theta - threshold))) for threshold in THRESHOLDS]
    )
    probabilities = np.empty(5)
    probabilities[0] = 1.0 - cumulative[0]
    for level in range(1, 4):
        probabilities[level] = cumulative[level - 1] - cumulative[level]
    probabilities[4] = cumulative[3]
    return np.maximum(probabilities, 0.0) / np.maximum(probabilities, 0.0).sum()


def simulate_days(rng: np.random.Generator, true_q: float, days: int) -> list[int]:
    theta = rng.normal(0.0, 1.0)
    levels = []
    for _ in range(days):
        probabilities = grm_probabilities(theta)
        levels.append(int(rng.choice(5, p=probabilities)))
        theta += rng.normal(0.0, math.sqrt(true_q))
    return levels


def volatility_request(levels: list[int], seed: int) -> dict:
    observations = []
    for day, level in enumerate(levels):
        at = (day + 1) * DAY
        observations.append(
            {
                "participantKey": "p-sim",
                "seriesKey": "ability.thinking",
                "evidenceId": f"e{day:03d}",
                "revision": 1,
                "occurredAtMs": at,
                "availableAtMs": at + 1000,
                "source": "task_verified",
                "target": "thinking",
                "scale": "ordinal_0_4",
                "value": level,
                "taskId": f"task-{day:03d}",
                "rubricVersion": "v1",
                "subdimension": "logic",
                "difficulty": "moderate",
                "assistance": "independent",
                "independentContribution": True,
                "reviewStatus": "system_verified",
                "confidence": 1.0,
            }
        )
    input_value = {
        "participantKey": "p-sim",
        "seriesKey": "ability.thinking",
        "observations": observations,
        "parameters": {
            "q": 0.02,
            "discrimination": DISCRIMINATION,
            "thresholds": THRESHOLDS,
            "calibrated": True,
        },
        "calibration": {
            "calibrationVersion": "cal-sim",
            "scaleVersion": "reasoning-0-4",
            "effectiveFromMs": 0,
            "status": "active",
        },
        "qCandidates": Q_CANDIDATES,
    }
    return base_payload(
        f"job-vol-{seed}", "ability-irt-research-v1", "volatility", len(levels) * DAY + 1000, seed, input_value
    )


def run_volatility() -> dict:
    rows = []
    for true_q in [0.001, 0.01, 0.04, 0.16]:
        for seed in [11, 22, 33]:
            rng = np.random.default_rng(seed + int(true_q * 1000))
            levels = simulate_days(rng, true_q, 300)
            result = run(volatility_request(levels, seed), f"vol-{true_q}-{seed}")
            status = result["status"]
            selected = result.get("diagnostics", {}).get("selectedQ")
            rows.append(
                {
                    "trueQ": true_q,
                    "seed": seed,
                    "status": status,
                    "selectedQ": selected,
                    "exact": selected == true_q,
                    "adjacent": selected in {
                        Q_CANDIDATES[max(0, Q_CANDIDATES.index(true_q) - 1)],
                        Q_CANDIDATES[min(len(Q_CANDIDATES) - 1, Q_CANDIDATES.index(true_q) + 1)],
                    },
                    "candidateLoss": result.get("metrics", {}).get("candidateLoss"),
                    "baselineLoss": result.get("metrics", {}).get("baselineLoss"),
                }
            )
    return {
        "experiment": "volatility q recovery",
        "days": 300,
        "candidates": Q_CANDIDATES,
        "trials": len(rows),
        "exactRecovered": sum(1 for row in rows if row["exact"]),
        "withinOneCandidate": sum(1 for row in rows if row["exact"] or row["adjacent"]),
        "rows": rows,
        "note": "descriptive recovery; the q study is selected on inner validation only",
    }


def lagged_request(seed: int) -> tuple[dict, dict]:
    rng = np.random.default_rng(seed)
    observations = []
    habit = []
    truth = []
    for person in range(8):
        participant = f"p{person}"
        offset = person % 4
        habit_values = {}
        for day in range(1, 63):
            value = int(rng.integers(0, 5))
            habit_values[day] = value
            at = day * DAY + offset * 3_600_000
            habit.append(
                {
                    "participantKey": participant,
                    "occurredAtMs": at,
                    "availableAtMs": at + 600_000,
                    "value": value,
                    "taskId": f"{participant}-practice-{day}",
                }
            )
        base = float(rng.normal(1.8, 0.4))
        for index in range(20):
            day = 30 + index * 2
            at = day * DAY + offset * 3_600_000 + 4 * 3_600_000
            impulse = 1.0 if habit_values.get(day - 5, 0) > 0 else 0.0
            effect = impulse
            latent = base + 1.2 * effect + rng.normal(0.0, 0.3)
            level = int(np.clip(round(latent), 0, 4))
            observations.append(
                {
                    "participantKey": participant,
                    "targetKey": f"{participant}-t{index:02d}",
                    "taskId": f"{participant}-task-{index:02d}",
                    "occurredAtMs": at,
                    "availableAtMs": at + 600_000,
                    "abilityLevel": level,
                    "difficulty": "moderate",
                    "assistance": "independent",
                    "independentContribution": True,
                    "reviewStatus": "system_verified",
                }
            )
            truth.append({"participant": participant, "day": day, "effect": effect, "level": level})
    as_of = max(row["occurredAtMs"] for row in observations) + 700_000
    input_value = {
        "abilityCode": "thinking",
        "habitIndicator": "initiation",
        "observations": observations,
        "habit": habit,
        "split": {
            "trainFraction": 0.6,
            "windowDays": 3,
            "lagCandidatesDays": [0, 1, 2, 3, 5, 7],
            "innerTrainFraction": 0.7,
        },
        "ridgeStrength": 1.0,
        "minimumTrainTargets": 8,
    }
    payload = base_payload(f"job-lag-{seed}", "habit-ability-lag-v1", "lagged", as_of, seed, input_value)
    return payload, {"targets": len(observations), "habit": len(habit)}


def run_lagged() -> dict:
    rows = []
    for seed in [7, 17, 27]:
        payload, sizes = lagged_request(seed)
        result = run(payload, f"lag-{seed}")
        output = result.get("output", {})
        rows.append(
            {
                "seed": seed,
                "targets": sizes["targets"],
                "habitRows": sizes["habit"],
                "status": result["status"],
                "selectedLagDays": output.get("lagSelection", {}).get("selectedLagDays"),
                "baselineRmse": output.get("training", {}).get("baselineRmse"),
                "enhancedRmse": output.get("training", {}).get("enhancedRmse"),
                "improved": (
                    output.get("training", {}).get("enhancedRmse")
                    < output.get("training", {}).get("baselineRmse")
                ),
                "selectedLagIsTruth": output.get("lagSelection", {}).get("selectedLagDays") == 3,
            }
        )
    return {
        "experiment": "lagged habit->ability recovery",
        "mechanism": "ability_t depends on an initiation impulse five days earlier, which lags 3 and 5 both cover; the lower lag wins on a tie; noise sd 0.3",
        "trials": len(rows),
        "selectedTruth": sum(1 for row in rows if row["selectedLagIsTruth"]),
        "improved": sum(1 for row in rows if row["improved"]),
        "rows": rows,
        "note": "association-only; the synthetic mechanism is known, real data cannot establish causality",
    }


TRUE_WEIGHTS = np.array([0.5, 0.4, 0.1])


def fusion_request(seed: int) -> dict:
    rng = np.random.default_rng(seed)
    targets = []
    for day in range(300):
        candidates = []
        for candidate_id in ["model-a", "model-b", "uniform"]:
            if candidate_id == "uniform":
                probabilities = np.full(5, 0.2)
            else:
                probabilities = rng.dirichlet(np.full(5, 2.0))
            probabilities = np.maximum(probabilities, 1e-6)
            probabilities = probabilities / probabilities.sum()
            candidates.append(
                {
                    "candidateId": candidate_id,
                    "candidateVersion": "1",
                    "generatedAtMs": (day + 1) * DAY - 1,
                    "probabilities": probabilities.tolist(),
                }
            )
        mixture = sum(w * np.asarray(c["probabilities"]) for w, c in zip(TRUE_WEIGHTS, candidates))
        actual = int(rng.choice(5, p=mixture / mixture.sum()))
        targets.append(
            {
                "targetKey": f"t{day:02d}",
                "predictAtMs": (day + 1) * DAY - 1,
                "targetFromMs": (day + 1) * DAY,
                "targetThroughMs": (day + 1) * DAY,
                "scale": "ordinal_0_4",
                "actual": actual,
                "labelAvailableAtMs": (day + 1) * DAY,
                "candidates": candidates,
            }
        )
    as_of = 300 * DAY + 1
    input_value = {
        "targets": targets,
        "incumbentId": "uniform",
        "split": {"trainFraction": 0.5},
        "ridgeStrength": 0.01,
        "probabilityTolerance": 1e-6,
    }
    return base_payload(f"job-fuse-{seed}", "stacking-time-v1", "fusion", as_of, seed, input_value)


def run_fusion() -> dict:
    rows = []
    for seed in [5, 15, 25]:
        result = run(fusion_request(seed), f"fuse-{seed}")
        output = result.get("output", {})
        weights = {row["candidateId"]: row["weight"] for row in output.get("weights", [])}
        learned = np.array([weights.get("model-a", 0.0), weights.get("model-b", 0.0), weights.get("uniform", 0.0)])
        mae = float(np.abs(learned - TRUE_WEIGHTS).mean())
        rows.append(
            {
                "seed": seed,
                "status": result["status"],
                "trueWeights": TRUE_WEIGHTS.tolist(),
                "learnedWeights": learned.tolist(),
                "weightMae": mae,
                "learnedLogLoss": output.get("trainingMetrics", {}).get("learnedLogLoss"),
                "incumbentLogLoss": output.get("trainingMetrics", {}).get("incumbentLogLoss"),
                "improvedIncumbent": (
                    output.get("trainingMetrics", {}).get("learnedLogLoss")
                    < output.get("trainingMetrics", {}).get("incumbentLogLoss")
                ),
            }
        )
    return {
        "experiment": "fusion weight recovery",
        "trueWeights": TRUE_WEIGHTS.tolist(),
        "trials": len(rows),
        "meanWeightMae": float(np.mean([row["weightMae"] for row in rows])),
        "improvedIncumbent": sum(1 for row in rows if row["improvedIncumbent"]),
        "rows": rows,
        "note": "training-window fit only; future labels were generated from the same mixture",
    }


def run_utility() -> dict:
    input_value = {
        "states": [{"stateKey": "s0", "posterior": 0.5}, {"stateKey": "s1", "posterior": 0.5}],
        "questions": [
            {
                "questionKey": "separating",
                "answerKeys": ["yes", "no"],
                "answerProbabilities": [
                    {"stateKey": "s0", "probabilities": [0.98, 0.02]},
                    {"stateKey": "s1", "probabilities": [0.02, 0.98]},
                ],
                "burden": 0.1,
                "privacyCost": 0.1,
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
        "utility": {"informationWeight": 1.0, "burdenWeight": 0.2, "privacyWeight": 0.2},
        "minimumNetUtility": 0.1,
    }
    payload = base_payload("job-utility", "evidence-utility-v1", "utility", 1000, 99, input_value)
    payload["stage"] = "decide"
    result = run(payload, "utility")
    output = result.get("output", {})
    questions = {row["questionKey"]: row for row in output.get("questions", [])}
    separating = questions.get("separating", {})
    flat = questions.get("flat", {})
    return {
        "experiment": "utility entropy and refusal",
        "status": result["status"],
        "decision": output.get("decision"),
        "selectedQuestion": output.get("questionKey"),
        "separatingGainNats": separating.get("informationGainNats"),
        "flatGainNats": flat.get("informationGainNats"),
        "expectedSeparatingGainNats": 1.0 * (-(0.5 * math.log(0.5) + 0.5 * math.log(0.5))
                                             - (0.5 * (-(0.98 * math.log(0.98) + 0.02 * math.log(0.02)))
                                                + 0.5 * (-(0.98 * math.log(0.98) + 0.02 * math.log(0.02))))),
        "pass": output.get("decision") == "ask"
        and output.get("questionKey") == "separating"
        and abs(flat.get("informationGainNats", 1.0)) < 1e-12,
        "note": "uninformative questions are never forced; zero gain remains zero",
    }


def failure_cases() -> dict:
    # A duplicate target key is rejected before any numeric work.
    payload = fusion_request(1)
    payload["input"]["targets"][1]["targetKey"] = payload["input"]["targets"][0]["targetKey"]
    line = envelope("duplicate", payload)
    completed = subprocess.run([str(BINARY)], input=line + "\n", encoding="utf-8", capture_output=True, timeout=60)
    response = json.loads(completed.stdout)
    duplicate = {
        "exitCode": completed.returncode,
        "ok": response.get("ok"),
        "status": response.get("result", {}).get("status"),
        "reasonCodes": response.get("result", {}).get("reasonCodes"),
    }
    return {
        "experiment": "invalid input is refused, not coerced",
        "duplicateTarget": duplicate,
        "pass": duplicate["ok"] is True and duplicate["status"] == "INVALID",
    }


def main() -> int:
    if not BINARY.exists():
        raise SystemExit(f"missing release binary: {path_helper.engine_identity(ROOT)}")
    experiments = [
        run_volatility(),
        run_lagged(),
        run_fusion(),
        run_utility(),
        failure_cases(),
    ]
    report = {
        "binary": path_helper.engine_identity(ROOT),
        "binaryBytes": BINARY.stat().st_size,
        "experiments": experiments,
        "descriptiveOnly": True,
        "note": "synthetic mechanisms check recovery and refusal; they are not product-validity evidence",
    }
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "SYNTHETIC_RECOVERY.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    vol, lag, fuse, utility, failure = experiments
    lines = [
        "# 合成回收与失败案例（StepMark V3.1）",
        "",
        "由 `python -B packages/core/scripts/ai-native-research-experiments.py` 生成；",
        "每个实验生成已知机制的数据，向 release 二进制发送一次 `run` 请求并记录回收结果。",
        "这些是机制检查，不是产品效度证据。",
        "",
        "## q 波动回收（90 天，7 个候选）",
        "",
        f"- 精确回收：{vol['exactRecovered']}/{vol['trials']}；落在相邻候选：{vol['withinOneCandidate']}/{vol['trials']}。",
        "",
        "| 真实 q | 种子 | 选中 q | 精确 | 相邻 | 候选损失 | 基线损失 |",
        "|---:|---:|---:|---|---|---:|---:|",
    ]
    for row in vol["rows"]:
        lines.append(
            f"| {row['trueQ']} | {row['seed']} | {row['selectedQ']} | {'是' if row['exact'] else '否'} | "
            f"{'是' if row['exact'] or row['adjacent'] else '否'} | {row['candidateLoss']:.6f} | {row['baselineLoss']:.6f} |"
        )
    lines += [
        "",
        "## 滞后关联回收（真实滞后 3 天）",
        "",
        f"- 选中真实滞后：{lag['selectedTruth']}/{lag['trials']}；增强模型误差低于基线：{lag['improved']}/{lag['trials']}。",
        "",
        "| 种子 | 目标数 | 选中滞后 | 基线 RMSE | 增强 RMSE | 改善 |",
        "|---:|---:|---:|---:|---:|---|",
    ]
    for row in lag["rows"]:
        lines.append(
            f"| {row['seed']} | {row['targets']} | {row['selectedLagDays']} | {row['baselineRmse']:.6f} | "
            f"{row['enhancedRmse']:.6f} | {'是' if row['improved'] else '否'} |"
        )
    lines += [
        "",
        "## 融合权重回收（真实权重 0.5 / 0.4 / 0.1，训练前半段）",
        "",
        f"- 平均权重绝对误差：{fuse['meanWeightMae']:.4f}；学习权重优于 incumbent：{fuse['improvedIncumbent']}/{fuse['trials']}。",
        "",
        "| 种子 | 学习权重 | 权重 MAE | 学习损失 | Incumbent 损失 |",
        "|---:|---|---:|---:|---:|",
    ]
    for row in fuse["rows"]:
        weights = ", ".join(f"{value:.3f}" for value in row["learnedWeights"])
        lines.append(
            f"| {row['seed']} | {weights} | {row['weightMae']:.4f} | {row['learnedLogLoss']:.6f} | {row['incumbentLogLoss']:.6f} |"
        )
    lines += [
        "",
        "## 信息增益与拒绝",
        "",
        f"- 决策：{utility['decision']}（{utility['selectedQuestion']}）；分离问题增益 {utility['separatingGainNats']:.6f} nats，"
        f"无关问题增益 {utility['flatGainNats']}；通过：{'是' if utility['pass'] else '否'}。",
        "",
        "## 失败案例",
        "",
        f"- 重复目标键：status={failure['duplicateTarget']['status']}，reasonCodes={failure['duplicateTarget']['reasonCodes']}；通过：{'是' if failure['pass'] else '否'}。",
        "",
    ]
    (OUT / "SYNTHETIC_RECOVERY.md").write_text("\n".join(lines), encoding="utf-8")
    print(
        json.dumps(
            {
                "volatilityExact": f"{vol['exactRecovered']}/{vol['trials']}",
                "volatilityAdjacent": f"{vol['withinOneCandidate']}/{vol['trials']}",
                "lagSelectedTruth": f"{lag['selectedTruth']}/{lag['trials']}",
                "lagImproved": f"{lag['improved']}/{lag['trials']}",
                "fusionMeanWeightMae": fuse["meanWeightMae"],
                "utilityPass": utility["pass"],
                "failurePass": failure["pass"],
            },
            indent=2,
        )
    )
    return 0 if utility["pass"] and failure["pass"] else 1


if __name__ == "__main__":
    sys.exit(main())