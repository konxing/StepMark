use std::fs;
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use stepmark_research_engine::{handle_request_bytes, handle_request_value};

const RUN_FIXTURES: &[&str] = &[
    "volatility-select",
    "volatility-predict",
    "volatility-score",
    "volatility-missing-calibration",
    "volatility-future-original",
    "volatility-future-altered",
    "volatility-over-budget",
    "measurement",
    "dual-select",
    "dual-predict",
    "fusion-select",
    "fusion-score",
    "lagged-select",
    "lagged-score",
    "utility-decide",
    "utility-no-action",
    "utility-extraction",
    "invalid-duplicate-target",
    "invalid-fusion-misaligned",
    "invalid-scale-mismatch",
    "unknown-mode",
];

fn fixture_path(name: &str, expected: bool) -> PathBuf {
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../src/ai-native-research/fixtures");
    if expected {
        fixtures.join("expected").join(format!("{name}.response.json"))
    } else {
        fixtures.join(format!("{name}.json"))
    }
}

fn fixture_text(name: &str) -> String {
    fs::read_to_string(fixture_path(name, false)).expect("read request fixture")
}

fn expected(name: &str) -> Value {
    let text = fs::read_to_string(fixture_path(name, true)).expect("read response fixture");
    serde_json::from_str(&text).expect("parse response fixture")
}

fn assert_fixture_json_eq(actual: &Value, expected: &Value, context: &str) {
    match (actual, expected) {
        (Value::Object(actual), Value::Object(expected)) => {
            assert_eq!(actual.len(), expected.len(), "object length at {context}");
            for (key, expected_value) in expected {
                let actual_value = actual.get(key).unwrap_or_else(|| {
                    panic!("missing key {key} at {context}");
                });
                assert_fixture_json_eq(actual_value, expected_value, &format!("{context}.{key}"));
            }
        }
        (Value::Array(actual), Value::Array(expected)) => {
            assert_eq!(actual.len(), expected.len(), "array length at {context}");
            for (index, (actual, expected)) in actual.iter().zip(expected).enumerate() {
                assert_fixture_json_eq(actual, expected, &format!("{context}[{index}]"));
            }
        }
        (Value::Number(actual), Value::Number(expected)) => {
            assert_eq!(
                actual.as_f64(),
                expected.as_f64(),
                "number at {context}; JSON fixtures use JavaScript number equality"
            );
        }
        _ => assert_eq!(actual, expected, "value at {context}"),
    }
}

#[test]
fn library_value_and_bytes_preserve_every_existing_run_fixture() {
    for name in RUN_FIXTURES {
        let text = fixture_text(name);
        let mut request: Value = serde_json::from_str(&text).expect("parse request fixture");
        if *name == "lagged-score" {
            let select: Value = serde_json::from_str(&fixture_text("lagged-select"))
                .expect("parse lagged select fixture");
            let selected = handle_request_value(select);
            request["payload"]["input"]["locked"] =
                selected["result"]["output"]["locked"].clone();
        }
        let expected = expected(name);
        let request_bytes = serde_json::to_vec(&request).expect("serialize hydrated request");
        assert_fixture_json_eq(
            &handle_request_value(request),
            &expected,
            &format!("value entry point {name}"),
        );
        assert_fixture_json_eq(
            &handle_request_bytes(&request_bytes),
            &expected,
            &format!("bytes entry point {name}"),
        );
    }
}

#[test]
fn library_describe_retains_protocol_and_executable_models() {
    let request = json!({"protocolVersion": 1, "requestId": "lib-describe", "op": "describe"});
    let response = handle_request_value(request);
    assert_eq!(response["ok"], true);
    assert_eq!(response["protocolVersion"], 1);
    assert_eq!(response["result"]["schemaVersion"], 2);
    assert_eq!(response["result"]["engineVersion"], "0.1.0");
    assert_eq!(response["result"]["models"].as_array().unwrap().len(), 5);
    assert_eq!(response["result"]["adoptionAllowed"], false);
}

#[test]
fn describe_separates_pending_models_and_pending_runs_stay_unsupported() {
    let pending_codes = [
        "habit-hier-map-v1",
        "ability-context-v1",
        "learning-dual-v1",
        "intervention-rule-v1",
    ];
    let response = handle_request_value(
        json!({"protocolVersion": 1, "requestId": "pending-describe", "op": "describe"}),
    );
    assert_eq!(response["result"]["models"].as_array().unwrap().len(), 5);
    let pending = response["result"]["pendingModels"]
        .as_array()
        .expect("describe must expose separate pending metadata");
    assert_eq!(pending.len(), pending_codes.len());
    for (entry, code) in pending.iter().zip(pending_codes) {
        assert_eq!(entry["modelCode"], code);
        assert_eq!(entry["status"], "NOT_IMPLEMENTED");
        assert_eq!(entry["adoptionAllowed"], false);
    }
    for code in pending_codes {
        assert!(response["result"]["models"]
            .as_array()
            .unwrap()
            .iter()
            .all(|model| model["modelCode"] != code));
        let run = handle_request_value(json!({
            "protocolVersion": 1,
            "requestId": format!("pending-{code}"),
            "op": "run",
            "payload": {
                "schemaVersion": 2,
                "jobKey": "pending-test",
                "modelCode": code,
                "mode": "reserved",
                "stage": "select",
                "inputRevision": "rev-1",
                "asOfMs": 0,
                "seed": 1,
                "budget": {},
                "dataOrigin": "synthetic",
                "input": {}
            }
        }));
        assert_eq!(run["result"]["status"], "UNSUPPORTED");
        assert_eq!(run["result"]["reasonCodes"], json!(["MODEL_NOT_IMPLEMENTED"]));
        assert_eq!(run["result"]["output"]["implemented"], false);
        assert_eq!(run["result"]["adoptionAllowed"], false);
    }
}

#[test]
fn library_bytes_reject_invalid_utf8_json_and_empty_requests() {
    let invalid_utf8 = handle_request_bytes(&[0xff, 0xfe]);
    assert_eq!(invalid_utf8["ok"], false);
    assert_eq!(invalid_utf8["errorCode"], "INVALID_ENCODING");

    let invalid_json = handle_request_bytes(b"{not json");
    assert_eq!(invalid_json["ok"], false);
    assert_eq!(invalid_json["errorCode"], "INVALID_JSON");

    let empty = handle_request_bytes(b" \r\n\t");
    assert_eq!(empty["ok"], false);
    assert_eq!(empty["errorCode"], "PROTOCOL_INVALID");
}
