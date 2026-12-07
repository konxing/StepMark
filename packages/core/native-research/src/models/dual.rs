use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::models::common::{
    budget_exceeded, finite_or_null, insufficient, invalid, latest_available_evidence, parse_evidence_array,
    parse_level_thresholds, parse_label, parse_prediction, parse_target, score_predictions,
    score_report_json, EvidenceRow, DAY_MS,
};
use crate::protocol::{
    canonical_hash, optional_f64, reject_unknown_fields, require_array,
    require_bool, require_f64, require_object, require_string, verify_config_hash, CommonPayload,
    ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{
    block_bootstrap, mean, ordered_log_loss, probabilities_from_mean, update_latent_state,
    LatentState, StateParameters,
};

const DIMENSIONS: [&str; 2] = ["initiation", "execution"];
const DEFAULT_RATES: [f64; 7] = [0.02, 0.04, 0.08, 0.12, 0.16, 0.24, 0.35];
const DEFAULT_BASELINE_RATE: f64 = 0.05;
const MIN_TRAIN_DAYS: usize = 8;
const MIN_HOLDOUT_DAYS: usize = 8;

#[derive(Debug, Clone)]
struct DimensionStudy {
    status: &'static str,
    reason: String,
    selected_rate: Option<f64>,
    baseline_rate: f64,
    observations: usize,
    evidence_days: usize,
    holdout_days: usize,
    inner_validation_days: usize,
    candidate_loss: f64,
    baseline_loss: f64,
    improvement: Option<(f64, f64)>,
    usable: bool,
}

#[derive(Debug, Clone, Copy)]
struct DualParameters {
    discrimination: f64,
    thresholds: [f64; 4],
    calibrated: bool,
    baseline_rate: f64,
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid("UNSUPPORTED_STAGE", "dual supports select, predict and score")),
    }
}

fn parse_parameters(map: &Map<String, Value>, context: &str) -> Result<DualParameters, String> {
    let raw = map
        .get("parameters")
        .ok_or_else(|| format!("{context}.parameters is required"))?;
    let parameters = crate::protocol::require_object(raw, &format!("{context}.parameters"))?;
    reject_unknown_fields(
        parameters,
        &["discrimination", "thresholds", "calibrated", "baselineRate"],
        &format!("{context}.parameters"),
    )?;
    let discrimination =
        require_f64(parameters, "discrimination", &format!("{context}.parameters"))?;
    if discrimination <= 0.0 {
        return Err(format!("{context}.parameters.discrimination must be positive"));
    }
    let thresholds = parse_level_thresholds(
        parameters.get("thresholds"),
        &format!("{context}.parameters.thresholds"),
    )?;
    let calibrated = require_bool(parameters, "calibrated", &format!("{context}.parameters"))?;
    let baseline_rate = optional_f64(parameters, "baselineRate", &format!("{context}.parameters"))?
        .unwrap_or(DEFAULT_BASELINE_RATE);
    if !(0.0..=1.0).contains(&baseline_rate) {
        return Err(format!("{context}.parameters.baselineRate must be within 0-1"));
    }
    Ok(DualParameters {
        discrimination,
        thresholds,
        calibrated,
        baseline_rate,
    })
}

