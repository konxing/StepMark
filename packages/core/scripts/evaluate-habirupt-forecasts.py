#!/usr/bin/env python3
"""Time-forward HABIRUPT 2026 validation. Only aggregate metrics leave this run."""

import csv
import io
import json
from collections import defaultdict
from pathlib import Path
import runpy
import subprocess

ROOT = Path(__file__).resolve().parents[3]
SOURCE = "SRBAI_TS_2025-18-08.csv"
MEASURES = ("SRBAI", "SRB_4")


def read_histories(text):
    timelines = {name: defaultdict(list) for name in MEASURES}
    rows = csv.DictReader(io.StringIO(text, newline=""))
    if not set(("id_users", "esm_day", *MEASURES)).issubset(rows.fieldnames or ()):
        raise ValueError("HABIRUPT_SCHEMA_MISMATCH")

    seen = set()
    for row in rows:
        participant, day = row["id_users"], int(row["esm_day"])
        key = (participant, day)
        if not participant.isdecimal() or not 0 <= day <= 84 or key in seen:
            raise ValueError("HABIRUPT_INVALID_STUDY_DAY")
        seen.add(key)
        for measure in MEASURES:
            if row[measure].strip() in ("", "NA", "NaN"):
                continue
            score = float(row[measure])
            if not 0 <= score <= 4 or (measure == "SRB_4" and not score.is_integer()):
                raise ValueError("HABIRUPT_INVALID_AUTOMATICITY")
            timelines[measure][participant].append({"day": day, "automaticity": 25 * score})

    participants = len({participant for participant, _ in seen})
    if len(seen) != 26605 or participants != 313:
        raise ValueError("HABIRUPT_ROW_COUNT_MISMATCH")

    return {
        measure: {
            "observed": sum(len(rows) for rows in by_person.values()),
            "histories": [
                sorted(rows, key=lambda row: row["day"])
                for rows in by_person.values()
                if len(rows) >= 10
            ],
        }
        for measure, by_person in timelines.items()
    }


def main():
    helpers = runpy.run_path(str(Path(__file__).with_name("inspect-osf-habirupt-2026.py")))
    entries = helpers["open_json"](helpers["API"])["data"]
    item = next(entry for entry in entries if entry["attributes"]["name"] == SOURCE)
    checksum, cap = helpers["FILES"][SOURCE]
    data = helpers["read_source"](item, checksum, cap)
    cohorts = read_histories(data.decode("utf-8-sig"))

    # Use the previously pinned Edgren calibration unchanged. The child process
    # receives anonymous score sequences via stdin, never a retained input file.
    evaluate = """
import {readFileSync} from "node:fs";
import {compareCohort} from "./packages/core/scripts/validate-adaptive-automaticity.mjs";
const frozen = JSON.parse(readFileSync(
  "docs/validation/evidence/automaticity-adaptive-holdout.json", "utf8"
)).training;
const cohorts = JSON.parse(readFileSync(0, "utf8"));
const metrics = Object.fromEntries(Object.entries(cohorts).map(([label, cohort]) =>
  [label, {observed: cohort.observed, ...compareCohort(cohort.histories, frozen)}]
));
process.stdout.write(JSON.stringify({config: frozen.config, tunedFixed: frozen.fixedWeight, metrics}));
"""
    child = subprocess.run(
        ["node", "--import", "tsx", "--input-type=module", "--eval", evaluate],
        cwd=ROOT,
        input=json.dumps(cohorts),
        encoding="utf8",
        stdout=subprocess.PIPE,
        check=True,
        timeout=60,
    )
    print(json.dumps({
        "study": "HABIRUPT 2026 randomized unhealthy-snacking reduction",
        "source": "https://osf.io/z7tby/",
        "file": SOURCE,
        "sha256": checksum,
        "possibleStudyDays": 26605,
        "assignedParticipants": 313,
        "scale": "0-100 converted; SRBAI composite and SRB_4 scored separately",
        **json.loads(child.stdout),
    }, indent=2))


if __name__ == "__main__":
    main()
