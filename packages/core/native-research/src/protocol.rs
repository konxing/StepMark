use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

pub const PROTOCOL_VERSION: i64 = 1;
pub const SCHEMA_VERSION: i64 = 2;
pub const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_REQUEST_ID_CHARS: usize = 128;

#[derive(Debug, Clone)]
pub struct ProtoError {
    pub error_code: &'static str,
    pub message: String,
}

impl ProtoError {
    pub fn new(error_code: &'static str, message: impl Into<String>) -> Self {
        Self {
            error_code,
            message: message.into(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Ok,
    Insufficient,
    Invalid,
    BudgetExceeded,
    Unsupported,
}

impl Status {
    pub fn as_str(self) -> &'static str {
        match self {
            Status::Ok => "OK",
            Status::Insufficient => "INSUFFICIENT",
            Status::Invalid => "INVALID",
            Status::BudgetExceeded => "BUDGET_EXCEEDED",
            Status::Unsupported => "UNSUPPORTED",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ModelError {
    pub status: Status,
    pub error_code: Option<&'static str>,
    pub reason_codes: Vec<String>,
    pub message: String,
}

impl ModelError {
    pub fn new(status: Status, reason: &str, message: impl Into<String>) -> Self {
        Self {
            status,
            error_code: None,
            reason_codes: vec![reason.to_string()],
            message: message.into(),
        }
    }

    pub fn invalid(reason: &str, message: impl Into<String>) -> Self {
        Self::new(Status::Invalid, reason, message)
    }

    pub fn insufficient(reason: &str, message: impl Into<String>) -> Self {
        Self::new(Status::Insufficient, reason, message)
    }

    pub fn budget(reason: &str, message: impl Into<String>) -> Self {
        Self::new(Status::BudgetExceeded, reason, message)
    }
}

#[derive(Debug, Clone, Copy)]
pub struct Budget {
    pub max_observations: usize,
    pub max_candidates: usize,
    pub max_iterations: usize,
    pub max_threads: usize,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            max_observations: 10_000,
            max_candidates: 64,
            max_iterations: 2_000,
            max_threads: 1,
        }
    }
}

#[derive(Debug, Clone)]
pub struct CommonPayload {
    pub job_key: String,
    pub model_code: String,
    pub mode: String,
    pub stage: String,
    pub input_revision: Value,
    pub as_of_ms: i64,
    pub seed: i64,
    pub budget: Budget,
    pub data_origin: String,
    pub input: Value,
}

pub fn reject_unknown_fields(
    map: &Map<String, Value>,
    allowed: &[&str],
    context: &str,
) -> Result<(), String> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!("unknown field {key} in {context}"));
        }
    }
    Ok(())
}

pub fn require_object<'a>(value: &'a Value, context: &str) -> Result<&'a Map<String, Value>, String> {
    value
        .as_object()
        .ok_or_else(|| format!("{context} must be an object"))
}

pub fn require_array<'a>(value: &'a Value, context: &str) -> Result<&'a Vec<Value>, String> {
    value
        .as_array()
        .ok_or_else(|| format!("{context} must be an array"))
}

pub fn require_string(map: &Map<String, Value>, key: &str, context: &str) -> Result<String, String> {
    let value = map
        .get(key)
        .ok_or_else(|| format!("{context}.{key} is required"))?;
    let text = value
        .as_str()
        .ok_or_else(|| format!("{context}.{key} must be a string"))?;
    if text.is_empty() || text.chars().count() > MAX_REQUEST_ID_CHARS {
        return Err(format!("{context}.{key} must be 1-{MAX_REQUEST_ID_CHARS} chars"));
    }
    Ok(text.to_string())
}

pub fn optional_string(
    map: &Map<String, Value>,
    key: &str,
    context: &str,
) -> Result<Option<String>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_str()
            .map(|text| Some(text.to_string()))
            .ok_or_else(|| format!("{context}.{key} must be a string")),
    }
}

pub fn require_bool(map: &Map<String, Value>, key: &str, context: &str) -> Result<bool, String> {
    map.get(key)
        .and_then(Value::as_bool)
        .ok_or_else(|| format!("{context}.{key} must be a boolean"))
}

