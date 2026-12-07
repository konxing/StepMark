use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::protocol::{
    optional_bool, optional_f64, optional_i64, optional_string, parse_distribution,
    reject_unknown_fields, require_i64, require_string, require_array, require_object,
    value_to_f64, ModelError,
};
use crate::stats::{block_bootstrap, ordered_log_loss, ranked_probability_score};

pub const DAY_MS: i64 = 86_400_000;
pub const DEFAULT_PROBABILITY_TOLERANCE: f64 = 1e-6;

pub fn invalid(reason: &str, message: impl Into<String>) -> ModelError {
    ModelError::invalid(reason, message)
}

pub fn insufficient(reason: &str, message: impl Into<String>) -> ModelError {
    ModelError::insufficient(reason, message)
}

pub fn budget_exceeded(reason: &str, message: impl Into<String>) -> ModelError {
    ModelError::budget(reason, message)
}

#[derive(Debug, Clone)]
pub struct EvidenceRow {
    pub participant_key: String,
    pub series_key: String,
    pub evidence_id: String,
    pub revision: i64,
    pub occurred_at_ms: i64,
    pub available_at_ms: i64,
    pub source: String,
    pub target: String,
    pub scale: String,
    pub value: Option<f64>,
    #[allow(dead_code)]
    pub unit: Option<String>,
    pub task_id: Option<String>,
    pub rubric_version: Option<String>,
    pub subdimension: Option<String>,
    pub difficulty: Option<String>,
    pub assistance: Option<String>,
    pub independent_contribution: Option<bool>,
    pub review_status: Option<String>,
    #[allow(dead_code)]
    pub confidence: Option<f64>,
    pub fact_key: Option<String>,
    pub local_date: Option<String>,
    pub deleted: Option<bool>,
}

/// Callers scope the evidence identity first, then apply their eligibility rules
/// to these versions. An ineligible current version must not revive an older row.
pub fn latest_available_evidence<'a>(
    rows: impl IntoIterator<Item = &'a EvidenceRow>,
    as_of_ms: i64,
) -> (impl Iterator<Item = &'a EvidenceRow>, usize) {
    let mut latest: HashMap<&str, &EvidenceRow> = HashMap::new();
    let mut future = 0;
    for row in rows {
        if row.available_at_ms > as_of_ms || row.occurred_at_ms > as_of_ms {
            future += 1;
            continue;
        }
        let current = latest.entry(&row.evidence_id).or_insert(row);
        if row.revision > current.revision {
            *current = row;
        }
    }
    (latest.into_values(), future)
}

pub const EVIDENCE_FIELDS: &[&str] = &[
    "participantKey",
    "seriesKey",
    "evidenceId",
    "revision",
    "occurredAtMs",
    "availableAtMs",
    "source",
    "target",
    "scale",
    "value",
    "unit",
    "taskId",
    "rubricVersion",
    "subdimension",
    "difficulty",
    "assistance",
    "independentContribution",
    "reviewStatus",
    "confidence",
    "factKey",
    "localDate",
    "deleted",
];

