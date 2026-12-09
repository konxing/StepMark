#!/usr/bin/env python3
"""Reproduce the Amsterdam SRBAI comparison from a caller-provided XLSX.

Usage: python packages/core/scripts/compare-amsterdam-automaticity.py path/to/file.xlsx
Uses only the Python standard library. Reads no credentials, makes no network
requests, and prints only aggregate JSON; participant records are not exported.
"""

import argparse
import hashlib
import json
import math
import re
import statistics
import sys
import xml.etree.ElementTree as ET
import zipfile
from io import BytesIO
from pathlib import Path


EXPECTED_MD5 = "24f169af65a188968f2c38be112d374a"
EXPECTED_BYTES = 46769
HALF_LIFE_DAYS = 35
HORIZONS = ((14, (1, 7)), (21, (7, 14)), (28, (7, 14, 21)))
ITEMS = ("SRBAI_Q1", "SRBAI_Q2", "SRBAI_Q3", "SRBAI_Q4")
NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
RELATIONSHIP_ID = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id"


def read_scores(data):
    scores, summaries = {}, []
    with zipfile.ZipFile(BytesIO(data)) as workbook:
        shared = ET.fromstring(workbook.read("xl/sharedStrings.xml"))
        strings = [
            "".join(node.text or "" for node in item.findall(".//s:t", NS))
            for item in shared.findall("s:si", NS)
        ]
        relationships = ET.fromstring(workbook.read("xl/_rels/workbook.xml.rels"))
        targets = {item.attrib["Id"]: item.attrib["Target"] for item in relationships}
        book = ET.fromstring(workbook.read("xl/workbook.xml"))

        def cell_value(cell):
            value = cell.find("s:v", NS)
            value = value.text if value is not None else None
            if cell.get("t") == "s" and value is not None:
                return strings[int(value)]
            if cell.get("t") == "inlineStr":
                return "".join(node.text or "" for node in cell.findall(".//s:t", NS))
            return value

        def row_values(row):
            return {
                re.match(r"[A-Z]+", cell.attrib["r"]).group(): cell_value(cell)
                for cell in row.findall("s:c", NS)
            }

        for sheet in book.findall("s:sheets/s:sheet", NS):
            day = int(sheet.attrib["name"].removeprefix("Day"))
            target = targets[sheet.attrib[RELATIONSHIP_ID]]
            sheet_path = target.lstrip("/") if target.startswith("/") else "xl/" + target
            rows = ET.fromstring(workbook.read(sheet_path)).findall("s:sheetData/s:row", NS)
            headers = row_values(rows[0])
            if [headers.get(column) for column in "ABCDE"] != ["PPnr", *ITEMS]:
                raise ValueError(f"Unexpected headers in Day{day}")

            by_person, seen = {}, set()
            invalid_items = missing_ids = 0
            for row in rows[1:]:
                cells = row_values(row)
                person = (cells.get("A") or "").strip()
                if not person:
                    missing_ids += 1
                    continue
                if person in seen:
                    raise ValueError(f"Duplicate participant ID in Day{day}; refusing ambiguous pairing")
                seen.add(person)
                try:
                    items = [float(cells[column]) for column in "BCDE"]
                    if not all(math.isfinite(value) and 0 <= value <= 100 for value in items):
                        raise ValueError("Invalid item")
                except (KeyError, TypeError, ValueError):
                    invalid_items += 1
                    continue
                by_person[person] = statistics.mean(items)

            scores[day] = by_person
            summaries.append({
                "day": day,
                "rowsExcludingHeader": len(rows) - 1,
                "validParticipants": len(by_person),
                "invalidOrMissingItems": invalid_items,
                "missingParticipantId": missing_ids,
                "duplicateParticipantIds": 0,
            })
    return scores, sorted(summaries, key=lambda summary: summary["day"])


def compare(data):
    digest = hashlib.md5(data).hexdigest()
    if len(data) != EXPECTED_BYTES or digest != EXPECTED_MD5:
        raise ValueError("Input does not match Figshare file 41097377 (expected size and MD5)")
    scores, summaries = read_scores(data)
    comparisons, participant_sets = [], []
    for target, history in HORIZONS:
        paired = set.intersection(*(set(scores[day]) for day in (*history, target)))
        participant_sets.append(paired)
        weights = [2 ** ((day - max(history)) / HALF_LIFE_DAYS) for day in history]
        errors = {"lastObservation": [], "simpleMean": [], "weightedMean35": []}
        for person in sorted(paired):
            observed = [scores[day][person] for day in history]
            predictions = (
                observed[-1],
                statistics.mean(observed),
                sum(value * weight for value, weight in zip(observed, weights)) / sum(weights),
            )
            for name, prediction in zip(errors, predictions):
                errors[name].append(abs(prediction - scores[target][person]))
        comparisons.append({
            "targetDay": target,
            "historyDays": list(history),
            "pairedParticipants": len(paired),
            "mae": {name: statistics.mean(values) for name, values in errors.items()},
        })
    return {
        "schemaVersion": 1,
        "dataset": {
            "doi": "10.6084/m9.figshare.23309678.v4",
            "fileId": 41097377,
            "fileName": "AgingPills_WeeklyQ_SRBRAI_intention_motivation.xlsx",
            "bytes": len(data),
            "md5": digest,
        },
        "methodReference": {
            "doi": "10.3389/fpsyg.2023.1140366",
            "section": "2.3.2",
        },
        "method": {
            "participantId": "PPnr",
            "items": list(ITEMS),
            "score": "Mean of all four nonmissing, finite items in [0, 100]",
            "sample": "Complete participant pairs across the listed history days and target day",
            "halfLifeDays": HALF_LIFE_DAYS,
            "weightFormula": "2 ** ((day - latestObservedDay) / 35), normalized by weight sum",
            "metric": "Mean absolute error on the 0-100 SRBAI scale",
            "parametersFitted": False,
            "targetUsedForPrediction": False,
        },
        "byDay": summaries,
        "comparisons": comparisons,
        "participantOverlap": {
            "inAllThreeComparisons": len(set.intersection(*participant_sets)),
            "inAnyComparison": len(set.union(*participant_sets)),
        },
        "interpretationLimits": [
            "The comparison groups overlap and are not independent replications.",
            "Complete pairing differs from the paper's exclusions and interpolation for automaticity-over-time analyses.",
            "Day 1 asks about behavior so far; later administrations ask about the last week.",
            "SRBAI is self-report, not a formed-habit label or an independent ability assessment.",
            "These aggregate results do not calibrate StepMark's evidence-gap threshold or validate its full model.",
        ],
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("xlsx", type=Path, help="Local copy of Figshare file 41097377; never downloaded by this script")
    args = parser.parse_args()
    try:
        result = compare(args.xlsx.read_bytes())
    except (OSError, ValueError, KeyError, zipfile.BadZipFile, ET.ParseError) as error:
        print(f"Error: {error}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
