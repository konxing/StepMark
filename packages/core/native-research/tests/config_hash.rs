use std::fs;
use std::path::Path;

use serde_json::{json, Map, Value};
use stepmark_research_engine::{
    handle_request_bytes, handle_request_value, verify_config_hash,
};

const VOLATILITY_Q_HASH: &str =
    "d6059e56965b169603cb5d8170af54b84980b8ab6947fb2ab0f54e441b0729b9";
const DUAL_RATE_HASH: &str =
    "abfe41c6a54bb2436410d9e29bf8f5fd67935244290794bd2f4e5d1376452e0a";
const UNICODE_SAFE_INTEGER_HASH: &str =
    "de61dd900c3c59573bfa7997a1d0823c6607c3c38ed9138593ece36d2b98e249";
const FLOAT_ONE_HASH: &str =
    "944d44d6556f5ad278b55e80503707ae2c694818e0945880ddf5f607e420a8c7";
const INTEGER_ONE_HASH: &str =
    "2bfd14f43d17fc7cea24e0917a8879b4b2f880b8baeec1b9d90fbaad655e71bd";
const FUSION_INTEGRAL_WEIGHT_HASH: &str =
    "7b62b036a6891950989490051f8ab4085def0516d3a0df38624736814e319348";
const WRONG_HASH: &str =
    "0000000000000000000000000000000000000000000000000000000000000000";

fn request(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../src/ai-native-research/fixtures")
        .join(format!("{name}.json"));
    serde_json::from_str(&fs::read_to_string(path).expect("read fixture")).expect("parse fixture")
}

fn lock_with_hash(core: &Value, hash: &str) -> Map<String, Value> {
    let mut lock = core.as_object().expect("core object").clone();
    lock.insert("configHash".to_string(), json!(hash));
    lock
}

fn assert_model_hash_error(error: stepmark_research_engine::ModelError) {
    assert_eq!(error.status.as_str(), "INVALID");
    assert_eq!(error.error_code, Some("INVALID_LOCKED_CONFIG"));
    assert_eq!(error.reason_codes, vec!["CONFIG_HASH_MISMATCH"]);
}

fn assert_hash_mismatch(response: &Value, context: &str) {
    assert_eq!(response["ok"], true, "{context}: envelope transport failed");
    assert_eq!(response["result"]["status"], "INVALID", "{context}");
    assert_eq!(
        response["result"]["errorCode"], "INVALID_LOCKED_CONFIG",
        "{context}"
    );
    assert_eq!(
        response["result"]["reasonCodes"],
        json!(["CONFIG_HASH_MISMATCH"]),
        "{context}"
    );
    assert_eq!(response["result"]["adoptionAllowed"], false, "{context}");
}

#[test]
fn public_hash_helper_accepts_key_order_unicode_and_exact_integer_bounds() {
    let core = json!({
        "text": "值🙂",
        "safeMax": 9_007_199_254_740_991_i64,
        "safeMin": -9_007_199_254_740_991_i64,
        "outside": 9_007_199_254_740_992_i64
    });
    verify_config_hash(&lock_with_hash(&core, UNICODE_SAFE_INTEGER_HASH), &core)
        .expect("independently derived canonical hash");

    let mut reordered = Map::new();
    reordered.insert("outside".to_string(), core["outside"].clone());
    reordered.insert("text".to_string(), core["text"].clone());
    reordered.insert("safeMin".to_string(), core["safeMin"].clone());
    reordered.insert("safeMax".to_string(), core["safeMax"].clone());
    reordered.insert("configHash".to_string(), json!(UNICODE_SAFE_INTEGER_HASH));
    verify_config_hash(&reordered, &core).expect("object key order must not affect the hash");

    let mut changed = core.clone();
    changed["outside"] = json!(9_007_199_254_740_993_i64);
    assert_model_hash_error(
        verify_config_hash(&lock_with_hash(&changed, UNICODE_SAFE_INTEGER_HASH), &changed)
            .expect_err("integer values must not lose precision or collide"),
    );
}