pub fn optional_bool(
    map: &Map<String, Value>,
    key: &str,
    context: &str,
) -> Result<Option<bool>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value
            .as_bool()
            .map(Some)
            .ok_or_else(|| format!("{context}.{key} must be a boolean")),
    }
}

pub fn value_to_i64(value: &Value) -> Result<i64, String> {
    value
        .as_i64()
        .ok_or_else(|| "expected a safe integer".to_string())
}

pub fn require_i64(map: &Map<String, Value>, key: &str, context: &str) -> Result<i64, String> {
    let value = map
        .get(key)
        .ok_or_else(|| format!("{context}.{key} is required"))?;
    value_to_i64(value)
}

pub fn optional_i64(
    map: &Map<String, Value>,
    key: &str,
    _context: &str,
) -> Result<Option<i64>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value_to_i64(value).map(Some),
    }
}

pub fn value_to_f64(value: &Value) -> Result<f64, String> {
    let number = value
        .as_f64()
        .ok_or_else(|| "expected a number".to_string())?;
    if !number.is_finite() {
        return Err("number must be finite".to_string());
    }
    Ok(number)
}

pub fn require_f64(map: &Map<String, Value>, key: &str, context: &str) -> Result<f64, String> {
    let value = map
        .get(key)
        .ok_or_else(|| format!("{context}.{key} is required"))?;
    value_to_f64(value)
}

pub fn optional_f64(
    map: &Map<String, Value>,
    key: &str,
    _context: &str,
) -> Result<Option<f64>, String> {
    match map.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => value_to_f64(value).map(Some),
    }
}

