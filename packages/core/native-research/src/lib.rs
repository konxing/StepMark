mod models;
#[cfg(test)]
mod mode_tests;
mod protocol;
mod registry;
mod result;
mod rng;
mod stats;

use serde_json::{json, Map, Value};

use crate::protocol::{CommonPayload, ProtoError, PROTOCOL_VERSION};
use crate::result::{build_run_result, outcome_from_error};

pub use crate::protocol::{
    verify_config_hash, ModelError, CONFIG_HASH_ALGORITHM, MAX_FRAME_BYTES,
};

pub fn handle_request_bytes(bytes: &[u8]) -> Value {
    if bytes.len() > MAX_FRAME_BYTES {
        return error_response(
            "",
            "",
            "FRAME_TOO_LARGE",
            &format!("request frame exceeds {MAX_FRAME_BYTES} bytes"),
        );
    }
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => {
            return error_response(
                "",
                "",
                "INVALID_ENCODING",
                "request is not valid UTF-8",
            )
        }
    };
    let mut lines = text.lines().filter(|line| !line.trim().is_empty());
    let Some(line) = lines.next() else {
        return error_response("", "", "PROTOCOL_INVALID", "empty request");
    };
    if lines.next().is_some() {
        return error_response(
            "",
            "",
            "PROTOCOL_INVALID",
            "one request per process is required",
        );
    }
    let value: Value = match serde_json::from_str(line) {
        Ok(value) => value,
        Err(error) => {
            return error_response(
                best_effort_string(line, "requestId").as_str(),
                best_effort_string(line, "op").as_str(),
                "INVALID_JSON",
                &format!("request is not valid JSON: {error}"),
            )
        }
    };
    handle_request_value(value)
}

pub fn handle_request_value(value: Value) -> Value {
    let Some(object) = value.as_object() else {
        return error_response(
            "",
            "",
            "PROTOCOL_INVALID",
            "request must be a JSON object",
        );
    };
    let request_id = object
        .get("requestId")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let op = object
        .get("op")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let envelope = match parse_envelope(object) {
        Ok(envelope) => envelope,
        Err(error) => {
            return error_response(&request_id, &op, error.error_code, &error.message);
        }
    };
    match envelope.op.as_str() {
        "describe" => {
            let outcome = registry::describe();
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "requestId": envelope.request_id,
                "op": "describe",
                "ok": true,
                "result": {
                    "engineLanguage": "rust",
                    "engineVersion": env!("CARGO_PKG_VERSION"),
                    "protocolVersion": PROTOCOL_VERSION,
                    "schemaVersion": 2,
                    "adoptionAllowed": false,
                    "models": outcome.output["models"],
                    "pendingModels": outcome.output["pendingModels"],
                    "implementedModelCount": outcome.diagnostics["implementedModels"],
                    "pendingModelCount": outcome.diagnostics["pendingModels"]
                }
            })
        }
        "run" => {
            let Some(payload_value) = envelope.payload else {
                return error_response(
                    &envelope.request_id,
                    "run",
                    "PROTOCOL_INVALID",
                    "run requires a payload",
                );
            };
            let payload = match CommonPayload::parse(&payload_value) {
                Ok(payload) => payload,
                Err(error) => {
                    return error_response(
                        &envelope.request_id,
                        "run",
                        error.error_code,
                        &error.message,
                    )
                }
            };
            if let Err(error) = registry::validate_route(&payload) {
                return error_response(
                    &envelope.request_id,
                    "run",
                    error.error_code,
                    &error.message,
                );
            }
            let outcome = match registry::run(&payload) {
                Ok(outcome) => outcome,
                Err(error) => outcome_from_error(error),
            };
            let status = outcome.status.as_str().to_string();
            eprintln!(
                "stepmark-research-engine requestId={} jobKey={} model={} mode={} stage={} status={}",
                envelope.request_id,
                payload.job_key,
                payload.model_code,
                payload.mode,
                payload.stage,
                status
            );
            let result = build_run_result(&payload, outcome);
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "requestId": envelope.request_id,
                "op": "run",
                "ok": true,
                "result": result
            })
        }
        _ => error_response(
            &envelope.request_id,
            &envelope.op,
            "UNKNOWN_OP",
            "op must be describe or run",
        ),
    }
}

struct Envelope {
    request_id: String,
    op: String,
    payload: Option<Value>,
}

fn parse_envelope(object: &Map<String, Value>) -> Result<Envelope, ProtoError> {
    crate::protocol::reject_unknown_fields(
        object,
        &["protocolVersion", "requestId", "op", "payload"],
        "envelope",
    )
    .map_err(|message| ProtoError::new("PROTOCOL_INVALID", message))?;
    let version = object
        .get("protocolVersion")
        .and_then(Value::as_i64)
        .ok_or_else(|| ProtoError::new("PROTOCOL_INVALID", "protocolVersion is required"))?;
    if version != PROTOCOL_VERSION {
        return Err(ProtoError::new(
            "PROTOCOL_INVALID",
            format!("protocolVersion must be {PROTOCOL_VERSION}"),
        ));
    }
    let request_id = object
        .get("requestId")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtoError::new("PROTOCOL_INVALID", "requestId is required"))?;
    let request_id_chars = request_id.chars().count();
    if request_id_chars == 0 || request_id_chars > crate::protocol::MAX_REQUEST_ID_CHARS {
        return Err(ProtoError::new(
            "PROTOCOL_INVALID",
            "requestId must be 1-128 characters",
        ));
    }
    let op = object
        .get("op")
        .and_then(Value::as_str)
        .ok_or_else(|| ProtoError::new("PROTOCOL_INVALID", "op is required"))?
        .to_string();
    if op != "describe" && op != "run" {
        return Err(ProtoError::new(
            "UNKNOWN_OP",
            "op must be describe or run",
        ));
    }
    Ok(Envelope {
        request_id: request_id.to_string(),
        op,
        payload: object.get("payload").cloned(),
    })
}

fn best_effort_string(line: &str, key: &str) -> String {
    serde_json::from_str::<Value>(line)
        .ok()
        .and_then(|value| {
            value
                .get(key)
                .and_then(Value::as_str)
                .map(std::string::ToString::to_string)
        })
        .unwrap_or_default()
}

fn error_response(request_id: &str, op: &str, error_code: &str, message: &str) -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "requestId": request_id,
        "op": op,
        "ok": false,
        "errorCode": error_code,
        "message": message
    })
}