pub fn parse_evidence(value: &Value, context: &str) -> Result<EvidenceRow, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(map, EVIDENCE_FIELDS, context)?;
    let participant_key = require_string(map, "participantKey", context)?;
    let series_key = require_string(map, "seriesKey", context)?;
    let evidence_id = require_string(map, "evidenceId", context)?;
    let revision = require_i64(map, "revision", context)?;
    if revision < 1 {
        return Err(format!("{context}.revision must be >= 1"));
    }
    let occurred_at_ms = require_i64(map, "occurredAtMs", context)?;
    let available_at_ms = require_i64(map, "availableAtMs", context)?;
    if occurred_at_ms < 0 || available_at_ms < occurred_at_ms {
        return Err(format!(
            "{context} must satisfy 0 <= occurredAtMs <= availableAtMs"
        ));
    }
    let source = require_string(map, "source", context)?;
    if !matches!(
        source.as_str(),
        "self_report"
            | "ai_interpretation"
            | "task_verified"
            | "task_user_confirmed"
            | "observer_rating"
            | "system"
    ) {
        return Err(format!("{context}.source is not a supported enum value"));
    }
    let target = require_string(map, "target", context)?;
    let scale = require_string(map, "scale", context)?;
    if !matches!(scale.as_str(), "ordinal_0_4" | "binary" | "count" | "continuous") {
        return Err(format!("{context}.scale is not supported"));
    }
    let value = match map.get("value") {
        None | Some(Value::Null) => None,
        Some(raw) => Some(value_to_f64(raw)?),
    };
    validate_scale_value(&scale, value, map.get("unit"), context)?;
    let unit = optional_string(map, "unit", context)?;
    let task_id = optional_string(map, "taskId", context)?;
    let rubric_version = optional_string(map, "rubricVersion", context)?;
    let subdimension = optional_string(map, "subdimension", context)?;
    let difficulty = optional_string(map, "difficulty", context)?;
    if let Some(difficulty) = &difficulty {
        if !matches!(difficulty.as_str(), "easy" | "moderate" | "hard" | "unknown") {
            return Err(format!("{context}.difficulty is not supported"));
        }
    }
    let assistance = optional_string(map, "assistance", context)?;
    if let Some(assistance) = &assistance {
        if !matches!(
            assistance.as_str(),
            "independent" | "ai_assisted" | "tool_assisted" | "delegated" | "unknown"
        ) {
            return Err(format!("{context}.assistance is not supported"));
        }
    }
    let independent_contribution = optional_bool(map, "independentContribution", context)?;
    let review_status = optional_string(map, "reviewStatus", context)?;
    if let Some(status) = &review_status {
        if !matches!(
            status.as_str(),
            "provisional" | "user_confirmed" | "system_verified" | "human_reviewed" | "ai_reviewed" | "rejected"
        ) {
            return Err(format!("{context}.reviewStatus is not supported"));
        }
        if status == "ai_reviewed" && source != "ai_interpretation" {
            return Err(format!(
                "{context}.ai_reviewed requires an ai_interpretation source"
            ));
        }
    }
    let confidence = optional_f64(map, "confidence", context)?;
    if let Some(confidence) = confidence {
        if !(0.0..=1.0).contains(&confidence) {
            return Err(format!("{context}.confidence must be within 0-1"));
        }
    }
    let fact_key = optional_string(map, "factKey", context)?;
    let local_date = optional_string(map, "localDate", context)?;
    if let Some(date) = &local_date {
        validate_local_date(date, context)?;
    }
    let deleted = optional_bool(map, "deleted", context)?;
    Ok(EvidenceRow {
        participant_key,
        series_key,
        evidence_id,
        revision,
        occurred_at_ms,
        available_at_ms,
        source,
        target,
        scale,
        value,
        unit,
        task_id,
        rubric_version,
        subdimension,
        difficulty,
        assistance,
        independent_contribution,
        review_status,
        confidence,
        fact_key,
        local_date,
        deleted,
    })
}

fn validate_local_date(value: &str, context: &str) -> Result<(), String> {
    let bytes = value.as_bytes();
    if !value.is_ascii() || bytes.len() != 10 || bytes[4] != b'-' || bytes[7] != b'-' {
        return Err(format!("{context}.localDate must be YYYY-MM-DD"));
    }
    let year: i32 = value[0..4].parse().map_err(|_| format!("{context}.localDate must be YYYY-MM-DD"))?;
    let month: u32 = value[5..7].parse().map_err(|_| format!("{context}.localDate must be YYYY-MM-DD"))?;
    let day: u32 = value[8..10].parse().map_err(|_| format!("{context}.localDate must be YYYY-MM-DD"))?;
    let leap = (year % 4 == 0 && year % 100 != 0) || year % 400 == 0;
    let max_day = match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if leap => 29,
        2 => 28,
        _ => 0,
    };
    if day == 0 || day > max_day {
        return Err(format!("{context}.localDate is not a valid calendar date"));
    }
    Ok(())
}

