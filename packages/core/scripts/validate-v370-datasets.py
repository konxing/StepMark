"""Run the V3.7.0 offline comparisons on pinned public data. Emit aggregates only."""

import argparse
import collections
import csv
import datetime as dt
import hashlib
import json
import math
import random
from pathlib import Path
from statistics import fmean

SOURCES = {
    "c1-arc-summary.csv": "cb5518264110e555340a6540041f612c20f1007bd5edbef8317a676316b1e21b",
    "c5-ifps.csv": "1f64e5483741e656ddc667b310799e9aec8a8c5dbb7e12f9af5c5a60fd146286",
    "c5-year1.tab": "9308b234e7b673b652658e3536759e504acaed0e9fe3580e03806301e5c8c09c",
    "Study2_dataset.csv": "f4e15e1ab550a1f58ba47c72277a9cf49776158c5831336b9e5b20438167421d",
    "Study2_Codebook.txt": "efeffe375b8961dbf2e7a62a6c13364bb875d9a210940cf961d3e05fc64839cc",
}
SEED = 3701204


def rows(root, name, delimiter=",", encoding="utf-8-sig"):
    with (root / name).open(encoding=encoding, newline="") as handle:
        yield from csv.DictReader(handle, delimiter=delimiter)


def verify_sources(root):
    files = {}
    for name, expected in SOURCES.items():
        path = root / name
        digest = hashlib.sha256()
        size = path.stat().st_size
        if size < 1 or size > 50_000_000:
            raise ValueError(f"Unexpected size for {name}")
        with path.open("rb") as handle:
            for block in iter(lambda: handle.read(1024 * 1024), b""):
                digest.update(block)
        if digest.hexdigest() != expected:
            raise ValueError(f"Hash mismatch for {name}")
        files[name] = {"bytes": size, "sha256": expected}
    return files


def clustered_ci(cluster_values, iterations=1000):
    stats = [(sum(values), len(values)) for _, values in sorted(cluster_values.items())]
    rng = random.Random(SEED)
    estimates = []
    for _ in range(iterations):
        sample = rng.choices(stats, k=len(stats))
        estimates.append(sum(total for total, _ in sample) / sum(count for _, count in sample))
    estimates.sort()
    return [estimates[int(iterations * .025)], estimates[int(iterations * .975) - 1]]


def fold(value):
    return hashlib.sha256(f"stepmark-v370-harc-v1:{value}".encode()).digest()[0] % 5


def arc_comparison(root):
    groups = collections.defaultdict(dict)
    participants, items = set(), set()
    counts = collections.Counter()
    for row in rows(root, "c1-arc-summary.csv"):
        counts["sourceRows"] += 1
        person, task = row["hashed_id"], row["task_name"]
        participants.add(person)
        items.add(task)
        if row["complete"] != "true" or row["solved"] not in {"true", "false"}:
            counts["incompleteAttempts"] += 1
            continue
        case = groups[person, task, row["exp_name"], row["joint_id_task"]]
        attempt = int(row["attempt_number"])
        solved = int(row["solved"] == "true")
        if attempt in case and case[attempt] != solved:
            raise ValueError("Conflicting recorded outcomes for an ARC attempt")
        case[attempt] = solved

    report = {}
    for name, in_split in (
        ("train", lambda p, q: fold(f"person:{p}") != 0 and fold(f"task:{q}") != 0),
        ("heldOutPeopleAndTasks", lambda p, q: fold(f"person:{p}") == 0 and fold(f"task:{q}") == 0),
    ):
        first, last = [], []
        change = collections.defaultdict(list)
        task_set = set()
        for (person, task, _experiment, _joint), observations in groups.items():
            if not in_split(person, task) or 1 not in observations or len(observations) < 2:
                continue
            first.append(observations[1])
            last.append(observations[max(observations)])
            change[person].append(last[-1] - first[-1])
            task_set.add(task)
        report[name] = {"pairedTasks": len(first), "participants": len(change), "distinctTaskFiles": len(task_set),
                        "firstSolved": fmean(first), "lastSolved": fmean(last),
                        "lastMinusFirstCI95": clustered_ci(change)}
    referenced = sum(1 in attempts and len(attempts) > 1 for attempts in groups.values())
    return {**counts, "sourceParticipants": len(participants), "sourceTaskFiles": len(items),
            "eligiblePairedTasks": referenced,
            "pairedTasksOutsideDisjointSplits": referenced - sum(part["pairedTasks"] for part in report.values()),
            "split": "first SHA256 byte modulo 5 by person and task; both zero is test, both nonzero train",
            "metric": "binary recorded solve result; completed attempts only, first and last among repeaters", **report}


