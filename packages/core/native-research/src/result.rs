use serde_json::{json, Value};

use crate::protocol::{CommonPayload, ModelError, Status, PROTOCOL_VERSION, SCHEMA_VERSION};

#[derive(Debug)]
pub struct Outcome {
    pub status: Status,
    pub error_code: Option<&'static str>,
    pub reason_codes: Vec<String>,
    pub output: Value,
    pub metrics: Value,
    pub diagnostics: Value,
}

impl Outcome {
    pub fn new(status: Status, output: Value, metrics: Value, diagnostics: Value) -> Self {
        Self {
            status,
            error_code: None,
            reason_codes: Vec::new(),
            output,
            metrics,
            diagnostics,
        }
    }

    pub fn with_reasons(mut self, reasons: Vec<String>) -> Self {
        self.reason_codes = reasons;
        self
    }
}

pub fn outcome_from_error(error: ModelError) -> Outcome {
    Outcome {
        status: error.status,
        error_code: error.error_code,
        reason_codes: error.reason_codes,
        output: json!({}),
        metrics: json!({}),
        diagnostics: json!({
            "message": error.message,
            "engine": "rust",
            "singleThreaded": true
        }),
    }
}

pub fn build_run_result(payload: &CommonPayload, outcome: Outcome) -> Value {
    let error_code = outcome.error_code;
    let mut result = json!({
        "schemaVersion": SCHEMA_VERSION,
        "jobKey": payload.job_key,
        "modelCode": payload.model_code,
        "mode": payload.mode,
        "stage": payload.stage,
        "inputRevision": payload.input_revision,
        "engineLanguage": "rust",
        "engineVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": PROTOCOL_VERSION,
        "status": outcome.status.as_str(),
        "reasonCodes": outcome.reason_codes,
        "output": outcome.output,
        "metrics": outcome.metrics,
        "diagnostics": merge_diagnostics(payload, outcome.diagnostics),
        "adoptionAllowed": false
    });
    if let (Some(error_code), Some(object)) = (error_code, result.as_object_mut()) {
        object.insert("errorCode".to_string(), json!(error_code));
    }
    result
}

fn merge_diagnostics(payload: &CommonPayload, diagnostics: Value) -> Value {
    let mut base = json!({
        "engineLanguage": "rust",
        "engineVersion": env!("CARGO_PKG_VERSION"),
        "dataOrigin": payload.data_origin,
        "asOfMs": payload.as_of_ms,
        "seed": payload.seed,
        "singleThreaded": true,
        "requestedMaxThreads": payload.budget.max_threads,
        "maxObservations": payload.budget.max_observations,
        "maxCandidates": payload.budget.max_candidates,
        "maxIterations": payload.budget.max_iterations
    });
    if let (Some(target), Some(extra)) = (base.as_object_mut(), diagnostics.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    base
}

pub fn describe_result() -> Value {
    json!({
        "engineLanguage": "rust",
        "engineVersion": env!("CARGO_PKG_VERSION"),
        "protocolVersion": PROTOCOL_VERSION,
        "schemaVersion": SCHEMA_VERSION,
        "adoptionAllowed": false,
        "models": [
            {
                "modelCode": "ability-irt-research-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B06 ability measurement and process-variance (q) study with locked future scoring",
                "modes": [
                    {
                        "mode": "volatility",
                        "stages": ["select", "predict", "score"],
                        "goal": "select q on training days only, then predict and score future ordinal evidence"
                    },
                    {
                        "mode": "measurement",
                        "stages": ["select"],
                        "goal": "describe behavior-level evidence for thinking, expression, observation and prediction without claiming latent ability"
                    }
                ]
            },
            {
                "modelCode": "habit-dual-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B02 separate initiation and execution ordinal dynamics",
                "modes": [
                    {
                        "mode": "dual",
                        "stages": ["select", "predict", "score"],
                        "goal": "fit and forecast initiation and execution separately; a missing dimension stays missing"
                    }
                ]
            },
            {
                "modelCode": "stacking-time-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B04 learn non-negative time-aware stacking weights on training targets only",
                "modes": [
                    {
                        "mode": "fusion",
                        "stages": ["select", "predict", "score"],
                        "goal": "learn regularized simplex weights, then compare with incumbent and equal-weight mixtures on future targets"
                    }
                ]
            },
            {
                "modelCode": "evidence-utility-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B08 expected posterior entropy reduction minus burden and privacy cost",
                "modes": [
                    {
                        "mode": "utility",
                        "stages": ["decide", "score"],
                        "goal": "choose one question with positive net utility or return no_action; score independent extraction labels"
                    }
                ]
            },
            {
                "modelCode": "habit-ability-lag-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B10 same-person lagged habit-to-ability predictive association",
                "modes": [
                    {
                        "mode": "lagged",
                        "stages": ["select", "score"],
                        "goal": "select a lag on training targets, lock it, then compare baseline and habit-enhanced future-task error"
                    }
                ]
            },
            {
                "modelCode": "habit-hier-map-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B03 hierarchical habit individualization with leave-one-topic-out priors",
                "modes": [
                    {
                        "mode": "hierarchical",
                        "stages": ["select", "predict", "score"],
                        "goal": "fit identifiable alpha/beta/rho with MAP and Laplace diagnostics, then freeze a transfer-or-incumbent prediction"
                    }
                ]
            },
            {
                "modelCode": "ability-context-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B05 separate long-term calibrated ability from temporary context effects",
                "modes": [
                    {
                        "mode": "context",
                        "stages": ["select", "predict", "score"],
                        "goal": "fit ridge-penalized ordinal context increments against a fixed calibrated baseline and marginalize missing context explicitly"
                    }
                ]
            },
            {
                "modelCode": "learning-dual-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B07 fast and slow learning, retention and transfer research candidate",
                "modes": [
                    {
                        "mode": "learning",
                        "stages": ["select", "predict", "score"],
                        "goal": "fit two-timescale state dynamics, compare with single-state and half-life baselines, and freeze a pre-test recall prediction"
                    }
                ]
            },
            {
                "modelCode": "intervention-rule-v1",
                "modelVersion": "0.1.0",
                "researchStatus": "RESEARCH",
                "goal": "B09 conservative, explainable intervention candidates with authorization gates",
                "modes": [
                    {
                        "mode": "intervention",
                        "stages": ["decide", "score"],
                        "goal": "return a bounded candidate or no_action, freeze the decision identity, and score only closed independent feedback"
                    }
                ]
            }
        ]
    })
}