#[test]
fn public_hash_helper_distinguishes_integer_one_from_float_one() {
    let float_core = json!({"n": 1.0});
    verify_config_hash(&lock_with_hash(&float_core, FLOAT_ONE_HASH), &float_core)
        .expect("float one hash");
    let integer_core = json!({"n": 1});
    verify_config_hash(
        &lock_with_hash(&integer_core, INTEGER_ONE_HASH),
        &integer_core,
    )
    .expect("integer one hash");
    assert_model_hash_error(
        verify_config_hash(&lock_with_hash(&integer_core, FLOAT_ONE_HASH), &integer_core)
            .expect_err("1 and 1.0 have different canonical identities"),
    );
}

#[test]
fn public_hash_helper_rejects_invalid_hashes_and_unknown_algorithms() {
    let core = json!({"n": 1});
    let mut missing = lock_with_hash(&core, INTEGER_ONE_HASH);
    missing.remove("configHash");
    verify_config_hash(&missing, &core).expect("legacy locked configs without a hash remain valid");

    let mut wrong_type = lock_with_hash(&core, INTEGER_ONE_HASH);
    wrong_type.insert("configHash".to_string(), json!(42));
    assert_model_hash_error(
        verify_config_hash(&wrong_type, &core).expect_err("configHash must be a string"),
    );

    let mut unknown = lock_with_hash(&core, INTEGER_ONE_HASH);
    unknown.insert("configHashAlgorithm".to_string(), json!("sha512"));
    let error = verify_config_hash(&unknown, &core).expect_err("unknown hash algorithm");
    assert_eq!(error.error_code, Some("INVALID_LOCKED_CONFIG"));
    assert_eq!(error.reason_codes, vec!["UNSUPPORTED_CONFIG_HASH_ALGORITHM"]);

    let mut supported = lock_with_hash(&core, INTEGER_ONE_HASH);
    supported.insert("configHashAlgorithm".to_string(), json!("sha256"));
    verify_config_hash(&supported, &core).expect("the existing SHA-256 algorithm is explicit");
}

#[test]
fn volatility_predict_rejects_stale_and_mutated_hashes() {
    let mut valid = request("volatility-predict");
    valid["payload"]["input"]["locked"]["configHash"] = json!(VOLATILITY_Q_HASH);
    assert_eq!(handle_request_value(valid.clone())["result"]["status"], "OK");

    let mut stale = valid.clone();
    stale["payload"]["input"]["locked"]["q"] = json!(0.04);
    assert_hash_mismatch(&handle_request_value(stale), "volatility stale q");

    let mut changed_hash = valid;
    changed_hash["payload"]["input"]["locked"]["configHash"] = json!(WRONG_HASH);
    assert_hash_mismatch(
        &handle_request_value(changed_hash),
        "volatility changed hash only",
    );
}

#[test]
fn dual_predict_rejects_stale_and_mutated_hashes() {
    let mut valid = request("dual-predict");
    valid["payload"]["input"]["locked"]["initiation"]["configHash"] = json!(DUAL_RATE_HASH);
    assert_eq!(handle_request_value(valid.clone())["result"]["status"], "OK");

    let mut stale = valid.clone();
    stale["payload"]["input"]["locked"]["initiation"]["rate"] = json!(0.04);
    assert_hash_mismatch(&handle_request_value(stale), "dual stale rate");

    let mut changed_hash = valid;
    changed_hash["payload"]["input"]["locked"]["initiation"]["configHash"] = json!(WRONG_HASH);
    assert_hash_mismatch(
        &handle_request_value(changed_hash),
        "dual changed hash only",
    );
}

