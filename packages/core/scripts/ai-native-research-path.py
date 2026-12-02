#!/usr/bin/env python3
"""Thin, cwd-independent path helper for the research fixtures and engine.

Every path is derived from this file's resolved location; the only external
override is STEPMARK_RESEARCH_ENGINE, which is intentionally explicit.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path


def repo_root() -> Path:
    return Path(__file__).resolve().parents[3]


def fixture_dir(root: Path | None = None) -> Path:
    return (root or repo_root()) / "packages/core/src/ai-native-research/fixtures"


def expected_dir(root: Path | None = None) -> Path:
    return fixture_dir(root) / "expected"


def engine_path(root: Path | None = None) -> Path:
    base = root or repo_root()
    override = os.environ.get("STEPMARK_RESEARCH_ENGINE")
    if override:
        candidate = Path(override).expanduser()
        return (candidate if candidate.is_absolute() else base / candidate).resolve()
    suffix = ".exe" if sys.platform == "win32" else ""
    return base / "packages/core/native-research/target/release" / f"stepmark-research-engine{suffix}"


def engine_identity(root: Path | None = None) -> str:
    base = (root or repo_root()).resolve()
    path = engine_path(base)
    try:
        return path.relative_to(base).as_posix()
    except ValueError:
        pass
    if not path.is_file():
        return "external:missing"
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    return f"external:sha256:{digest}"


def describe(require_engine: bool) -> dict[str, object]:
    root = repo_root()
    report = {
        "repoRoot": str(root),
        "fixtures": str(fixture_dir(root)),
        "expected": str(expected_dir(root)),
        "engineIdentity": engine_identity(root),
        "engineOverridden": bool(os.environ.get("STEPMARK_RESEARCH_ENGINE")),
        "fixturesExist": fixture_dir(root).is_dir(),
        "expectedExist": expected_dir(root).is_dir(),
        "engineExists": engine_path(root).is_file(),
    }
    report["ok"] = bool(report["fixturesExist"] and report["expectedExist"] and (report["engineExists"] or not require_engine))
    return report


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--require-engine", action="store_true")
    args = parser.parse_args()
    report = describe(args.require_engine)
    print(json.dumps(report, indent=2, ensure_ascii=False))
    if not report["ok"]:
        raise SystemExit(1)


if __name__ == "__main__":
    main()