fn check_calibration(
    map: &Map<String, Value>,
    as_of_ms: i64,
    calibrated: bool,
) -> Result<(), ModelError> {
    let Some(raw) = map.get("calibration") else {
        return if calibrated {
            Ok(())
        } else {
            Err(insufficient(
                "CALIBRATION_INACTIVE",
                "habit thresholds must be calibrated before fitting",
            ))
        };
    };
    if raw.is_null() {
        return if calibrated {
            Ok(())
        } else {
            Err(insufficient(
                "CALIBRATION_INACTIVE",
                "habit thresholds must be calibrated before fitting",
            ))
        };
    }
    let object = require_object(raw, "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    reject_unknown_fields(
        object,
        &["scaleVersion", "calibrationVersion", "effectiveFromMs", "status"],
        "calibration",
    )
    .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let _scale = require_string(object, "scaleVersion", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let _version = require_string(object, "calibrationVersion", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let effective = crate::protocol::require_i64(object, "effectiveFromMs", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let status = require_string(object, "status", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    if !calibrated || status != "active" || as_of_ms < effective {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "an active calibrated habit scale effective at asOfMs is required",
        ));
    }
    Ok(())
}

fn date_key(row: &EvidenceRow) -> String {
    row.local_date
        .clone()
        .unwrap_or_else(|| (row.occurred_at_ms.div_euclid(DAY_MS)).to_string())
}

fn validate_ratings(rows: &[EvidenceRow], participant_key: &str, series_key: &str) -> Result<(), ModelError> {
    for row in rows {
        if row.participant_key != participant_key || row.series_key != series_key {
            return Err(invalid(
                "SERIES_MISMATCH",
                "ratings must share the declared participantKey and seriesKey",
            ));
        }
        if row.scale != "ordinal_0_4" {
            return Err(invalid("SCALE_MISMATCH", "habit ratings must use ordinal_0_4"));
        }
        if !DIMENSIONS.contains(&row.target.as_str()) {
            return Err(invalid(
                "UNKNOWN_DIMENSION",
                "ratings target must be initiation or execution",
            ));
        }
    }
    Ok(())
}

fn dimension_days(
    rows: &[EvidenceRow],
    dimension: &str,
    as_of_ms: i64,
) -> (Vec<(i64, usize)>, Value) {
    let mut latest_by_day: HashMap<String, &EvidenceRow> = HashMap::new();
    let mut wrong_target = 0;
    let mut non_self_report = 0;
    let mut missing = 0;
    let mut deleted = 0;
    let scoped = rows.iter().filter(|row| {
        let matches = row.target == dimension;
        if !matches {
            wrong_target += 1;
        }
        matches
    });
    let (latest, future) = latest_available_evidence(scoped, as_of_ms);
    for row in latest {
        if row.deleted == Some(true) {
            deleted += 1;
            continue;
        }
        if row.review_status.as_deref() == Some("rejected") {
            continue;
        }
        if row.source != "self_report" {
            non_self_report += 1;
            continue;
        }
        if row.value.is_none() {
            missing += 1;
            continue;
        }
        let key = date_key(row);
        let replace = match latest_by_day.get(&key) {
            None => true,
            Some(previous) => {
                row.occurred_at_ms > previous.occurred_at_ms
                    || (row.occurred_at_ms == previous.occurred_at_ms
                        && row.evidence_id < previous.evidence_id)
            }
        };
        if replace {
            latest_by_day.insert(key, row);
        }
    }
    let mut days: Vec<(i64, usize)> = latest_by_day
        .into_values()
        .map(|row| (row.occurred_at_ms.div_euclid(DAY_MS), row.value.unwrap_or(0.0) as usize))
        .collect();
    days.sort_by_key(|row| row.0);
    (
        days,
        json!({
            "rowsWrongTarget": wrong_target,
            "rowsNonSelfReport": non_self_report,
            "rowsMissingValue": missing,
            "rowsDeleted": deleted,
            "rowsFutureExcluded": future
        }),
    )
}

fn dimension_study(
    _dimension: &str,
    days: Vec<(i64, usize)>,
    parameters: DualParameters,
    rates: &[f64],
    iterations: usize,
) -> Result<DimensionStudy, ModelError> {
    let base = StateParameters {
        q: parameters.baseline_rate,
        discrimination: parameters.discrimination,
        thresholds: parameters.thresholds,
        calibrated: parameters.calibrated,
    };
    let empty = |reason: &str| DimensionStudy {
        status: "INSUFFICIENT",
        reason: reason.to_string(),
        selected_rate: None,
        baseline_rate: parameters.baseline_rate,
        observations: days.len(),
        evidence_days: days.len(),
        holdout_days: 0,
        inner_validation_days: 0,
        candidate_loss: f64::NAN,
        baseline_loss: f64::NAN,
        improvement: None,
        usable: false,
    };
    if days.len() < MIN_TRAIN_DAYS + MIN_HOLDOUT_DAYS {
        return Ok(empty("INSUFFICIENT_EVIDENCE_DAYS"));
    }
    let holdout = MIN_HOLDOUT_DAYS.max(((days.len() as f64) * 0.3).round() as usize);
    let split = days.len().saturating_sub(holdout);
    if split < MIN_TRAIN_DAYS || holdout < MIN_HOLDOUT_DAYS {
        return Ok(empty("INSUFFICIENT_EVIDENCE_DAYS"));
    }
    let train = &days[..split];
    let test = &days[split..];
    let warmup = 2.max(train.len() / 2);
    let mut selected = None;
    let mut best_loss = f64::INFINITY;
    for rate in rates {
        let candidate = StateParameters {
            q: *rate,
            ..base
        };
        let (losses, _) = prequential(train, &candidate, warmup)?;
        if losses.is_empty() {
            continue;
        }
        let loss = mean(&losses);
        let improves = loss < best_loss - 1e-12;
        let tie = (loss - best_loss).abs() <= 1e-12
            && selected.is_some_and(|current: f64| {
                (*rate - parameters.baseline_rate).abs()
                    < (current - parameters.baseline_rate).abs()
            });
        if improves || tie {
            best_loss = loss;
            selected = Some(*rate);
        }
    }
    let Some(selected_rate) = selected else {
        return Ok(empty("NO_USABLE_RATE_CANDIDATE"));
    };
    let candidate = StateParameters {
        q: selected_rate,
        ..base
    };
    let (candidate_losses, _) = prequential(test, &candidate, 0)?;
    let (baseline_losses, _) = prequential(test, &base, 0)?;
    let candidate_loss = mean(&candidate_losses);
    let baseline_loss = mean(&baseline_losses);
    let improvements: Vec<f64> = baseline_losses
        .iter()
        .zip(candidate_losses.iter())
        .map(|(baseline, candidate)| baseline - candidate)
        .collect();
    let block = (improvements.len() / 4).clamp(2, 7);
    let interval = if improvements.len() >= block * 4 {
        block_bootstrap(&improvements, block, iterations, 20261129)
    } else {
        None
    };
    let usable = candidate_loss.is_finite()
        && baseline_loss.is_finite()
        && candidate_loss < baseline_loss
        && interval.is_some_and(|(low, _)| low > 0.0);
    Ok(DimensionStudy {
        status: "OK",
        reason: if usable {
            "rate_beats_baseline_with_supported_improvement".to_string()
        } else if interval.is_none() {
            "improvement_interval_unavailable".to_string()
        } else if candidate_loss < baseline_loss {
            "improvement_not_supported".to_string()
        } else {
            "not_better_than_baseline_rate".to_string()
        },
        selected_rate: Some(selected_rate),
        baseline_rate: parameters.baseline_rate,
        observations: days.len(),
        evidence_days: days.len(),
        holdout_days: test.len(),
        inner_validation_days: train.len().saturating_sub(warmup),
        candidate_loss,
        baseline_loss,
        improvement: interval,
        usable,
    })
}

fn prequential(
    days: &[(i64, usize)],
    parameters: &StateParameters,
    score_from: usize,
) -> Result<(Vec<f64>, LatentState), ModelError> {
    let mut state = LatentState {
        mean: 0.0,
        variance: 1.0,
        last_observation_at_ms: None,
        state_at_ms: None,
    };
    let mut losses = Vec::new();
    for (index, (day, level)) in days.iter().enumerate() {
        let at_ms = day * DAY_MS;
        let predicted = update_latent_state(&state, parameters, None, at_ms)
            .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
        if index >= score_from {
            let probabilities = probabilities_from_mean(
                predicted.state.mean,
                parameters.discrimination,
                &parameters.thresholds,
            )
            .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
            losses.push(
                ordered_log_loss(*level, &probabilities)
                    .map_err(|message| invalid("NUMERICAL_ERROR", message))?,
            );
        }
        let update = update_latent_state(&state, parameters, Some((at_ms, *level)), at_ms)
            .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
        if update.calibrated {
            state = update.state;
        }
    }
    Ok((losses, state))
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "seriesKey",
            "ratings",
            "parameters",
            "calibration",
            "rateCandidates",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let parameters = parse_parameters(map, "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    check_calibration(map, payload.as_of_ms, parameters.calibrated)?;
    let rows = parse_evidence_array(
        map.get("ratings")
            .ok_or_else(|| invalid("INVALID_INPUT", "ratings is required"))?,
        "ratings",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if rows.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "ratings exceed maxObservations",
        ));
    }
    validate_ratings(&rows, &participant_key, &series_key)?;
    let mut rates: Vec<f64> = match map.get("rateCandidates") {
        None | Some(Value::Null) => DEFAULT_RATES.to_vec(),
        Some(raw) => {
            let array = require_array(raw, "rateCandidates")
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            let mut out = Vec::new();
            for item in array {
                let value = crate::protocol::value_to_f64(item)
                    .map_err(|message| invalid("INVALID_INPUT", message))?;
                if !(0.02..=0.35).contains(&value) {
                    return Err(invalid(
                        "INVALID_INPUT",
                        "rateCandidates must lie within the comparable range 0.02-0.35",
                    ));
                }
                if !out.contains(&value) {
                    out.push(value);
                }
            }
            out
        }
    };
    if rates.is_empty() {
        return Err(invalid("INVALID_INPUT", "rateCandidates must not be empty"));
    }
    if rates.len() > payload.budget.max_candidates {
        return Err(budget_exceeded(
            "CANDIDATE_BUDGET_EXCEEDED",
            "rate candidates exceed maxCandidates",
        ));
    }
    rates.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let iterations = payload.budget.max_iterations.min(1000);
    if iterations < 200 {
        return Err(budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 200 for the paired bootstrap",
        ));
    }
    let mut dimensions = Map::new();
    let mut any_ok = false;
    let mut total_days = 0_usize;
    let mut diagnostics = Map::new();
    for dimension in DIMENSIONS {
        let (days, filter_diagnostics) = dimension_days(&rows, dimension, payload.as_of_ms);
        total_days += days.len();
        let study = dimension_study(dimension, days, parameters, &rates, iterations)?;
        if study.status == "OK" {
            any_ok = true;
        }
        diagnostics.insert(dimension.to_string(), filter_diagnostics);
        let locked = study.selected_rate.map(|rate| {
            json!({
                "rate": rate,
                "discrimination": parameters.discrimination,
                "thresholds": parameters.thresholds,
                "calibrated": parameters.calibrated
            })
        });
        let config_hash = locked.as_ref().map(canonical_hash);
        dimensions.insert(
            dimension.to_string(),
            json!({
                "dimension": dimension,
                "status": study.status,
                "reason": study.reason,
                "selectedRate": study.selected_rate,
                "baselineRate": study.baseline_rate,
                "observations": study.observations,
                "evidenceDays": study.evidence_days,
                "holdoutDays": study.holdout_days,
                "innerValidationDays": study.inner_validation_days,
                "candidateLoss": finite_or_null(study.candidate_loss),
                "baselineLoss": finite_or_null(study.baseline_loss),
                "improvement": study.improvement.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
                "usable": study.usable,
                "locked": locked,
                "configHash": config_hash,
                "missingReason": if study.status == "OK" { Value::Null } else { json!(study.reason) }
            }),
        );
    }
    let output = json!({
        "participantKey": participant_key,
        "seriesKey": series_key,
        "dimensions": dimensions,
        "rateCandidates": rates,
        "rateRange": [0.02, 0.35],
        "separationPolicy": "initiation and execution are fitted and reported independently; a dimension without evidence stays missing",
        "modelVersion": "habit-dual-research-0.1.0"
    });
    let metrics = json!({
        "evidenceDaysTotal": total_days,
        "dimensionsUsable": dimensions
            .values()
            .filter(|value| value["status"] == "OK")
            .count()
    });
    diagnostics.insert("sameDayPolicy".to_string(), json!("one latest self-report per local date"));
    diagnostics.insert("sourcePolicy".to_string(), json!("self_report only"));
    Ok(Outcome::new(
        if any_ok {
            Status::Ok
        } else {
            Status::Insufficient
        },
        output,
        metrics,
        Value::Object(diagnostics),
    ))
}