fn validate_scale_value(
    scale: &str,
    value: Option<f64>,
    unit: Option<&Value>,
    context: &str,
) -> Result<(), String> {
    let Some(value) = value else {
        return Ok(());
    };
    match scale {
        "ordinal_0_4" => {
            if !value.is_finite() || value.fract() != 0.0 || !(0.0..=4.0).contains(&value) {
                return Err(format!("{context}.value must be an integer 0-4"));
            }
        }
        "binary" => {
            if value != 0.0 && value != 1.0 {
                return Err(format!("{context}.value must be 0 or 1"));
            }
        }
        "count" => {
            if !value.is_finite() || value.fract() != 0.0 || value < 0.0 {
                return Err(format!("{context}.value must be a non-negative integer"));
            }
        }
        "continuous" => {
            if let Some(Value::Null) | None = unit {
                return Err(format!("{context}.unit is required for continuous values"));
            }
        }
        _ => return Err(format!("{context}.scale is not supported")),
    }
    Ok(())
}

#[derive(Debug, Clone)]
pub struct PredictionTarget {
    pub target_key: String,
    pub participant_key: Option<String>,
    pub series_key: Option<String>,
    pub predict_at_ms: i64,
    pub target_from_ms: i64,
    pub target_through_ms: i64,
    pub scale: String,
}

pub const TARGET_FIELDS: &[&str] = &[
    "targetKey",
    "participantKey",
    "seriesKey",
    "predictAtMs",
    "targetFromMs",
    "targetThroughMs",
    "scale",
];

pub fn parse_target(value: &Value, context: &str) -> Result<PredictionTarget, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(map, TARGET_FIELDS, context)?;
    let target_key = require_string(map, "targetKey", context)?;
    let participant_key = optional_string(map, "participantKey", context)?;
    let series_key = optional_string(map, "seriesKey", context)?;
    let predict_at_ms = require_i64(map, "predictAtMs", context)?;
    let target_from_ms = require_i64(map, "targetFromMs", context)?;
    let target_through_ms = require_i64(map, "targetThroughMs", context)?;
    if !(predict_at_ms < target_from_ms && target_from_ms <= target_through_ms) {
        return Err(format!(
            "{context} must satisfy predictAtMs < targetFromMs <= targetThroughMs"
        ));
    }
    let scale = require_string(map, "scale", context)?;
    if distribution_length(&scale).is_err() {
        return Err(format!("{context}.scale is not supported for this mode"));
    }
    Ok(PredictionTarget {
        target_key,
        participant_key,
        series_key,
        predict_at_ms,
        target_from_ms,
        target_through_ms,
        scale,
    })
}

pub fn distribution_length(scale: &str) -> Result<usize, String> {
    match scale {
        "ordinal_0_4" => Ok(5),
        "binary" => Ok(2),
        _ => Err(format!("unsupported distribution scale {scale}")),
    }
}

#[derive(Debug, Clone)]
pub struct FrozenPrediction {
    pub target_key: String,
    #[allow(dead_code)]
    pub predict_at_ms: i64,
    pub target_from_ms: i64,
    #[allow(dead_code)]
    pub target_through_ms: i64,
    pub scale: String,
    pub dimension: Option<String>,
    pub probabilities: Vec<f64>,
    pub baseline_probabilities: Option<Vec<f64>>,
}

pub const PREDICTION_FIELDS: &[&str] = &[
    "targetKey",
    "predictAtMs",
    "targetFromMs",
    "targetThroughMs",
    "scale",
    "dimension",
    "probabilities",
    "baselineProbabilities",
];

pub fn parse_prediction(
    value: &Value,
    tolerance: f64,
    context: &str,
) -> Result<FrozenPrediction, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(map, PREDICTION_FIELDS, context)?;
    let target_key = require_string(map, "targetKey", context)?;
    let predict_at_ms = require_i64(map, "predictAtMs", context)?;
    let target_from_ms = require_i64(map, "targetFromMs", context)?;
    let target_through_ms = require_i64(map, "targetThroughMs", context)?;
    if !(predict_at_ms < target_from_ms && target_from_ms <= target_through_ms) {
        return Err(format!(
            "{context} must satisfy predictAtMs < targetFromMs <= targetThroughMs"
        ));
    }
    let scale = require_string(map, "scale", context)?;
    let dimension = optional_string(map, "dimension", context)?;
    let length = distribution_length(&scale)?;
    let probabilities = map
        .get("probabilities")
        .ok_or_else(|| format!("{context}.probabilities is required"))
        .and_then(|value| parse_distribution(value, length, tolerance, &format!("{context}.probabilities")))?;
    let baseline_probabilities = match map.get("baselineProbabilities") {
        None | Some(Value::Null) => None,
        Some(value) => Some(parse_distribution(
            value,
            length,
            tolerance,
            &format!("{context}.baselineProbabilities"),
        )?),
    };
    Ok(FrozenPrediction {
        target_key,
        predict_at_ms,
        target_from_ms,
        target_through_ms,
        scale,
        dimension,
        probabilities,
        baseline_probabilities,
    })
}