impl CommonPayload {
    pub fn parse(value: &Value) -> Result<Self, ProtoError> {
        const FIELDS: &[&str] = &[
            "schemaVersion",
            "jobKey",
            "modelCode",
            "mode",
            "stage",
            "inputRevision",
            "asOfMs",
            "seed",
            "budget",
            "dataOrigin",
            "input",
        ];
        let map = value
            .as_object()
            .ok_or_else(|| ProtoError::new("INVALID_PAYLOAD", "payload must be an object"))?;
        reject_unknown_fields(map, FIELDS, "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        let schema_version = map
            .get("schemaVersion")
            .and_then(Value::as_i64)
            .ok_or_else(|| ProtoError::new("INVALID_PAYLOAD", "schemaVersion is required"))?;
        if schema_version != SCHEMA_VERSION {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                format!("schemaVersion must be {SCHEMA_VERSION} for research payloads"),
            ));
        }
        let job_key = require_string(map, "jobKey", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        let model_code = require_string(map, "modelCode", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        let mode = require_string(map, "mode", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        let stage = require_string(map, "stage", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        if !matches!(stage.as_str(), "select" | "predict" | "score" | "decide") {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "stage must be select, predict, score or decide",
            ));
        }
        let input_revision = map
            .get("inputRevision")
            .cloned()
            .ok_or_else(|| ProtoError::new("INVALID_PAYLOAD", "inputRevision is required"))?;
        match &input_revision {
            Value::String(text) if !text.is_empty() && text.chars().count() <= MAX_REQUEST_ID_CHARS => {}
            Value::Number(number) if number.as_i64().is_some() || number.as_u64().is_some() => {}
            _ => {
                return Err(ProtoError::new(
                    "INVALID_PAYLOAD",
                    "inputRevision must be a 1-128 char string or an integer",
                ))
            }
        }
        let as_of_ms = require_i64(map, "asOfMs", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        if as_of_ms < 0 {
            return Err(ProtoError::new("INVALID_PAYLOAD", "asOfMs must be non-negative"));
        }
        let seed = require_i64(map, "seed", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        let budget = parse_budget(map.get("budget"))?;
        let data_origin = require_string(map, "dataOrigin", "payload")
            .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
        if !matches!(
            data_origin.as_str(),
            "synthetic" | "public_research" | "authorized_product_sample"
        ) {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "dataOrigin must be synthetic, public_research or authorized_product_sample",
            ));
        }
        let input = map
            .get("input")
            .cloned()
            .ok_or_else(|| ProtoError::new("INVALID_PAYLOAD", "input is required"))?;
        if !input.is_object() {
            return Err(ProtoError::new("INVALID_PAYLOAD", "input must be an object"));
        }
        Ok(Self {
            job_key,
            model_code,
            mode,
            stage,
            input_revision,
            as_of_ms,
            seed,
            budget,
            data_origin,
            input,
        })
    }

    pub fn input_map(&self) -> Result<&Map<String, Value>, ModelError> {
        self.input
            .as_object()
            .ok_or_else(|| ModelError::invalid("INVALID_INPUT", "input must be an object"))
    }
}

fn parse_budget(value: Option<&Value>) -> Result<Budget, ProtoError> {
    let Some(value) = value else {
        return Ok(Budget::default());
    };
    if value.is_null() {
        return Ok(Budget::default());
    }
    let map = value
        .as_object()
        .ok_or_else(|| ProtoError::new("INVALID_PAYLOAD", "budget must be an object"))?;
    reject_unknown_fields(
        map,
        &[
            "maxObservations",
            "maxCandidates",
            "maxIterations",
            "maxThreads",
        ],
        "budget",
    )
    .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?;
    let mut budget = Budget::default();
    if let Some(max_observations) = optional_i64(map, "maxObservations", "budget")
        .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?
    {
        if !(1..=1_000_000).contains(&max_observations) {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "budget.maxObservations must be 1-1000000",
            ));
        }
        budget.max_observations = max_observations as usize;
    }
    if let Some(max_candidates) = optional_i64(map, "maxCandidates", "budget")
        .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?
    {
        if !(1..=1_024).contains(&max_candidates) {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "budget.maxCandidates must be 1-1024",
            ));
        }
        budget.max_candidates = max_candidates as usize;
    }
    if let Some(max_iterations) = optional_i64(map, "maxIterations", "budget")
        .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?
    {
        if !(1..=1_000_000).contains(&max_iterations) {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "budget.maxIterations must be 1-1000000",
            ));
        }
        budget.max_iterations = max_iterations as usize;
    }
    if let Some(max_threads) = optional_i64(map, "maxThreads", "budget")
        .map_err(|message| ProtoError::new("INVALID_PAYLOAD", message))?
    {
        if !(1..=8).contains(&max_threads) {
            return Err(ProtoError::new(
                "INVALID_PAYLOAD",
                "budget.maxThreads must be 1-8",
            ));
        }
        budget.max_threads = max_threads as usize;
    }
    Ok(budget)
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut out = String::with_capacity(64);
    for byte in digest {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

pub fn canonical_hash(value: &Value) -> String {
    let mut canonical = String::new();
    write_canonical(value, &mut canonical);
    sha256_hex(canonical.as_bytes())
}

pub const CONFIG_HASH_ALGORITHM: &str = "sha256";

pub fn locked_config_core(lock: &Map<String, Value>) -> Value {
    let mut core = lock.clone();
    core.remove("configHash");
    core.remove("configHashAlgorithm");
    Value::Object(core)
}

fn locked_config_error(reason: &str, message: impl Into<String>) -> ModelError {
    let mut error = ModelError::invalid(reason, message);
    error.error_code = Some("INVALID_LOCKED_CONFIG");
    error
}

/// Verify a supplied lock hash against the exact canonical core emitted by select.
/// Missing hashes remain accepted for protocolVersion 1 fixture compatibility.
pub fn verify_config_hash(lock: &Map<String, Value>, core: &Value) -> Result<(), ModelError> {
    if let Some(algorithm) = lock.get("configHashAlgorithm") {
        if algorithm.as_str() != Some(CONFIG_HASH_ALGORITHM) {
            return Err(locked_config_error(
                "UNSUPPORTED_CONFIG_HASH_ALGORITHM",
                "configHashAlgorithm must be sha256",
            ));
        }
    }
    let Some(supplied) = lock.get("configHash") else {
        return Ok(());
    };
    let Some(supplied) = supplied.as_str() else {
        return Err(locked_config_error(
            "CONFIG_HASH_MISMATCH",
            "locked.configHash must be a SHA-256 hexadecimal string",
        ));
    };
    let expected = canonical_hash(core);
    if supplied != expected {
        return Err(locked_config_error(
            "CONFIG_HASH_MISMATCH",
            "locked.configHash does not match the canonical locked core",
        ));
    }
    Ok(())
}

/// Format-independent canonical form: sorted object keys and exact f64 bit
/// patterns. JSON text round-trips may pick different but equivalent decimal
/// spellings for the same f64, so hashing text would flag identical configs as
/// different.
fn write_canonical(value: &Value, out: &mut String) {
    match value {
        Value::Null => out.push_str("null"),
        Value::Bool(flag) => out.push_str(if *flag { "true" } else { "false" }),
        Value::Number(number) => {
            if let Some(integer) = number.as_i64() {
                out.push_str(&integer.to_string());
            } else if let Some(unsigned) = number.as_u64() {
                out.push_str(&unsigned.to_string());
            } else if let Some(float) = number.as_f64() {
                out.push_str(&format!("f{:016x}", float.to_bits()));
            } else {
                out.push_str("invalid-number");
            }
        }
        Value::String(text) => {
            out.push_str(&serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_string()));
        }
        Value::Array(items) => {
            out.push('[');
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                write_canonical(item, out);
            }
            out.push(']');
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            out.push('{');
            for (index, key) in keys.iter().enumerate() {
                if index > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(key).unwrap_or_else(|_| "\"\"".to_string()));
                out.push(':');
                if let Some(item) = map.get(*key) {
                    write_canonical(item, out);
                }
            }
            out.push('}');
        }
    }
}

