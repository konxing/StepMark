#!/usr/bin/env python3
"""B01 dataset inventory for the StepMark V3.1 research models.

This script never downloads or redistributes raw data. It reads the rerun
aggregates produced by the existing pinned scripts, verifies them against the
recorded historical aggregates, checks the LEARNING BRAIN fixture structure,
and writes an inventory that separates the historical report, the actual rerun
and the data that could not be obtained.

Run after:
  node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>
  python -B packages/core/scripts/evaluate-habirupt-forecasts.py

Usage:
  python -B packages/core/scripts/ai-native-research-dataset-inventory.py
"""

from __future__ import annotations

import csv
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
OUT = ROOT / "docs/validation/ai-native-v3"
RERUNS = OUT / "reruns"
EVIDENCE = ROOT / "docs/validation/evidence"
LEARNING_BRAIN = ROOT / "docs/research/datasets/longitudinal-habit-ability/learning-brain-nback.csv"
LEARNING_BRAIN_MANIFEST = ROOT / "docs/research/datasets/longitudinal-habit-ability/learning-brain-manifest.json"

EDGREN_SHA = "a18c12c2d4208e6d5aa43f0e7f32617bfe92efffdb3016b1cbfa3f091fb36808"
FIORELLA_SHA = "4eb4b87fd50390fe095f4119add927ec7fe8195b5e05b091a30123058cbe4e09"
HABIRUPT_SHA = "622c0f673ac2d260fd3b582a5921ab1f6d3ca3b10fa2b5869d38af6edcdc7543"