#[derive(Debug, Clone)]
pub struct Label {
    pub target_key: String,
    pub actual: usize,
    pub label_available_at_ms: i64,
}

pub fn parse_label(value: &Value, context: &str) -> Result<Label, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &["targetKey", "actual", "labelAvailableAtMs"],
        context,
    )?;
    let target_key = require_string(map, "targetKey", context)?;
    let actual = require_i64(map, "actual", context)?;
    if !(0..=4).contains(&actual) {
        return Err(format!("{context}.actual must be an integer 0-4"));
    }
    let label_available_at_ms = require_i64(map, "labelAvailableAtMs", context)?;
    Ok(Label {
        target_key,
        actual: actual as usize,
        label_available_at_ms,
    })
}

#[derive(Debug, Clone)]
pub struct TargetScore {
    pub target_key: String,
    pub actual: usize,
    pub log_loss: f64,
    pub rps: Option<f64>,
    pub brier: Option<f64>,
    pub top_category: usize,
    pub correct_top: bool,
    pub absolute_error: f64,
    pub squared_error: f64,
    pub baseline_log_loss: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ScoreReport {
    pub per_target: Vec<TargetScore>,
    pub coverage: f64,
    pub mean_log_loss: f64,
    pub mean_rps: Option<f64>,
    pub mean_brier: Option<f64>,
    pub mae: f64,
    pub rmse: f64,
    pub top1_accuracy: f64,
    pub baseline_mean_log_loss: Option<f64>,
    pub improvement: Option<f64>,
    pub improvement_interval: Option<(f64, f64)>,
    pub improves_baseline: bool,
}

pub fn score_predictions(
    predictions: &[FrozenPrediction],
    labels: &[Label],
    as_of_ms: i64,
    seed: i64,
) -> Result<ScoreReport, ModelError> {
    let mut label_by_target: std::collections::HashMap<&str, &Label> = std::collections::HashMap::new();
    for label in labels {
        if label_by_target.insert(label.target_key.as_str(), label).is_some() {
            return Err(invalid("DUPLICATE_TARGET", "labels contain duplicate targetKey"));
        }
    }
    let mut prediction_keys: std::collections::HashSet<&str> = std::collections::HashSet::new();
    for prediction in predictions {
        if !prediction_keys.insert(prediction.target_key.as_str()) {
            return Err(invalid(
                "DUPLICATE_TARGET",
                "predictions contain duplicate targetKey",
            ));
        }
    }
    for label in labels {
        if !prediction_keys.contains(label.target_key.as_str()) {
            return Err(invalid(
                "TARGET_MISMATCH",
                format!("label target {} has no frozen prediction", label.target_key),
            ));
        }
        if label.label_available_at_ms < 0 {
            return Err(invalid("INVALID_LABEL_TIME", "labelAvailableAtMs must be non-negative"));
        }
    }
    for label in labels {
        let prediction = predictions
            .iter()
            .find(|row| row.target_key == label.target_key)
            .expect("checked above");
        if label.label_available_at_ms < prediction.target_from_ms {
            return Err(invalid(
                "LABEL_BEFORE_TARGET",
                format!(
                    "label for {} was available before targetFromMs",
                    label.target_key
                ),
            ));
        }
        if label.label_available_at_ms > as_of_ms {
            return Err(invalid(
                "FUTURE_LABEL",
                format!("label for {} was not available at asOfMs", label.target_key),
            ));
        }
        let length = distribution_length(&prediction.scale)
            .map_err(|message| invalid("UNSUPPORTED_SCALE", message))?;
        if label.actual >= length {
            return Err(invalid(
                "LABEL_OUT_OF_SCALE",
                format!("label for {} is outside its declared scale", label.target_key),
            ));
        }
    }

    let mut per_target = Vec::new();
    let mut improvement_values = Vec::new();
    for prediction in predictions {
        let Some(label) = label_by_target.get(prediction.target_key.as_str()) else {
            continue;
        };
        let length = distribution_length(&prediction.scale)
            .map_err(|message| invalid("UNSUPPORTED_SCALE", message))?;
        let log_loss = ordered_log_loss(label.actual, &prediction.probabilities)
            .map_err(|message| invalid("INVALID_DISTRIBUTION", message))?;
        let (rps, brier) = if length == 5 {
            (
                Some(
                    ranked_probability_score(label.actual, &prediction.probabilities)
                        .map_err(|message| invalid("INVALID_DISTRIBUTION", message))?,
                ),
                None,
            )
        } else {
            let brier = prediction
                .probabilities
                .iter()
                .enumerate()
                .map(|(index, probability)| {
                    let target = if index == label.actual { 1.0 } else { 0.0 };
                    (probability - target).powi(2)
                })
                .sum::<f64>();
            (None, Some(brier))
        };
        let top_category = prediction
            .probabilities
            .iter()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(index, _)| index)
            .unwrap_or(0);
        let baseline_log_loss = prediction
            .baseline_probabilities
            .as_ref()
            .map(|probabilities| {
                ordered_log_loss(label.actual, probabilities)
                    .map_err(|message| invalid("INVALID_DISTRIBUTION", message))
            })
            .transpose()?;
        if let Some(baseline) = baseline_log_loss {
            improvement_values.push(baseline - log_loss);
        }
        per_target.push(TargetScore {
            target_key: prediction.target_key.clone(),
            actual: label.actual,
            log_loss,
            rps,
            brier,
            top_category,
            correct_top: top_category == label.actual,
            absolute_error: (top_category as f64 - label.actual as f64).abs(),
            squared_error: (top_category as f64 - label.actual as f64).powi(2),
            baseline_log_loss,
        });
    }

