#!/usr/bin/env python3
"""B08X synthetic posterior tests against the real release engine.

Each case uses a fixed known posterior and answer likelihood, so the expected
information gain can be computed in closed form. The engine must ask only when
the posterior is supported, the question is consented and not cooling down,
and the net utility is positive. No production posterior service is implied.

  python -B packages/core/scripts/ai-native-research-phase3-b08x.py [--write]
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import math
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
_PATH_SPEC = importlib.util.spec_from_file_location(
    "research_path", Path(__file__).with_name("ai-native-research-path.py")
)
path_helper = importlib.util.module_from_spec(_PATH_SPEC)
_PATH_SPEC.loader.exec_module(path_helper)
BINARY = path_helper.engine_path(ROOT)
OUT = ROOT / "docs/validation/ai-native-v3/phase3/b08x_experiments.json"


def entropy(probabilities: list[float]) -> float:
    return -sum(value * math.log(value) for value in probabilities if value > 0.0)


def envelope(request_id: str, payload: dict) -> str:
    return json.dumps(
        {"protocolVersion": 1, "requestId": request_id, "op": "run", "payload": payload},
        separators=(",", ":"),
    )


def invoke(name: str, input_value: dict) -> dict:
    payload = {
        "schemaVersion": 2,
        "jobKey": f"b08x-{name}",
        "modelCode": "evidence-utility-v1",
        "mode": "utility",
        "stage": "decide",
        "inputRevision": "rev-1",
        "asOfMs": 1_000,
        "seed": 20261202,
        "budget": {
            "maxObservations": 1000,
            "maxCandidates": 16,
            "maxIterations": 1000,
            "maxThreads": 1,
        },
        "dataOrigin": "synthetic",
        "input": input_value,
    }
    completed = subprocess.run(
        [str(BINARY)],
        input=envelope(f"b08x-{name}", payload) + "\n",
        encoding="utf-8",
        capture_output=True,
        timeout=120,
    )
    if completed.returncode != 0:
        raise SystemExit(f"ENGINE_EXIT_{completed.returncode}: {completed.stderr[:500]}")
    return json.loads(completed.stdout)


def question(**overrides) -> dict:
    value = {
        "questionKey": "diagnostic",
        "answerKeys": ["yes", "no"],
        "answerProbabilities": [
            {"stateKey": "s0", "probabilities": [0.95, 0.05]},
            {"stateKey": "s1", "probabilities": [0.05, 0.95]},
        ],
        "burden": 0.0,
        "privacyCost": 0.0,
    }
    value.update(overrides)
    return value


def input_value(*, posterior=(0.5, 0.5), questions=None, **overrides) -> dict:
    value = {
        "states": [
            {"stateKey": "s0", "posterior": posterior[0]},
            {"stateKey": "s1", "posterior": posterior[1]},
        ],
        "questions": questions or [question()],
        "utility": {"informationWeight": 1.0, "burdenWeight": 0.0, "privacyWeight": 0.0},
        "posteriorSupported": True,
        "minimumNetUtility": 0.0,
        "probabilityTolerance": 1e-6,
    }
    value.update(overrides)
    return value


def output(response: dict) -> dict:
    assert response.get("ok") is True, json.dumps(response)[:500]
    result = response["result"]
    assert result["adoptionAllowed"] is False
    return result["output"]


def error_code(response: dict) -> str:
    if response.get("ok") is True:
        result = response["result"]
        assert result["status"] == "INVALID", json.dumps(response)[:500]
        return result["reasonCodes"][0]
    return response["errorCode"]


def main() -> int:
    if not BINARY.is_file():
        raise SystemExit(f"missing release binary: {path_helper.engine_identity(ROOT)}")

    prior = [0.5, 0.5]
    prior_entropy = entropy(prior)
    expected_posterior_entropy = 0.5 * entropy([0.95, 0.05]) + 0.5 * entropy([0.05, 0.95])
    expected_gain = prior_entropy - expected_posterior_entropy

    informative = output(invoke("informative", input_value()))
    assert informative["decision"] == "ask"
    assert informative["questionKey"] == "diagnostic"
    assert abs(informative["expectedInformationGainNats"] - expected_gain) < 1e-9
    assert informative["expectedInformationGainNats"] > 0.0
    row = informative["questions"][0]
    assert row["status"] == "ELIGIBLE"
    assert row["reason"] == "INFORMATIVE"
    assert abs(row["informationGainNats"] - expected_gain) < 1e-9
    assert abs(row["expectedPosteriorEntropyNats"] - expected_posterior_entropy) < 1e-9
    assert abs(prior_entropy - math.log(2.0)) < 1e-12

    no_info = output(
        invoke(
            "no-information",
            input_value(
                questions=[
                    question(
                        questionKey="irrelevant",
                        answerProbabilities=[
                            {"stateKey": "s0", "probabilities": [0.5, 0.5]},
                            {"stateKey": "s1", "probabilities": [0.5, 0.5]},
                        ],
                    )
                ]
            ),
        )
    )
    assert no_info["decision"] == "no_action"
    assert no_info["reasonCode"] == "NO_POSITIVE_NET_UTILITY"
    assert no_info["questions"][0]["reason"] == "UNINFORMATIVE"
    assert no_info["questions"][0]["informationGainNats"] <= 1e-12

    unsupported = output(
        invoke("unsupported", input_value(posteriorSupported=False))
    )
    assert unsupported["decision"] == "no_action"
    assert unsupported["reasonCode"] == "POSTERIOR_UNSUPPORTED"

    refused = output(invoke("refused", input_value(questions=[question(consent=False)])))
    assert refused["decision"] == "no_action"
    assert refused["questions"][0]["status"] == "REJECTED"
    assert refused["questions"][0]["reason"] == "NO_CONSENT"

    cooling = output(
        invoke("cooldown", input_value(questions=[question(cooldownActive=True)]))
    )
    assert cooling["decision"] == "no_action"
    assert cooling["questions"][0]["reason"] == "COOLDOWN_ACTIVE"

    private = output(
        invoke(
            "privacy-cost",
            input_value(
                questions=[question(privacyCost=100.0)],
                utility={"informationWeight": 1.0, "burdenWeight": 0.0, "privacyWeight": 1.0},
            ),
        )
    )
    assert private["decision"] == "no_action"
    assert private["reasonCode"] == "NO_POSITIVE_NET_UTILITY"
    assert private["questions"][0]["informationGainNats"] > 0.0

    wrong_posterior = invoke("wrong-posterior-scale", input_value(posterior=(0.6, 0.6)))
    assert error_code(wrong_posterior) == "INVALID_POSTERIOR"
    wrong_answers = invoke(
        "wrong-answer-scale",
        input_value(
            questions=[
                question(
                    answerProbabilities=[
                        {"stateKey": "s0", "probabilities": [0.9, 0.05]},
                        {"stateKey": "s1", "probabilities": [0.05, 0.95]},
                    ]
                )
            ]
        ),
    )
    assert error_code(wrong_answers) == "INVALID_QUESTION"
    duplicate_payload = input_value()
    duplicate_payload["states"] = [
        {"stateKey": "s0", "posterior": 0.5},
        {"stateKey": "s0", "posterior": 0.5},
    ]
    duplicate = invoke("duplicate-state", duplicate_payload)
    assert error_code(duplicate) == "DUPLICATE_STATE"
    unknown_field = invoke(
        "unknown-field",
        {**input_value(), "posteriorMean": 0.1},
    )
    assert error_code(unknown_field) == "UNKNOWN_FIELD"

    report = {
        "engine": path_helper.engine_identity(ROOT),
        "binaryBytes": BINARY.stat().st_size,
        "knownPosterior": {
            "states": prior,
            "priorEntropyNats": prior_entropy,
            "expectedPosteriorEntropyNats": expected_posterior_entropy,
            "expectedInformationGainNats": expected_gain,
        },
        "cases": {
            "informative": {
                "decision": informative["decision"],
                "gainNats": informative["expectedInformationGainNats"],
                "reason": row["reason"],
            },
            "noInformation": {
                "decision": no_info["decision"],
                "reasonCode": no_info["reasonCode"],
            },
            "posteriorUnsupported": {
                "decision": unsupported["decision"],
                "reasonCode": unsupported["reasonCode"],
            },
            "consentRefused": refused["questions"][0]["reason"],
            "cooldown": cooling["questions"][0]["reason"],
            "privacyCost": {
                "decision": private["decision"],
                "reasonCode": private["reasonCode"],
            },
            "wrongPosterior": error_code(wrong_posterior),
            "wrongAnswerScale": error_code(wrong_answers),
            "duplicateState": error_code(duplicate),
            "unknownField": error_code(unknown_field),
        },
        "sourceGate": {
            "implementedIn": "packages/core/src/ai-native-research/posterior.ts",
            "testedIn": "packages/core/test/ai-native-research-fixtures.test.ts",
            "doesNotEnableProduction": True,
        },
        "descriptiveOnly": True,
        "note": "synthetic known-posterior mechanism checks; not product-validity evidence",
    }
    print(json.dumps(report, ensure_ascii=False, indent=2))
    if "--write" in sys.argv:
        OUT.parent.mkdir(parents=True, exist_ok=True)
        OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())