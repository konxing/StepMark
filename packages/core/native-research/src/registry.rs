use serde_json::json;

use crate::models;
use crate::protocol::{CommonPayload, ModelError, ProtoError, Status};
use crate::result::{describe_result, Outcome};

const IMPLEMENTED_MODELS: &[(&str, &[&str])] = &[
    ("ability-irt-research-v1", &["volatility", "measurement"]),
    ("habit-dual-v1", &["dual"]),
    ("stacking-time-v1", &["fusion"]),
    ("evidence-utility-v1", &["utility"]),
    ("habit-ability-lag-v1", &["lagged"]),
    ("habit-hier-map-v1", &["hierarchical"]),
    ("ability-context-v1", &["context"]),
    ("learning-dual-v1", &["learning"]),
    ("intervention-rule-v1", &["intervention"]),
];

const PENDING_MODELS: &[&str] = &[];

const STAGES: &[&str] = &["select", "predict", "score", "decide"];

pub fn describe() -> Outcome {
    let mut output = describe_result();
    output["pendingModels"] = json!(PENDING_MODELS
        .iter()
        .map(|code| json!({
            "modelCode": code,
            "modelVersion": env!("CARGO_PKG_VERSION"),
            "researchStatus": "PENDING",
            "status": "NOT_IMPLEMENTED",
            "adoptionAllowed": false
        }))
        .collect::<Vec<_>>());
    Outcome::new(
        Status::Ok,
        output,
        json!({}),
        json!({"mode": "describe", "implementedModels": IMPLEMENTED_MODELS.len(), "pendingModels": PENDING_MODELS.len()}),
    )
}

pub fn validate_route(payload: &CommonPayload) -> Result<(), ProtoError> {
    if !STAGES.contains(&payload.stage.as_str()) {
        return Err(ProtoError::new(
            "UNSUPPORTED_STAGE",
            format!("stage {} is not part of protocolVersion 1", payload.stage),
        ));
    }
    if PENDING_MODELS.contains(&payload.model_code.as_str()) {
        return Ok(());
    }
    let Some((_code, modes)) = IMPLEMENTED_MODELS
        .iter()
        .find(|(code, _)| *code == payload.model_code)
    else {
        return Err(ProtoError::new(
            "UNKNOWN_MODEL",
            format!("modelCode {} is not registered", payload.model_code),
        ));
    };
    if !modes.contains(&payload.mode.as_str()) {
        return Err(ProtoError::new(
            "UNKNOWN_MODE",
            format!(
                "mode {} is not implemented for model {}",
                payload.mode, payload.model_code
            ),
        ));
    }
    let allowed: &[&str] = match (payload.model_code.as_str(), payload.mode.as_str()) {
        ("ability-irt-research-v1", "volatility") => &["select", "predict", "score"],
        ("ability-irt-research-v1", "measurement") => &["select"],
        ("habit-dual-v1", "dual") => &["select", "predict", "score"],
        ("stacking-time-v1", "fusion") => &["select", "predict", "score"],
        ("evidence-utility-v1", "utility") => &["decide", "score"],
        ("habit-ability-lag-v1", "lagged") => &["select", "score"],
        ("habit-hier-map-v1", "hierarchical") => &["select", "predict", "score"],
        ("ability-context-v1", "context") => &["select", "predict", "score"],
        ("learning-dual-v1", "learning") => &["select", "predict", "score"],
        ("intervention-rule-v1", "intervention") => &["decide", "score"],
        _ => &[],
    };
    if !allowed.contains(&payload.stage.as_str()) {
        return Err(ProtoError::new(
            "UNSUPPORTED_STAGE",
            format!(
                "stage {} is not declared by {} / {}",
                payload.stage, payload.model_code, payload.mode
            ),
        ));
    }
    Ok(())
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.model_code.as_str() {
        "ability-irt-research-v1" => match payload.mode.as_str() {
            "volatility" => models::volatility::run(payload),
            "measurement" => models::measurement::run(payload),
            _ => Err(ModelError::new(
                Status::Unsupported,
                "UNKNOWN_MODE",
                "mode is not implemented",
            )),
        },
        "habit-dual-v1" => models::dual::run(payload),
        "stacking-time-v1" => models::fusion::run(payload),
        "evidence-utility-v1" => models::utility::run(payload),
        "habit-ability-lag-v1" => models::lagged::run(payload),
        "habit-hier-map-v1" => models::hier::run(payload),
        "ability-context-v1" => models::context::run(payload),
        "learning-dual-v1" => models::learning::run(payload),
        "intervention-rule-v1" => models::intervention::run(payload),
        code if PENDING_MODELS.contains(&code) => Ok(Outcome::new(
            Status::Unsupported,
            json!({
                "modelCode": code,
                "implemented": false,
                "implementedModels": IMPLEMENTED_MODELS
                    .iter()
                    .map(|(code, _)| *code)
                    .collect::<Vec<_>>()
            }),
            json!({}),
            json!({
                "reason": "MODEL_NOT_IMPLEMENTED",
                "message": "this research model is reserved for a later delivery batch"
            }),
        )
        .with_reasons(vec!["MODEL_NOT_IMPLEMENTED".to_string()])),
        _ => Err(ModelError::new(
            Status::Unsupported,
            "UNKNOWN_MODEL",
            "model is not registered",
        )),
    }
}