    if per_target.is_empty() {
        return Err(insufficient(
            "NO_MATCHED_LABELS",
            "no frozen prediction has a matching revealed label",
        ));
    }
    let count = per_target.len() as f64;
    let mean_log_loss = per_target.iter().map(|row| row.log_loss).sum::<f64>() / count;
    let rps_values: Vec<f64> = per_target.iter().filter_map(|row| row.rps).collect();
    let brier_values: Vec<f64> = per_target.iter().filter_map(|row| row.brier).collect();
    let baseline_values: Vec<f64> = per_target
        .iter()
        .filter_map(|row| row.baseline_log_loss)
        .collect();
    let baseline_mean_log_loss = if baseline_values.is_empty() {
        None
    } else {
        Some(baseline_values.iter().sum::<f64>() / baseline_values.len() as f64)
    };
    let improvement = if improvement_values.is_empty() {
        None
    } else {
        Some(improvement_values.iter().sum::<f64>() / improvement_values.len() as f64)
    };
    let block_length = ((improvement_values.len() / 4).clamp(2, 7)).max(2);
    let improvement_interval = if improvement_values.len() >= block_length * 4 {
        block_bootstrap(&improvement_values, block_length, 1000, seed)
    } else {
        None
    };
    Ok(ScoreReport {
        coverage: per_target.len() as f64 / predictions.len().max(1) as f64,
        mean_log_loss,
        mean_rps: if rps_values.is_empty() {
            None
        } else {
            Some(rps_values.iter().sum::<f64>() / rps_values.len() as f64)
        },
        mean_brier: if brier_values.is_empty() {
            None
        } else {
            Some(brier_values.iter().sum::<f64>() / brier_values.len() as f64)
        },
        mae: per_target.iter().map(|row| row.absolute_error).sum::<f64>() / count,
        rmse: (per_target
            .iter()
            .map(|row| row.squared_error)
            .sum::<f64>()
            / count)
            .sqrt(),
        top1_accuracy: per_target.iter().filter(|row| row.correct_top).count() as f64 / count,
        improves_baseline: improvement.unwrap_or(0.0) > 0.0
            && improvement_interval.is_some_and(|(low, _)| low > 0.0),
        improvement,
        improvement_interval,
        per_target,
        baseline_mean_log_loss,
    })
}