#[test]
fn fusion_predict_and_score_reject_stale_and_mutated_hashes() {
    let selected = handle_request_value(request("fusion-select"));
    let locked = selected["result"]["output"]["locked"].clone();
    assert!(locked["configHash"].is_string());

    for stage in ["predict", "score"] {
        let mut valid = request("fusion-score");
        valid["payload"]["stage"] = json!(stage);
        valid["payload"]["input"]["locked"] = locked.clone();
        if stage == "predict" {
            for target in valid["payload"]["input"]["targets"]
                .as_array_mut()
                .expect("targets")
            {
                let object = target.as_object_mut().expect("target object");
                object.remove("actual");
                object.remove("labelAvailableAtMs");
            }
        }
        assert_eq!(
            handle_request_value(valid.clone())["result"]["status"],
            "OK",
            "fusion {stage} valid lock"
        );

        let mut stale = valid.clone();
        stale["payload"]["input"]["locked"]["ridgeStrength"] = json!(0.02);
        assert_hash_mismatch(&handle_request_value(stale), &format!("fusion {stage} stale"));

        let mut changed_hash = valid;
        changed_hash["payload"]["input"]["locked"]["configHash"] = json!(WRONG_HASH);
        assert_hash_mismatch(
            &handle_request_value(changed_hash),
            &format!("fusion {stage} changed hash only"),
        );
    }
}

#[test]
fn lagged_score_rejects_stale_and_mutated_hashes() {
    let selected = handle_request_value(request("lagged-select"));
    let locked = selected["result"]["output"]["locked"].clone();
    assert!(locked["configHash"].is_string());

    let mut valid = request("lagged-score");
    valid["payload"]["input"]["locked"] = locked;
    assert_eq!(handle_request_value(valid.clone())["result"]["status"], "OK");

    let mut stale = valid.clone();
    stale["payload"]["input"]["locked"]["lagDays"] = json!(2);
    assert_hash_mismatch(&handle_request_value(stale), "lagged stale lag");

    let mut changed_hash = valid;
    changed_hash["payload"]["input"]["locked"]["configHash"] = json!(WRONG_HASH);
    assert_hash_mismatch(
        &handle_request_value(changed_hash),
        "lagged changed hash only",
    );
}

fn javascript_integral_number_roundtrip(value: &Value) -> Value {
    match value {
        Value::Number(number) => {
            let float = number.as_f64().expect("fixture number");
            if number.as_i64().is_none()
                && number.as_u64().is_none()
                && float.fract() == 0.0
                && float >= i64::MIN as f64
                && float <= i64::MAX as f64
            {
                json!(float as i64)
            } else {
                value.clone()
            }
        }
        Value::Array(items) => Value::Array(items.iter().map(javascript_integral_number_roundtrip).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, value)| (key.clone(), javascript_integral_number_roundtrip(value)))
                .collect(),
        ),
        _ => value.clone(),
    }
}

#[test]
fn selected_lagged_lock_survives_a_typescript_json_roundtrip() {
    let selected = handle_request_value(request("lagged-select"));
    let locked = javascript_integral_number_roundtrip(&selected["result"]["output"]["locked"]);
    let mut score = request("lagged-score");
    score["payload"]["input"]["locked"] = locked;
    assert_eq!(handle_request_value(score)["result"]["status"], "OK");
}

#[test]
fn fusion_integral_weights_match_the_select_numeric_identity() {
    let mut score = request("fusion-score");
    score["payload"]["input"]["locked"]["weights"] = json!([1, 0]);
    score["payload"]["input"]["locked"]["configHash"] = json!(FUSION_INTEGRAL_WEIGHT_HASH);
    assert_eq!(handle_request_value(score)["result"]["status"], "OK");
}

#[test]
fn non_finite_locked_numbers_are_rejected_as_json() {
    let request_text = fs::read_to_string(
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../src/ai-native-research/fixtures/volatility-predict.json"),
    )
    .expect("read fixture");
    for invalid in ["NaN", "1e999"] {
        let text = request_text.replace("\"q\":0.02", &format!("\"q\":{invalid}"));
        let response = handle_request_bytes(text.as_bytes());
        assert_eq!(response["ok"], false);
        assert_eq!(response["errorCode"], "INVALID_JSON", "input {invalid}");
    }
}