def us_date(value):
    if value and value != "NA":
        return dt.datetime.strptime(value.split(maxsplit=1)[0], "%m/%d/%y").date()
    return None


def gjp_comparison(root):
    outcomes = {}
    counts = collections.Counter()
    # Preserve bytes in the unused free text. The join and dates are ASCII.
    for row in rows(root, "c5-ifps.csv", encoding="latin-1"):
        counts["sourceQuestions"] += 1
        if row["n_opts"] != "2" or row["q_status"] != "closed" or row["outcome"] not in {"a", "b"}:
            counts["questionsExcluded"] += 1
            continue
        opened, closed, suspended = map(us_date, (row["date_start"], row["date_closed"], row["date_suspend"]))
        if not opened or not closed:
            counts["questionsMissingDates"] += 1
            continue
        # Conservative fence: no forecast on the closing/suspension day.
        outcomes[row["ifp_id"]] = (opened, min(closed, suspended) if suspended else closed, closed, int(row["outcome"] == "a"))
    forecasts = {}
    for row in rows(root, "c5-year1.tab", encoding="latin-1"):
        counts["sourceOptionRows"] += 1
        meta = outcomes.get(row["ifp_id"])
        if not meta:
            counts["optionRowsOutsideBinaryClosed"] += 1
            continue
        try:
            submitted = dt.date.fromisoformat(row["fcast_date"])
            probability = float(row["value"])
        except ValueError:
            counts["invalidOptionRows"] += 1
            continue
        opened, fence, *_ = meta
        if submitted < opened or submitted >= fence:
            counts["optionRowsOutsideOpenInterval"] += 1
            continue
        if not 0 <= probability <= 1 or row["answer_option"] not in {"a", "b"} or not row["user_id"]:
            counts["invalidOptionRows"] += 1
            continue
        key = (row["ifp_id"], row["user_id"], row["forecast_id"])
        rank = (submitted, row["timestamp"], row["forecast_id"])
        first_seen, opts = forecasts.setdefault(key, (rank, {}))
        if first_seen != rank or (row["answer_option"] in opts and opts[row["answer_option"]] != probability):
            opts.clear()
            opts["invalid"] = 1
        opts[row["answer_option"]] = probability

    earliest = {}
    for (question, person, _submission), (rank, opts) in forecasts.items():
        if set(opts) != {"a", "b"} or abs(opts["a"] + opts["b"] - 1) > 1e-5:
            counts["invalidForecastVectors"] += 1
            continue
        key = (person, question)
        if key not in earliest or rank < earliest[key][0]:
            earliest[key] = (rank, opts["a"])
    counts["validPersonQuestionPairs"] = len(earliest)

    cutoff = dt.date(2012, 1, 1)
    training = {question for _, question in earliest if outcomes[question][2] < cutoff}
    base_rate = fmean(outcomes[q][3] for q in sorted(training))
    by_person = collections.defaultdict(list)
    for person, question in sorted(earliest):
        if question in training:
            by_person[person].append(outcomes[question][3])
    holdout = []
    for (person, question), ((submitted, _timestamp, _submission), probability) in sorted(earliest.items()):
        if outcomes[question][0] >= cutoff and submitted >= cutoff:
            known = by_person[person]
            person_prior = (sum(known) + 5 * base_rate) / (len(known) + 5)
            holdout.append((person, question, probability, person_prior, outcomes[question][3]))

    def performance(pairs):
        nll = []
        brier = []
        bins = collections.defaultdict(list)
        for prob, label in pairs:
            p_for_actual = prob if label else 1 - prob
            nll.append(-math.log(max(p_for_actual, 1e-12)))
            brier.append((prob - label) ** 2)
            bins[min(4, int(prob * 5))].append((prob, label))
        return {"brier": fmean(brier), "logLoss": fmean(nll), "calibrationBins": [
            {"bin": index, "n": len(group), "meanProbability": fmean(p for p, _ in group), "outcomeRate": fmean(y for _, y in group)}
            for index, group in sorted(bins.items())
        ]}

    changes = collections.defaultdict(list)
    for _person, question, probability, _personal, outcome in holdout:
        changes[question].append((probability - outcome) ** 2 - (base_rate - outcome) ** 2)
    return {**counts, "cutoff": cutoff.isoformat(), "trainingQuestions": len(training), "heldOutQuestions": len(changes),
            "heldOutParticipants": len({row[0] for row in holdout}), "heldOutPairs": len(holdout),
            "heldOutPeopleWithEarlierQuestion": len({p for p, _, _, _, _ in holdout if by_person[p]}),
            "split": "earliest visible forecast per person/question; train on questions closed before cut; test on questions opened on or after cut",
            "metrics": {
                "humanForecast": performance((p, y) for _, _, p, _, y in holdout),
                "half": performance((.5, y) for _, _, _, _, y in holdout),
                "historicalQuestionRate": performance((base_rate, y) for _, _, _, _, y in holdout),
                "shrunkPersonHistory": performance((p, y) for _, _, _, p, y in holdout)
            },
            "trainingRate": base_rate, "humanMinusHistoricalBrierQuestionClusterCI95": clustered_ci(changes)}