fn predict(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &["participantKey", "seriesKey", "ratings", "target", "locked"],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let target = parse_target(
        map.get("target")
            .ok_or_else(|| invalid("INVALID_INPUT", "target is required"))?,
        "target",
    )
    .map_err(|message| invalid("INVALID_TARGET", message))?;
    if target.scale != "ordinal_0_4" {
        return Err(invalid("SCALE_MISMATCH", "habit target scale must be ordinal_0_4"));
    }
    if target
        .participant_key
        .as_deref()
        .is_some_and(|value| value != participant_key)
        || target.series_key.as_deref().is_some_and(|value| value != series_key)
    {
        return Err(invalid("TARGET_MISMATCH", "target series does not match input"));
    }
    let rows = parse_evidence_array(
        map.get("ratings")
            .ok_or_else(|| invalid("INVALID_INPUT", "ratings is required"))?,
        "ratings",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if rows.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "ratings exceed maxObservations",
        ));
    }
    validate_ratings(&rows, &participant_key, &series_key)?;
    let locked_map = require_object(
        map.get("locked")
            .ok_or_else(|| invalid("INVALID_INPUT", "locked is required"))?,
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let mut predictions = Map::new();
    let mut any_ok = false;
    for dimension in DIMENSIONS {
        let Some(locked_value) = locked_map.get(dimension) else {
            predictions.insert(
                dimension.to_string(),
                json!({
                    "status": "INSUFFICIENT",
                    "missingReason": "NO_LOCKED_DIMENSION",
                    "distribution": Value::Null
                }),
            );
            continue;
        };
        let locked = require_object(locked_value, &format!("locked.{dimension}"))
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        reject_unknown_fields(
            locked,
            &["rate", "discrimination", "thresholds", "calibrated", "configHash"],
            &format!("locked.{dimension}"),
        )
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        let rate = require_f64(locked, "rate", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        let discrimination = require_f64(locked, "discrimination", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        let thresholds = parse_level_thresholds(locked.get("thresholds"), "locked.thresholds")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        let calibrated = require_bool(locked, "calibrated", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        let core = json!({
            "rate": rate,
            "discrimination": discrimination,
            "thresholds": thresholds,
            "calibrated": calibrated
        });
        verify_config_hash(locked, &core)?;
        let config_hash = canonical_hash(&core);
        if !calibrated {
            predictions.insert(
                dimension.to_string(),
                json!({
                    "status": "INSUFFICIENT",
                    "missingReason": "CALIBRATION_INACTIVE",
                    "distribution": Value::Null
                }),
            );
            continue;
        }
        let (days, filter_diagnostics) = dimension_days(&rows, dimension, target.predict_at_ms);
        if days.is_empty() {
            predictions.insert(
                dimension.to_string(),
                json!({
                    "status": "INSUFFICIENT",
                    "missingReason": "NO_DIMENSION_EVIDENCE",
                    "distribution": Value::Null,
                    "diagnostics": filter_diagnostics
                }),
            );
            continue;
        }
        let parameters = StateParameters {
            q: rate,
            discrimination,
            thresholds,
            calibrated,
        };
        let (_, mut state) = prequential(&days, &parameters, days.len())?;
        let predicted = update_latent_state(&state, &parameters, None, target.predict_at_ms)
            .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
        state = predicted.state;
        let distribution = probabilities_from_mean(state.mean, discrimination, &thresholds)
            .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
        any_ok = true;
        predictions.insert(
            dimension.to_string(),
            json!({
                "status": "OK",
                "missingReason": Value::Null,
                "distribution": distribution.to_vec(),
                "mean": finite_or_null(state.mean),
                "variance": finite_or_null(state.variance),
                "evidenceDays": days.len(),
                "configHash": config_hash,
                "diagnostics": filter_diagnostics
            }),
        );
    }
    let output = json!({
        "participantKey": participant_key,
        "seriesKey": series_key,
        "target": {
            "targetKey": target.target_key,
            "predictAtMs": target.predict_at_ms,
            "targetFromMs": target.target_from_ms,
            "targetThroughMs": target.target_through_ms,
            "scale": target.scale
        },
        "predictions": predictions,
        "separationPolicy": "a missing dimension is reported as missing, never imputed from the other dimension"
    });
    Ok(Outcome::new(
        if any_ok {
            Status::Ok
        } else {
            Status::Insufficient
        },
        output,
        json!({}),
        json!({"dimensionsPredicted": if any_ok { 1 } else { 0 }}),
    ))
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(map, &["predictions", "labels"])?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    let predictions_array = require_array(
        map.get("predictions")
            .ok_or_else(|| invalid("INVALID_INPUT", "predictions is required"))?,
        "predictions",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if predictions_array.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "predictions exceed maxObservations",
        ));
    }
    let mut predictions = Vec::new();
    for (index, value) in predictions_array.iter().enumerate() {
        predictions.push(
            parse_prediction(value, tolerance, &format!("predictions[{index}]"))
                .map_err(|message| invalid("INVALID_PREDICTION", message))?,
        );
    }
    let labels_array = require_array(
        map.get("labels")
            .ok_or_else(|| invalid("INVALID_INPUT", "labels is required"))?,
        "labels",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut labels = Vec::new();
    for (index, value) in labels_array.iter().enumerate() {
        labels.push(
            parse_label(value, &format!("labels[{index}]"))
                .map_err(|message| invalid("INVALID_LABEL", message))?,
        );
    }
    let report = score_predictions(&predictions, &labels, payload.as_of_ms, payload.seed)?;
    let metrics = score_report_json(&report);
    let dimensions: std::collections::BTreeSet<String> = predictions
        .iter()
        .filter_map(|prediction| prediction.dimension.clone())
        .collect();
    let mut per_dimension = Map::new();
    for dimension in dimensions {
        let subset: Vec<_> = predictions
            .iter()
            .filter(|prediction| prediction.dimension.as_deref() == Some(dimension.as_str()))
            .cloned()
            .collect();
        let keys: std::collections::HashSet<&str> = subset
            .iter()
            .map(|prediction| prediction.target_key.as_str())
            .collect();
        let subset_labels: Vec<_> = labels
            .iter()
            .filter(|label| keys.contains(label.target_key.as_str()))
            .cloned()
            .collect();
        match score_predictions(&subset, &subset_labels, payload.as_of_ms, payload.seed) {
            Ok(dimension_report) => {
                per_dimension.insert(dimension, score_report_json(&dimension_report));
            }
            Err(error) if error.reason_codes.iter().any(|code| code == "NO_MATCHED_LABELS") => {
                per_dimension.insert(
                    dimension,
                    json!({"status": "INSUFFICIENT", "reason": "NO_MATCHED_LABELS"}),
                );
            }
            Err(error) => return Err(error),
        }
    }
    let output = json!({
        "metrics": metrics,
        "perDimension": per_dimension,
        "dimensionPolicy": "when predictions declare a dimension, initiation and execution are scored separately; the combined metrics never substitute for a missing dimension",
        "zeroProbabilityHandling": "clamp at f64 EPSILON before log"
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        metrics,
        json!({"dimensionsScored": per_dimension.len()}),
    ))
}

#[allow(dead_code)]
fn _unused_insufficient(reason: &str) -> ModelError {
    insufficient("DIMENSION_INSUFFICIENT", reason)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_rejected_revision_withdraws_one_dimension_at_its_availability_cutoff() {
        let mut base = json!({
            "participantKey": "p1", "seriesKey": "habit", "evidenceId": "same-rating",
            "revision": 1, "occurredAtMs": DAY_MS, "availableAtMs": DAY_MS,
            "source": "self_report", "target": "initiation", "scale": "ordinal_0_4", "value": 3
        });
        let mut revision = base.clone();
        revision["revision"] = json!(2);
        revision["availableAtMs"] = json!(2 * DAY_MS);
        revision["reviewStatus"] = json!("rejected");
        let initiation = base.clone();
        base["target"] = json!("execution");
        let rows = parse_evidence_array(&json!([base, revision, initiation]), "ratings").unwrap();

        assert_eq!(dimension_days(&rows, "initiation", DAY_MS).0, vec![(1, 3)]);
        assert!(dimension_days(&rows, "initiation", 2 * DAY_MS).0.is_empty());
        assert_eq!(dimension_days(&rows, "execution", 2 * DAY_MS).0, vec![(1, 3)]);
    }
}