pub fn score_report_json(report: &ScoreReport) -> Value {
    let per_target: Vec<Value> = report
        .per_target
        .iter()
        .map(|row| {
            json!({
                "targetKey": row.target_key,
                "actual": row.actual,
                "logLoss": finite_or_null(row.log_loss),
                "rps": row.rps.map(finite_or_null),
                "brier": row.brier.map(finite_or_null),
                "topCategory": row.top_category,
                "correctTop": row.correct_top,
                "absoluteError": finite_or_null(row.absolute_error),
                "squaredError": finite_or_null(row.squared_error),
                "baselineLogLoss": row.baseline_log_loss.map(finite_or_null)
            })
        })
        .collect();
    json!({
        "coverage": finite_or_null(report.coverage),
        "targetsScored": report.per_target.len(),
        "meanOrdinalLogLoss": finite_or_null(report.mean_log_loss),
        "meanRps": report.mean_rps.map(finite_or_null),
        "meanBrier": report.mean_brier.map(finite_or_null),
        "mae": finite_or_null(report.mae),
        "rmse": finite_or_null(report.rmse),
        "top1Accuracy": finite_or_null(report.top1_accuracy),
        "baselineMeanOrdinalLogLoss": report.baseline_mean_log_loss.map(finite_or_null),
        "improvement": report.improvement.map(finite_or_null),
        "improvementInterval95": report
            .improvement_interval
            .map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
        "improvesBaseline": report.improves_baseline,
        "perTarget": per_target,
        "zeroProbabilityHandling": "clamp at f64 EPSILON before log",
        "improvementDefinition": "baseline loss minus candidate loss, positive favours the candidate"
    })
}

pub fn finite_or_null(value: f64) -> Value {
    if value.is_finite() {
        json!(value)
    } else {
        Value::Null
    }
}

pub fn require_input_fields(map: &Map<String, Value>, allowed: &[&str]) -> Result<(), ModelError> {
    reject_unknown_fields(map, allowed, "input").map_err(|message| invalid("UNKNOWN_FIELD", message))
}

pub fn parse_evidence_array(
    value: &Value,
    context: &str,
) -> Result<Vec<EvidenceRow>, String> {
    let array = require_array(value, context)?;
    array
        .iter()
        .enumerate()
        .map(|(index, row)| parse_evidence(row, &format!("{context}[{index}]")))
        .collect()
}

pub fn parse_level_thresholds(value: Option<&Value>, context: &str) -> Result<[f64; 4], String> {
    let Some(value) = value else {
        return Err(format!("{context} is required"));
    };
    let array = require_array(value, context)?;
    if array.len() != 4 {
        return Err(format!("{context} must have exactly 4 entries"));
    }
    let mut thresholds = [0.0_f64; 4];
    for (index, item) in array.iter().enumerate() {
        thresholds[index] = value_to_f64(item)?;
        if index > 0 && thresholds[index] <= thresholds[index - 1] {
            return Err(format!("{context} must be strictly increasing"));
        }
    }
    Ok(thresholds)
}

pub fn parse_parameter_object(
    value: &Value,
    context: &str,
) -> Result<(f64, f64, [f64; 4], bool), String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &["q", "discrimination", "thresholds", "calibrated"],
        context,
    )?;
    let q = crate::protocol::require_f64(map, "q", context)?;
    if q < 0.0 || q > 1.0 {
        return Err(format!("{context}.q must be within 0-1"));
    }
    let discrimination = crate::protocol::require_f64(map, "discrimination", context)?;
    if discrimination <= 0.0 {
        return Err(format!("{context}.discrimination must be positive"));
    }
    let thresholds = parse_level_thresholds(map.get("thresholds"), &format!("{context}.thresholds"))?;
    let calibrated = crate::protocol::require_bool(map, "calibrated", context)?;
    Ok((q, discrimination, thresholds, calibrated))
}

#[allow(dead_code)]
pub fn parse_optional_count(
    map: &Map<String, Value>,
    key: &str,
    context: &str,
) -> Result<Option<usize>, String> {
    match optional_i64(map, key, context)? {
        None => Ok(None),
        Some(value) if value >= 0 => Ok(Some(value as usize)),
        Some(_) => Err(format!("{context}.{key} must be non-negative")),
    }
}