def sleep_comparison(root):
    matched = collections.defaultdict(dict)
    counts = collections.Counter()
    for row in rows(root, "Study2_dataset.csv", delimiter=";"):
        counts["sourceRows"] += 1
        if row["sleep"] not in {"5 hrs", "8 hrs"} or row["light"] not in {"100 lux", "500 lux"} or row["performance"] in {"", "NA"}:
            counts["excludedRows"] += 1
            continue
        performance = float(row["performance"])
        if not 0 <= performance <= 1:
            raise ValueError("Unexpected Sternberg performance scale")
        key = (row["subject"], row["light"])
        if row["sleep"] in matched[key]:
            raise ValueError("Repeated subject, light and sleep measurement")
        matched[key][row["sleep"]] = performance
    differences = collections.defaultdict(list)
    by_light = collections.defaultdict(list)
    for (person, light), observations in matched.items():
        if set(observations) == {"5 hrs", "8 hrs"}:
            delta = observations["5 hrs"] - observations["8 hrs"]
            differences[person].append(delta)
            by_light[light].append(delta)
    return {**counts, "sampleParticipants": len({person for person, _ in matched}), "unpairedSlots": len(matched) - sum(map(len, differences.values())),
            "pairedParticipants": len(differences), "pairedLightSessions": sum(map(len, differences.values())),
            "metric": "Sternberg proportion correct; randomized assigned sleep condition, five minus eight hours at matched light",
            "meanDifference": fmean(value for values in differences.values() for value in values),
            "byLight": {light: fmean(values) for light, values in sorted(by_light.items())},
            "participantClusterCI95": clustered_ci(differences)}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("local_data_dir", type=Path)
    root = parser.parse_args().local_data_dir
    csv.field_size_limit(500_000)
    print(json.dumps({"schemaVersion": 1, "bootstrapSeed": SEED, "apiCalls": 0, "files": verify_sources(root),
                      "hArc": arc_comparison(root), "gjp": gjp_comparison(root), "s1": sleep_comparison(root)}, indent=2))


if __name__ == "__main__":
    main()