pub fn parse_distribution(
    value: &Value,
    expected_len: usize,
    tolerance: f64,
    context: &str,
) -> Result<Vec<f64>, String> {
    let array = value
        .as_array()
        .ok_or_else(|| format!("{context} must be an array"))?;
    if array.len() != expected_len {
        return Err(format!("{context} must have {expected_len} entries"));
    }
    let mut out = Vec::with_capacity(expected_len);
    let mut total = 0.0;
    for item in array {
        let number = item
            .as_f64()
            .ok_or_else(|| format!("{context} entries must be numbers"))?;
        if !number.is_finite() || number < 0.0 {
            return Err(format!("{context} entries must be finite and non-negative"));
        }
        total += number;
        out.push(number);
    }
    if (total - 1.0).abs() > tolerance {
        return Err(format!("{context} must sum to 1 within {tolerance}"));
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn common_payload_requires_schema_two_and_known_stage() {
        let valid = json!({
            "schemaVersion": 2,
            "jobKey": "job-1",
            "modelCode": "ability-irt-research-v1",
            "mode": "volatility",
            "stage": "select",
            "inputRevision": "rev-1",
            "asOfMs": 1,
            "seed": 1,
            "budget": {},
            "dataOrigin": "synthetic",
            "input": {}
        });
        assert!(CommonPayload::parse(&valid).is_ok());
        let mut bad = valid.clone();
        bad["stage"] = json!("fit");
        assert!(CommonPayload::parse(&bad).is_err());
        let mut bad_schema = valid;
        bad_schema["schemaVersion"] = json!(1);
        assert!(CommonPayload::parse(&bad_schema).is_err());
    }

    #[test]
    fn canonical_hash_is_stable_across_json_roundtrips() {
        let value = json!({
            "lagDays": 3,
            "ridgeStrength": 1.0,
            "coefficients": {
                "baseline": [2.0862068965157556, 0.0],
                "enhanced": [2.0276919306578454]
            }
        });
        let text = serde_json::to_string(&value).unwrap();
        let parsed: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(
            canonical_hash(&value),
            canonical_hash(&parsed),
            "text={text}"
        );
    }

    #[test]
    fn unknown_fields_are_rejected() {
        let map = json!({"a": 1}).as_object().unwrap().clone();
        assert!(reject_unknown_fields(&map, &["b"], "x").is_err());
    }

    #[test]
    fn distribution_validation_checks_length_sum_and_sign() {
        assert!(parse_distribution(&json!([0.2, 0.2, 0.2, 0.2, 0.2]), 5, 1e-9, "p").is_ok());
        assert!(parse_distribution(&json!([0.2, 0.2, 0.2, 0.2]), 5, 1e-9, "p").is_err());
        assert!(parse_distribution(&json!([1.1, -0.1, 0.0, 0.0, 0.0]), 5, 1e-9, "p").is_err());
    }
}