def load(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def digest(value: object) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()


def check(condition: bool, message: str) -> None:
    if not condition:
        raise SystemExit(f"INVENTORY_CHECK_FAILED: {message}")


def learning_brain_summary() -> dict:
    with LEARNING_BRAIN.open(encoding="utf-8-sig", newline="") as handle:
        rows = list(csv.DictReader(handle))
    participants = sorted({row["participant"] for row in rows})
    sessions = sorted({int(row["session"]) for row in rows})
    n_back = sorted({int(row["n_back"]) for row in rows})
    trials = sum(
        int(row["hit"])
        + int(row["miss"])
        + int(row["correct_rejection"])
        + int(row["false_alarm"])
        + int(row["unknown"])
        for row in rows
    )
    check(len(rows) == 81, "LEARNING BRAIN must expose 81 rows")
    check(len(participants) == 9, "LEARNING BRAIN must expose 9 participants")
    check(sessions == [0, 4, 5], "LEARNING BRAIN sessions must be 0/4/5")
    check(n_back == [1, 2, 3], "LEARNING BRAIN n_back must be 1/2/3")
    check(trials == 4050, "LEARNING BRAIN trial count must be 4050")
    manifest = load(LEARNING_BRAIN_MANIFEST)
    return {
        "file": str(LEARNING_BRAIN.relative_to(ROOT)).replace("\\", "/"),
        "sha256": hashlib.sha256(LEARNING_BRAIN.read_bytes()).hexdigest(),
        "rows": len(rows),
        "participants": len(participants),
        "groups": sorted({row["group"] for row in rows}),
        "sessions": sessions,
        "nBack": n_back,
        "trials": trials,
        "fields": list(rows[0].keys()),
        "manifestParticipants": len(manifest.get("participants", [])),
    }


def main() -> None:
    adaptive = load(RERUNS / "adaptive-automaticity.json")
    adaptive_history = load(EVIDENCE / "automaticity-adaptive-holdout.json")
    habirupt = load(RERUNS / "habirupt.json")
    habirupt_history = load(EVIDENCE / "habirupt-2026-forecast.json")
    edgren_prequential = load(EVIDENCE / "edgren-prequential.json")

    check(adaptive == adaptive_history, "adaptive rerun differs from the recorded aggregate")
    check(habirupt == habirupt_history, "HABIRUPT rerun differs from the recorded aggregate")
    check(adaptive["training"]["edgrenSha256"] == EDGREN_SHA, "Edgren hash mismatch")
    check(adaptive["fiorella"]["archiveSha256"] == FIORELLA_SHA, "Fiorella hash mismatch")
    check(habirupt["sha256"] == HABIRUPT_SHA, "HABIRUPT hash mismatch")
    check(adaptive["training"]["participants"] == 136, "Edgren training participants changed")
    check(adaptive["edgrenHoldout"]["participants"] == 55, "Edgren holdout participants changed")
    check(len(adaptive["fiorella"]["groups"]) == 3, "Fiorella group count changed")

    learning_brain = learning_brain_summary()

    fiorella_rows = [
        {
            "measure": group["measure"],
            "participants": group["participants"],
            "heldOutRatings": group["heldOutRatings"],
            "fixedRmse": group["comparisons"]["fixed"]["baselineRmse"],
            "candidateRmse": group["comparisons"]["fixed"]["candidateRmse"],
            "improvement": group["comparisons"]["fixed"]["improvement"],
            "ci95": [group["comparisons"]["fixed"]["ci95"]["low"], group["comparisons"]["fixed"]["ci95"]["high"]],
        }
        for group in adaptive["fiorella"]["groups"]
    ]
    edgren_comparisons = {
        name: {
            "improvement": row["improvement"],
            "ci95": [row["ci95"]["low"], row["ci95"]["high"]],
        }
        for name, row in adaptive["edgrenHoldout"]["comparisons"].items()
    }
    habirupt_comparisons = {
        measure: {
            "observed": value["observed"],
            "participants": value["participants"],
            "heldOutRatings": value["heldOutRatings"],
            "improvement": value["comparisons"]["fixed"]["improvement"],
            "ci95": [
                value["comparisons"]["fixed"]["ci95"]["low"],
                value["comparisons"]["fixed"]["ci95"]["high"],
            ],
        }
        for measure, value in habirupt["metrics"].items()
    }

    inventory = {
        "generatedFor": "StepMark V3.1 B01 dataset inventory",
        "rerunEnvironment": {
            "edgren": "SRBAI_TS_141223.csv extracted from sngu4-osfstorage-archive.zip (sha256 b277ddb901f5f1f42f70aa80d47f93384d4cc7eec079a5cad27e05a87fda1be2)",
            "fiorella": "OSF_review_package.zip extracted from zty5s-osfstorage-archive.zip (sha256 67aee11d3c407e4534c3139331f23d1f923815a2ba142d049bf6bb0d4b304886)",
            "habirupt": "downloaded by evaluate-habirupt-forecasts.py at its pinned sha256",
            "network": "HABIRUPT required OSF access; Edgren/Fiorella reruns are local-file only",
        },
        "datasets": [
            {
                "name": "Edgren et al. SRBAI time series",
                "source": "https://osf.io/sngu4/",
                "doi": "10.1111/aphw.12612",
                "access": "public OSF download",
                "file": "SRBAI_TS_141223.csv",
                "fileSha256": EDGREN_SHA,
                "fileLevelLicense": "not stated in the downloaded archive; public OSF project, redistribution not confirmed",
                "licenseVerified": False,
                "participants": 191,
                "observedRatings": edgren_prequential["observed"],
                "missingRatings": edgren_prequential["missing"],
                "coverage": edgren_prequential["observed"]
                / (edgren_prequential["observed"] + edgren_prequential["missing"]),
                "perParticipantObservedDays": edgren_prequential["observed"] / 191,
                "trainingParticipants": adaptive["training"]["participants"],
                "holdoutParticipants": adaptive["edgrenHoldout"]["participants"],
                "heldOutRatings": adaptive["edgrenHoldout"]["heldOutRatings"],
                "scale": "0-100 SRBAI composite",
                "availability": "row timestamps; scored before consuming the next observed value",
                "missing": "unobserved days are not imputed as zero; next-observed endpoint",
                "historicalReport": "docs/validation/evidence/automaticity-adaptive-holdout.json",
                "rerunArtifact": "docs/validation/ai-native-v3/reruns/adaptive-automaticity.json",
                "rerunCommand": "node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>",
                "historicalVsRerun": "exact JSON equality",
                "holdoutComparisons": edgren_comparisons,
            },
            {
                "name": "Fiorella et al. automaticity diary",
                "source": "https://osf.io/zty5s/",
                "doi": "10.1007/s10648-026-10235-3",
                "access": "public OSF download",
                "file": "OSF_review_package_revision2_FINAL/model_outputs/manuscript_mixed_models/automaticity_growth_model.csv",
                "fileSha256": FIORELLA_SHA,
                "fileLevelLicense": "not stated in the downloaded archive; public OSF project, redistribution not confirmed",
                "licenseVerified": False,
                "osfRevision": adaptive["fiorella"]["osfRevision"],
                "observedRatings": None,
                "missingRatings": None,
                "coverage": None,
                "coverageNote": "the pinned aggregate exposes held-out ratings but not the raw missing/observed counts",
                "groups": fiorella_rows,
                "scale": "0-100 diary ratings; four-item mean, decide/perform mean and decide single item scored separately",
                "availability": "semester and person ordering; no clock timestamps",
                "missing": "within-person first 70% fits, remaining ratings held out",
                "historicalReport": "docs/validation/evidence/automaticity-adaptive-holdout.json",
                "rerunArtifact": "docs/validation/ai-native-v3/reruns/adaptive-automaticity.json",
                "rerunCommand": "node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>",
                "historicalVsRerun": "exact JSON equality",
            },
            {
                "name": "HABIRUPT 2026 unhealthy-snacking reduction",
                "source": "https://osf.io/z7tby/",
                "access": "public OSF download through the existing script",
                "file": "SRBAI_TS_2025-18-08.csv",
                "fileSha256": HABIRUPT_SHA,
                "fileLevelLicense": "not verified in this run; public OSF project",
                "licenseVerified": False,
                "possibleStudyDays": habirupt["possibleStudyDays"],
                "assignedParticipants": habirupt["assignedParticipants"],
                "observedRatings": habirupt["metrics"]["SRBAI"]["observed"],
                "missingRatings": habirupt["possibleStudyDays"] - habirupt["metrics"]["SRBAI"]["observed"],
                "coverage": habirupt["metrics"]["SRBAI"]["observed"] / habirupt["possibleStudyDays"],
                "perParticipantObservedDays": habirupt["metrics"]["SRBAI"]["observed"]
                / habirupt["metrics"]["SRBAI"]["participants"],
                "scale": habirupt["scale"],
                "availability": "daily rows with study day; randomized groups",
                "missing": "possible study days minus observed ratings retained as missing",
                "historicalReport": "docs/validation/evidence/habirupt-2026-forecast.json",
                "rerunArtifact": "docs/validation/ai-native-v3/reruns/habirupt.json",
                "rerunCommand": "python -B packages/core/scripts/evaluate-habirupt-forecasts.py",
                "historicalVsRerun": "exact JSON equality",
                "metrics": habirupt_comparisons,
            },
            {
                "name": "LEARNING BRAIN N-back repeated measurement fixture",
                "source": "https://doi.org/10.18112/openneuro.ds007022.v1.1.0",
                "access": "public OpenNeuro, CC0 per dataset_description.json (recorded in the fixture manifest)",
                "file": learning_brain["file"],
                "fileSha256": learning_brain["sha256"],
                "fileLevelLicense": "CC0 (OpenNeuro ds007022 v1.1.0), as recorded in the fixture manifest",
                "licenseVerified": True,
                "participants": learning_brain["participants"],
                "rows": learning_brain["rows"],
                "groups": learning_brain["groups"],
                "sessions": learning_brain["sessions"],
                "nBack": learning_brain["nBack"],
                "trials": learning_brain["trials"],
                "perParticipantRows": learning_brain["rows"] / learning_brain["participants"],
                "fields": learning_brain["fields"],
                "manifestParticipants": learning_brain["manifestParticipants"],
                "scale": "counts of hit/miss/correct rejection/false alarm/unknown; misses and false alarms scored separately",
                "availability": "session 0/4/5 only; no calendar dates",
                "missing": "unknown retained and not scored as an error",
                "historicalReport": "docs/research/datasets/longitudinal-habit-ability/README.md",
                "rerunArtifact": "docs/validation/ai-native-v3/reruns/learning-brain.json",
                "rerunCommand": "python -B packages/core/scripts/check-learning-brain-fixture.py",
                "historicalVsRerun": "structure check reproduces 81 rows / 4050 trials",
                "usableFor": "repeated-measurement parsing and arithmetic; no person-level daily habit dose, so not usable for B10",
            },
        ],
        "unavailable": [
            {
                "item": "File-level redistribution licenses for Edgren, Fiorella and HABIRUPT",
                "status": "unavailable",
                "detail": "the downloaded archives do not state a license; public access is not a redistribution grant, so raw files stay outside the repository and outside external uploads",
            },
            {
                "item": "Person-level daily habit or practice dose in Fiorella / LEARNING BRAIN",
                "status": "unavailable",
                "detail": "Fiorella has diary ratings without habit cues; LEARNING BRAIN has three sessions and no habit or practice dose, so neither can test B10",
            },
            {
                "item": "HABIRUPT daily habit dose and independent ability outcome",
                "status": "unavailable",
                "detail": "HABIRUPT provides SRBAI self-report series only; no independent task-verified ability outcome, so B10 cannot be estimated from it",
            },
            {
                "item": "HabitWalk (osf.io/58pbr) and Van de Vijver Figshare v4 raw files",
                "status": "unavailable",
                "detail": "not obtained in this run; no hash or file-level license check was possible",
            },
        ],
        "checks": {
            "adaptiveHistoricalEqualsRerun": True,
            "habiruptHistoricalEqualsRerun": True,
            "adaptiveAggregateSha256": digest(adaptive),
            "habiruptAggregateSha256": digest(habirupt),
        },
    }

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "DATASET_INVENTORY.json").write_text(
        json.dumps(inventory, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
    )

    lines = [
        "# B01 数据清单与复跑（StepMark V3.1）",
        "",
        "本文件由 `python -B packages/core/scripts/ai-native-research-dataset-inventory.py` 生成。",
        "原始数据不进入仓库；脚本只读取既有复跑聚合，并与记录的历史聚合逐字段比较。",
        "",
        "## 历史报告 / 实际复跑 / 无法获取",
        "",
        "| 数据 | 历史报告 | 实际复跑 | 结论 |",
        "|---|---|---|---|",
        "| Edgren SRBAI | `docs/validation/evidence/automaticity-adaptive-holdout.json`（136 人训练 / 55 人留出） | `reruns/adaptive-automaticity.json`，SHA-256 输入一致 | 聚合 JSON 完全相等；复跑成功 |",
        "| Fiorella 自动性日记 | 同上（175 人，三组分列） | 同上，内层 ZIP SHA-256 `4eb4b87f…` 一致 | 聚合 JSON 完全相等；复跑成功 |",
        "| HABIRUPT 2026 | `docs/validation/evidence/habirupt-2026-forecast.json` | `reruns/habirupt.json`，文件 SHA-256 `622c0f67…` 一致 | 聚合 JSON 完全相等；复跑成功 |",
        "| LEARNING BRAIN N-back | 数据集 README（9 人、81 行） | `reruns/learning-brain.json`：81 行、4050 试次 | 结构与计数复现 |",
        "| 文件级许可 | — | — | **无法核实**：三个公开档案均未写明再分发许可，原文件不复制入库 |",
        "| 覆盖率/缺失 | Edgren 观测量 11767 / 缺失 4723（覆盖 71.4%）；HABIRUPT 13922 / 26605 个可能研究日（52.3%） | 复跑 JSON 保留这些字段 | Fiorella 的固定聚合没有原始缺失计数；LEARNING BRAIN 只有三个时点 |",
        "| 同人逐日习惯/练习剂量 | — | — | **无法获取**：Fiorella、LEARNING BRAIN、HABIRUPT 均无此字段；B10 只能使用 StepMark 自有的带日期习惯证据 |",
        "| HabitWalk、Van de Vijver v4 原始文件 | — | — | **本次未取得**，未做哈希与许可核查 |",
        "",
        "## Edgren 留出比较（固定平滑减候选，0–100 尺度，参与者配对重采样）",
        "",
        "| 比较 | 改进 | 95% 区间 |",
        "|---|---:|---:|",
    ]
    for name, row in edgren_comparisons.items():
        lines.append(
            f"| {name} | {row['improvement']:.6f} | [{row['ci95'][0]:.6f}, {row['ci95'][1]:.6f}] |"
        )
    lines += [
        "",
        "## Fiorella 三组（固定平滑减候选）",
        "",
        "| 测量 | 人数 | 留出评分 | 固定 RMSE | 候选 RMSE | 改进 | 95% 区间 |",
        "|---|---:|---:|---:|---:|---:|---:|",
    ]
    for row in fiorella_rows:
        lines.append(
            f"| {row['measure']} | {row['participants']} | {row['heldOutRatings']} | "
            f"{row['fixedRmse']:.6f} | {row['candidateRmse']:.6f} | {row['improvement']:.6f} | "
            f"[{row['ci95'][0]:.6f}, {row['ci95'][1]:.6f}] |"
        )
    lines += [
        "",
        "## HABIRUPT（SRBAI 与 SRB_4 分开评分）",
        "",
        "| 量表 | 观测量 | 人数 | 留出评分 | 改进 | 95% 区间 |",
        "|---|---:|---:|---:|---:|---:|",
    ]
    for name, row in habirupt_comparisons.items():
        lines.append(
            f"| {name} | {row['observed']} | {row['participants']} | {row['heldOutRatings']} | "
            f"{row['improvement']:.6f} | [{row['ci95'][0]:.6f}, {row['ci95'][1]:.6f}] |"
        )
    lines += [
        "",
        "## 复跑命令",
        "",
        "```bash",
        "node --import tsx packages/core/scripts/validate-adaptive-automaticity.mjs <Edgren CSV> <Fiorella ZIP>",
        "python -B packages/core/scripts/evaluate-habirupt-forecasts.py",
        "python -B packages/core/scripts/check-learning-brain-fixture.py",
        "python -B packages/core/scripts/ai-native-research-dataset-inventory.py",
        "```",
        "",
        "复跑环境：Windows（win32 x64）、Node.js v24.22.1、Python 3.12、NumPy 2.5.5、SciPy 1.18.1。",
        "Edgren 与 Fiorella 只使用本地固定哈希文件；HABIRUPT 脚本按既有方式从 OSF 读取固定哈希文件。",
        "",
    ]
    (OUT / "DATASET_INVENTORY.md").write_text("\n".join(lines), encoding="utf-8")

    print(
        json.dumps(
            {
                "adaptiveEqual": True,
                "habiruptEqual": True,
                "learningBrain": {
                    "rows": learning_brain["rows"],
                    "participants": learning_brain["participants"],
                    "trials": learning_brain["trials"],
                "perParticipantRows": learning_brain["rows"] / learning_brain["participants"],
                },
                "written": ["DATASET_INVENTORY.json", "DATASET_INVENTORY.md"],
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    sys.exit(main())