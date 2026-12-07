use std::collections::HashMap;

use serde_json::{json, Map, Value};

use crate::models::common::{
    budget_exceeded, finite_or_null, insufficient, invalid,
    latest_available_evidence, parse_evidence_array, parse_parameter_object, parse_prediction, parse_label, parse_target,
    score_predictions, score_report_json, EvidenceRow, DAY_MS,
};
use crate::protocol::{
    canonical_hash, locked_config_core, optional_f64, reject_unknown_fields,
    require_object, require_string, require_array, value_to_f64, verify_config_hash, CommonPayload,
    ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{
    block_bootstrap, mean, ordered_log_loss, probabilities_from_mean,
    update_latent_state, LatentState, StateParameters, LEVELS,
};

const DEFAULT_Q_CANDIDATES: [f64; 7] = [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16];
const MIN_TRAIN_DAYS: usize = 8;
const MIN_HOLDOUT_DAYS: usize = 8;
const MIN_OBSERVATIONS: usize = 12;

#[derive(Debug, Clone)]
struct CalibratedObservation {
    id: String,
    at_ms: i64,
    level: usize,
}

#[derive(Debug, Clone)]
struct Calibration {
    scale_version: String,
    calibration_version: String,
    effective_from_ms: i64,
    status: String,
}

#[derive(Debug, Clone)]
struct StudyResult {
    usable: bool,
    reason: String,
    selected_q: Option<f64>,
    observations: usize,
    distinct_days: usize,
    holdout_days: usize,
    inner_validation_days: usize,
    candidate_loss: f64,
    baseline_loss: f64,
    improvement: Option<(f64, f64)>,
    candidate_loss_continuation: f64,
    baseline_loss_continuation: f64,
    improvement_continuation: Option<(f64, f64)>,
    usable_continuation: bool,
    q_candidates: Vec<f64>,
    inner_losses: Vec<(f64, f64)>,
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid("UNSUPPORTED_STAGE", "volatility supports select, predict and score")),
    }
}

fn check_calibration(
    map: &Map<String, Value>,
    as_of_ms: i64,
    parameters_calibrated: bool,
    context: &str,
) -> Result<Option<Calibration>, ModelError> {
    let Some(raw) = map.get("calibration") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let calibration_map = require_object(raw, &format!("{context}.calibration"))
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    reject_unknown_fields(
        calibration_map,
        &[
            "scaleVersion",
            "calibrationVersion",
            "effectiveFromMs",
            "status",
        ],
        &format!("{context}.calibration"),
    )
    .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let scale_version = require_string(calibration_map, "scaleVersion", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let calibration_version = require_string(calibration_map, "calibrationVersion", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let effective_from_ms = crate::protocol::require_i64(calibration_map, "effectiveFromMs", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    let status = require_string(calibration_map, "status", "calibration")
        .map_err(|message| invalid("INVALID_CALIBRATION", message))?;
    if !matches!(status.as_str(), "active" | "revoked" | "none") {
        return Err(invalid(
            "INVALID_CALIBRATION",
            "calibration.status must be active, revoked or none",
        ));
    }
    if !parameters_calibrated || status != "active" || as_of_ms < effective_from_ms {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "calibrated parameters with an active calibration effective at asOfMs are required",
        ));
    }
    Ok(Some(Calibration {
        scale_version,
        calibration_version,
        effective_from_ms,
        status,
    }))
}

fn dedupe_and_filter(
    rows: Vec<EvidenceRow>,
    as_of_ms: i64,
    participant_key: &str,
    series_key: &str,
) -> Result<(Vec<CalibratedObservation>, Value), ModelError> {
    let mut wrong_series = 0_usize;
    let mut assisted = 0_usize;
    let mut unconfirmed = 0_usize;
    let mut non_ordinal = 0_usize;
    let mut missing = 0_usize;
    let mut deleted = 0_usize;
    let scoped = rows.iter().filter(|row| {
        let matches = row.participant_key == participant_key && row.series_key == series_key;
        if !matches {
            wrong_series += 1;
        }
        matches
    });
    let (latest, future) = latest_available_evidence(scoped, as_of_ms);
    let mut observations = Vec::new();
    for row in latest {
        if row.deleted == Some(true) {
            deleted += 1;
            continue;
        }
        if row.scale != "ordinal_0_4" {
            non_ordinal += 1;
            continue;
        }
        if matches!(
            row.assistance.as_deref(),
            Some("ai_assisted") | Some("delegated")
        ) {
            assisted += 1;
            continue;
        }
        if matches!(
            row.review_status.as_deref(),
            Some("provisional") | Some("rejected") | Some("ai_reviewed")
        ) {
            unconfirmed += 1;
            continue;
        }
        let Some(value) = row.value else {
            missing += 1;
            continue;
        };
        observations.push(CalibratedObservation {
            id: row.evidence_id.clone(),
            at_ms: row.occurred_at_ms,
            level: value as usize,
        });
    }
    observations.sort_by(|a, b| a.at_ms.cmp(&b.at_ms).then_with(|| a.id.cmp(&b.id)));
    let diagnostics = json!({
        "rowsWrongSeries": wrong_series,
        "rowsNonOrdinal": non_ordinal,
        "rowsDeleted": deleted,
        "rowsFutureExcluded": future,
        "rowsAssistedExcluded": assisted,
        "rowsUnconfirmedExcluded": unconfirmed,
        "rowsMissingValue": missing
    });
    if wrong_series > 0 {
        return Err(invalid(
            "SERIES_MISMATCH",
            "observations must share the declared participantKey and seriesKey",
        ));
    }
    if non_ordinal > 0 {
        return Err(invalid(
            "SCALE_MISMATCH",
            "volatility requires ordinal_0_4 observations on one scale",
        ));
    }
    Ok((observations, diagnostics))
}

fn by_day(observations: &[CalibratedObservation]) -> Vec<(i64, usize, String)> {
    let mut latest: HashMap<i64, (usize, String)> = HashMap::new();
    for row in observations {
        let day = row.at_ms.div_euclid(DAY_MS);
        latest.insert(day, (row.level, row.id.clone()));
    }
    let mut days: Vec<(i64, usize, String)> = latest
        .into_iter()
        .map(|(day, (level, id))| (day, level, id))
        .collect();
    days.sort_by_key(|row| row.0);
    days
}

fn prequential_losses(
    days: &[(i64, usize, String)],
    parameters: &StateParameters,
    score_from: usize,
    initial_state: LatentState,
) -> Result<(Vec<f64>, LatentState), String> {
    let mut state = initial_state;
    let mut losses = Vec::new();
    for (index, (day, level, _id)) in days.iter().enumerate() {
        let at_ms = day * DAY_MS;
        let predicted = update_latent_state(&state, parameters, None, at_ms)?;
        if index >= score_from {
            let probabilities = probabilities_from_mean(
                predicted.state.mean,
                parameters.discrimination,
                &parameters.thresholds,
            )?;
            losses.push(ordered_log_loss(*level, &probabilities)?);
        }
        let update = update_latent_state(&state, parameters, Some((at_ms, *level)), at_ms)?;
        if update.calibrated {
            state = update.state;
        }
    }
    Ok((losses, state))
}

fn empty_study(
    observations: usize,
    distinct_days: usize,
    candidates: Vec<f64>,
    reason: &str,
) -> StudyResult {
    StudyResult {
        usable: false,
        reason: reason.to_string(),
        selected_q: None,
        observations,
        distinct_days,
        holdout_days: 0,
        inner_validation_days: 0,
        candidate_loss: f64::NAN,
        baseline_loss: f64::NAN,
        improvement: None,
        candidate_loss_continuation: f64::NAN,
        baseline_loss_continuation: f64::NAN,
        improvement_continuation: None,
        usable_continuation: false,
        q_candidates: candidates,
        inner_losses: Vec::new(),
    }
}

fn study(
    observations: &[CalibratedObservation],
    parameters: &StateParameters,
    q_candidates: &[f64],
    bootstrap_iterations: usize,
) -> Result<StudyResult, ModelError> {
    let days = by_day(observations);
    if observations.len() < MIN_OBSERVATIONS || days.len() < MIN_OBSERVATIONS {
        return Ok(empty_study(
            observations.len(),
            days.len(),
            q_candidates.to_vec(),
            "insufficient_or_uncalibrated_evidence",
        ));
    }
    let holdout_count = MIN_HOLDOUT_DAYS.max(((days.len() as f64) * 0.3).round() as usize);
    if days.len() <= holdout_count || days.len() - holdout_count < MIN_TRAIN_DAYS {
        return Ok(empty_study(
            observations.len(),
            days.len(),
            q_candidates.to_vec(),
            "insufficient_or_uncalibrated_evidence",
        ));
    }
    let split = days.len() - holdout_count;
    let train = &days[..split];
    let test = &days[split..];
    let warmup = 2.max(train.len() / 2);
    let mut selected_q: Option<f64> = None;
    let mut best_inner_loss = f64::INFINITY;
    let mut inner_losses = Vec::new();
    for q in q_candidates {
        let candidate = StateParameters {
            q: *q,
            ..*parameters
        };
        let (inner, _) = prequential_losses(
            train,
            &candidate,
            warmup,
            LatentState {
                mean: 0.0,
                variance: 1.0,
                last_observation_at_ms: None,
                state_at_ms: None,
            },
        )
        .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
        if inner.is_empty() {
            continue;
        }
        let loss = mean(&inner);
        inner_losses.push((*q, loss));
        let improves = loss < best_inner_loss - 1e-12;
        let ties_better = (loss - best_inner_loss).abs() <= 1e-12
            && selected_q
                .is_some_and(|current| (q - parameters.q).abs() < (current - parameters.q).abs());
        if improves || ties_better {
            best_inner_loss = loss;
            selected_q = Some(*q);
        }
    }
    let Some(selected_q) = selected_q else {
        return Ok(empty_study(
            observations.len(),
            days.len(),
            q_candidates.to_vec(),
            "no_usable_candidate",
        ));
    };
    let candidate_parameters = StateParameters {
        q: selected_q,
        ..*parameters
    };
    let (candidate_reset, _) = prequential_losses(
        test,
        &candidate_parameters,
        0,
        LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        },
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let (baseline_reset, _) = prequential_losses(
        test,
        parameters,
        0,
        LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        },
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let (_, train_state_candidate) = prequential_losses(
        train,
        &candidate_parameters,
        train.len(),
        LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        },
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let (_, train_state_baseline) = prequential_losses(
        train,
        parameters,
        train.len(),
        LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        },
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let (candidate_cont, _) = prequential_losses(test, &candidate_parameters, 0, train_state_candidate)
        .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let (baseline_cont, _) = prequential_losses(test, parameters, 0, train_state_baseline)
        .map_err(|message| invalid("NUMERICAL_ERROR", message))?;

    let candidate_loss = mean(&candidate_reset);
    let baseline_loss = mean(&baseline_reset);
    let improvements: Vec<f64> = baseline_reset
        .iter()
        .zip(candidate_reset.iter())
        .map(|(baseline, candidate)| baseline - candidate)
        .collect();
    let block_length = (improvements.len() / 4).clamp(2, 7);
    let improvement = block_bootstrap(&improvements, block_length, bootstrap_iterations, 20261129);
    let usable = candidate_loss.is_finite()
        && baseline_loss.is_finite()
        && candidate_loss < baseline_loss
        && improvement.is_some_and(|(low, _)| low > 0.0);

    let candidate_loss_cont = mean(&candidate_cont);
    let baseline_loss_cont = mean(&baseline_cont);
    let improvements_cont: Vec<f64> = baseline_cont
        .iter()
        .zip(candidate_cont.iter())
        .map(|(baseline, candidate)| baseline - candidate)
        .collect();
    let improvement_cont = block_bootstrap(
        &improvements_cont,
        (improvements_cont.len() / 4).clamp(2, 7),
        bootstrap_iterations,
        20261129,
    );
    let usable_continuation = candidate_loss_cont.is_finite()
        && baseline_loss_cont.is_finite()
        && candidate_loss_cont < baseline_loss_cont
        && improvement_cont.is_some_and(|(low, _)| low > 0.0);

    let reason = if usable {
        "volatility_beats_current_q_with_supported_improvement"
    } else if improvement.is_none() {
        "improvement_interval_unavailable"
    } else if candidate_loss < baseline_loss {
        "improvement_not_supported"
    } else {
        "not_better_than_current_q"
    };
    Ok(StudyResult {
        usable,
        reason: reason.to_string(),
        selected_q: Some(selected_q),
        observations: observations.len(),
        distinct_days: days.len(),
        holdout_days: test.len(),
        inner_validation_days: train.len().saturating_sub(warmup),
        candidate_loss,
        baseline_loss,
        improvement,
        candidate_loss_continuation: candidate_loss_cont,
        baseline_loss_continuation: baseline_loss_cont,
        improvement_continuation: improvement_cont,
        usable_continuation,
        q_candidates: q_candidates.to_vec(),
        inner_losses,
    })
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "seriesKey",
            "observations",
            "parameters",
            "calibration",
            "qCandidates",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let rows_value = map
        .get("observations")
        .ok_or_else(|| invalid("INVALID_INPUT", "observations is required"))?;
    let rows = parse_evidence_array(rows_value, "observations")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if rows.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            format!(
                "{} observations exceed maxObservations {}",
                rows.len(),
                payload.budget.max_observations
            ),
        ));
    }
    let parameters_value = map
        .get("parameters")
        .ok_or_else(|| invalid("INVALID_INPUT", "parameters is required"))?;
    let (q, discrimination, thresholds, calibrated) =
        parse_parameter_object(parameters_value, "parameters")
            .map_err(|message| invalid("INVALID_INPUT", message))?;
    let calibration = check_calibration(map, payload.as_of_ms, calibrated, "input")?;
    let mut candidates: Vec<f64> = match map.get("qCandidates") {
        None | Some(Value::Null) => DEFAULT_Q_CANDIDATES.to_vec(),
        Some(value) => {
            let array = require_array(value, "qCandidates")
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            let mut out = Vec::new();
            for item in array {
                let candidate = value_to_f64(item)
                    .map_err(|message| invalid("INVALID_INPUT", format!("qCandidates: {message}")))?;
                if !(0.0..=1.0).contains(&candidate) {
                    return Err(invalid("INVALID_INPUT", "qCandidates must lie within 0-1"));
                }
                if !out.contains(&candidate) {
                    out.push(candidate);
                }
            }
            out
        }
    };
    if candidates.is_empty() {
        return Err(invalid("INVALID_INPUT", "qCandidates must not be empty"));
    }
    if candidates.len() > payload.budget.max_candidates {
        return Err(budget_exceeded(
            "CANDIDATE_BUDGET_EXCEEDED",
            format!(
                "{} q candidates exceed maxCandidates {}",
                candidates.len(),
                payload.budget.max_candidates
            ),
        ));
    }
    let bootstrap_iterations = payload.budget.max_iterations.min(1000);
    if bootstrap_iterations < 200 {
        return Err(budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 200 for the paired bootstrap",
        ));
    }
    if !calibrated {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "parameters must be calibrated before selecting q",
        ));
    }
    candidates.shrink_to_fit();
    let (observations, filter_diagnostics) =
        dedupe_and_filter(rows, payload.as_of_ms, &participant_key, &series_key)?;
    let parameters = StateParameters {
        q,
        discrimination,
        thresholds,
        calibrated,
    };
    parameters
        .validate()
        .map_err(|message| invalid("INVALID_PARAMETERS", message))?;
    let result = study(
        &observations,
        &parameters,
        &candidates,
        bootstrap_iterations,
    )?;
    let status = if result.selected_q.is_none()
        || result.distinct_days < MIN_OBSERVATIONS
        || result.observations < MIN_OBSERVATIONS
    {
        Status::Insufficient
    } else {
        Status::Ok
    };
    let locked_q = result.selected_q;
    let locked = locked_q.map(|selected| {
        json!({
            "q": selected,
            "discrimination": discrimination,
            "thresholds": thresholds,
            "calibrated": calibrated
        })
    });
    let config_hash = locked.as_ref().map(canonical_hash);
    let interval_json = result
        .improvement
        .map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)]));
    let interval_cont_json = result
        .improvement_continuation
        .map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)]));
    let inner_losses: Vec<Value> = result
        .inner_losses
        .iter()
        .map(|(candidate, loss)| json!({"q": candidate, "innerLoss": finite_or_null(*loss)}))
        .collect();
    let output = json!({
        "participantKey": participant_key,
        "seriesKey": series_key,
        "usable": result.usable,
        "reason": result.reason,
        "q": if result.usable { json!(result.selected_q) } else { Value::Null },
        "selectedQ": result.selected_q,
        "selectionMethod": "expanding_inner_validation",
        "methodVersion": "reset_state_v1",
        "observations": result.observations,
        "distinctDays": result.distinct_days,
        "holdoutDays": result.holdout_days,
        "innerValidationDays": result.inner_validation_days,
        "candidateLoss": finite_or_null(result.candidate_loss),
        "baselineLoss": finite_or_null(result.baseline_loss),
        "improvement": interval_json,
        "usableContinuation": result.usable_continuation,
        "methodComparison": {
            "resetState": {
                "methodVersion": "reset_state_v1",
                "candidateLoss": finite_or_null(result.candidate_loss),
                "baselineLoss": finite_or_null(result.baseline_loss),
                "improvement": interval_json,
                "usable": result.usable
            },
            "continueTrainingState": {
                "methodVersion": "continue_training_state_v1",
                "candidateLoss": finite_or_null(result.candidate_loss_continuation),
                "baselineLoss": finite_or_null(result.baseline_loss_continuation),
                "improvement": interval_cont_json,
                "usable": result.usable_continuation
            }
        },
        "qCandidates": result.q_candidates,
        "innerCandidateLosses": inner_losses,
        "lockedParameters": locked,
        "configHash": config_hash,
        "calibration": calibration.as_ref().map(|value| json!({
            "scaleVersion": value.scale_version,
            "calibrationVersion": value.calibration_version,
            "effectiveFromMs": value.effective_from_ms,
            "status": value.status
        })),
        "entryConditions": {
            "singleSeries": true,
            "sameScale": "ordinal_0_4",
            "calibrationActive": calibrated,
            "independentAnswers": true
        }
    });
    let metrics = json!({
        "observations": result.observations,
        "distinctDays": result.distinct_days,
        "holdoutDays": result.holdout_days,
        "innerValidationDays": result.inner_validation_days,
        "candidateLoss": finite_or_null(result.candidate_loss),
        "baselineLoss": finite_or_null(result.baseline_loss),
        "improvementLow": result.improvement.map(|(low, _)| finite_or_null(low)),
        "improvementHigh": result.improvement.map(|(_, high)| finite_or_null(high))
    });
    let mut diagnostics = filter_diagnostics;
    if let Some(object) = diagnostics.as_object_mut() {
        object.insert("evaluatedObservations".to_string(), json!(result.observations));
        object.insert("selectedQ".to_string(), json!(result.selected_q));
        object.insert("holdoutStartsAfterDistinctDays".to_string(), json!(result.distinct_days - result.holdout_days));
    }
    Ok(Outcome::new(status, output, metrics, diagnostics))
}

fn predict(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &["participantKey", "seriesKey", "history", "target", "locked"],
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
        return Err(invalid("SCALE_MISMATCH", "volatility target scale must be ordinal_0_4"));
    }
    if target
        .participant_key
        .as_deref()
        .is_some_and(|value| value != participant_key)
        || target.series_key.as_deref().is_some_and(|value| value != series_key)
    {
        return Err(invalid(
            "TARGET_MISMATCH",
            "target participantKey/seriesKey must match the input series",
        ));
    }
    let locked_map = require_object(
        map.get("locked")
            .ok_or_else(|| invalid("INVALID_INPUT", "locked is required"))?,
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    reject_unknown_fields(
        locked_map,
        &["q", "discrimination", "thresholds", "calibrated", "configHash"],
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let locked_input = locked_config_core(locked_map);
    let (q, discrimination, thresholds, calibrated) =
        parse_parameter_object(&locked_input, "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let parameters = StateParameters {
        q,
        discrimination,
        thresholds,
        calibrated,
    };
    parameters
        .validate()
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let locked_core = json!({
        "q": q,
        "discrimination": discrimination,
        "thresholds": thresholds,
        "calibrated": calibrated
    });
    verify_config_hash(locked_map, &locked_core)?;
    let config_hash = canonical_hash(&locked_core);
    if !calibrated {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "locked parameters are not calibrated",
        ));
    }
    let history_value = map
        .get("history")
        .ok_or_else(|| invalid("INVALID_INPUT", "history is required"))?;
    let rows = parse_evidence_array(history_value, "history")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if rows.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            format!(
                "{} history rows exceed maxObservations {}",
                rows.len(),
                payload.budget.max_observations
            ),
        ));
    }
    let (observations, mut diagnostics) = dedupe_and_filter(
        rows,
        target.predict_at_ms,
        &participant_key,
        &series_key,
    )?;
    let days = by_day(&observations);
    if days.is_empty() {
        return Err(insufficient(
            "NO_HISTORY",
            "no eligible history was available at predictAtMs",
        ));
    }
    let (_, mut state) = prequential_losses(
        &days,
        &parameters,
        days.len(),
        LatentState {
            mean: 0.0,
            variance: 1.0,
            last_observation_at_ms: None,
            state_at_ms: None,
        },
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    let predicted = update_latent_state(&state, &parameters, None, target.predict_at_ms)
        .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
    state = predicted.state;
    let distribution = probabilities_from_mean(
        state.mean,
        parameters.discrimination,
        &parameters.thresholds,
    )
    .map_err(|message| invalid("NUMERICAL_ERROR", message))?;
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
        "distribution": distribution.to_vec(),
        "mean": finite_or_null(state.mean),
        "variance": finite_or_null(state.variance),
        "lastObservationAtMs": state.last_observation_at_ms,
        "daysUsed": days.len(),
        "observationsUsed": observations.len(),
        "lockedParameters": locked_core,
        "configHash": config_hash
    });
    let metrics = json!({
        "daysUsed": days.len(),
        "observationsUsed": observations.len(),
        "mean": finite_or_null(state.mean),
        "variance": finite_or_null(state.variance),
        "distributionMass": finite_or_null(distribution.iter().sum::<f64>())
    });
    if let Some(object) = diagnostics.as_object_mut() {
        object.insert("predictedLevels".to_string(), json!(LEVELS));
        object.insert("historyCutoffMs".to_string(), json!(target.predict_at_ms));
    }
    Ok(Outcome::new(Status::Ok, output, metrics, diagnostics))
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(map, &["predictions", "labels"])?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    if !(0.0..=0.1).contains(&tolerance) {
        return Err(invalid(
            "INVALID_INPUT",
            "probabilityTolerance must be within 0-0.1",
        ));
    }
    let predictions_value = map
        .get("predictions")
        .ok_or_else(|| invalid("INVALID_INPUT", "predictions is required"))?;
    let predictions_array = require_array(predictions_value, "predictions")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if predictions_array.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "predictions exceed maxObservations",
        ));
    }
    let mut predictions = Vec::with_capacity(predictions_array.len());
    for (index, value) in predictions_array.iter().enumerate() {
        predictions.push(
            parse_prediction(value, tolerance, &format!("predictions[{index}]"))
                .map_err(|message| invalid("INVALID_PREDICTION", message))?,
        );
    }
    let labels_value = map
        .get("labels")
        .ok_or_else(|| invalid("INVALID_INPUT", "labels is required"))?;
    let labels_array = require_array(labels_value, "labels")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut labels = Vec::with_capacity(labels_array.len());
    for (index, value) in labels_array.iter().enumerate() {
        labels.push(
            parse_label(value, &format!("labels[{index}]"))
                .map_err(|message| invalid("INVALID_LABEL", message))?,
        );
    }
    let report = score_predictions(&predictions, &labels, payload.as_of_ms, payload.seed)?;
    let output = json!({
        "metrics": score_report_json(&report),
        "predictionCount": predictions.len(),
        "labelCount": labels.len(),
        "stageIsolation": "frozen predictions only; labels must be revealed at or after targetFromMs and by asOfMs"
    });
    let metrics = score_report_json(&report);
    let diagnostics = json!({
        "predictions": predictions.len(),
        "labels": labels.len(),
        "probabilityTolerance": tolerance
    });
    Ok(Outcome::new(Status::Ok, output, metrics, diagnostics))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::CommonPayload;

    fn payload(stage: &str, input: Value) -> CommonPayload {
        CommonPayload::parse(&json!({
            "schemaVersion": 2,
            "jobKey": "test-job",
            "modelCode": "ability-irt-research-v1",
            "mode": "volatility",
            "stage": stage,
            "inputRevision": "rev-1",
            "asOfMs": 100 * DAY_MS,
            "seed": 20261130,
            "budget": {},
            "dataOrigin": "synthetic",
            "input": input
        }))
        .unwrap()
    }

    fn observations(days: usize) -> Value {
        let rows: Vec<Value> = (0..days)
            .map(|index| {
                json!({
                    "participantKey": "p1",
                    "seriesKey": "ability.thinking",
                    "evidenceId": format!("o{index:03}"),
                    "revision": 1,
                    "occurredAtMs": (index as i64 + 1) * DAY_MS,
                    "availableAtMs": (index as i64 + 1) * DAY_MS,
                    "source": "task_verified",
                    "target": "thinking",
                    "scale": "ordinal_0_4",
                    "value": index % 5,
                    "taskId": format!("task-{index:03}"),
                    "difficulty": "moderate",
                    "assistance": "independent",
                    "independentContribution": true,
                    "reviewStatus": "system_verified",
                    "confidence": 1.0
                })
            })
            .collect();
        Value::Array(rows)
    }

    fn select_input(days: usize) -> Value {
        json!({
            "participantKey": "p1",
            "seriesKey": "ability.thinking",
            "observations": observations(days),
            "parameters": {"q": 0.02, "discrimination": 1.2, "thresholds": [-1.5, -0.5, 0.5, 1.5], "calibrated": true},
            "qCandidates": [0.0005, 0.001, 0.01, 0.02, 0.04, 0.08, 0.16]
        })
    }

    #[test]
    fn selects_the_latest_available_revision_before_checking_eligibility() {
        let original = observations(1)[0].clone();
        for (change, value) in [
            ("deleted", json!(true)),
            ("reviewStatus", json!("rejected")),
            ("assistance", json!("ai_assisted")),
        ] {
            let mut later = original.clone();
            later["revision"] = json!(2);
            later["availableAtMs"] = json!(3 * DAY_MS);
            later[change] = value;
            let rows = parse_evidence_array(&json!([later, original]), "observations").unwrap();
            let project = |as_of| dedupe_and_filter(rows.clone(), as_of, "p1", "ability.thinking").unwrap().0;
            assert_eq!(project(2 * DAY_MS).len(), 1, "future {change}");
            assert!(project(3 * DAY_MS).is_empty(), "current {change}");
        }
    }

    #[test]
    fn select_locks_q_independently_of_future_labels() {
        let original = payload("select", select_input(24));
        let first = select(&original).unwrap();
        let mut altered = select_input(24);
        if let Some(rows) = altered["observations"].as_array_mut() {
            for (index, row) in rows.iter_mut().enumerate() {
                if index >= 16 {
                    row["value"] = json!((index + 3) % 5);
                }
            }
        }
        let second = select(&payload("select", altered)).unwrap();
        assert_eq!(
            first.output["selectedQ"],
            second.output["selectedQ"],
            "future labels must not move the locked q"
        );
        assert_ne!(first.output["candidateLoss"], second.output["candidateLoss"]);
        assert_eq!(first.output["selectionMethod"], "expanding_inner_validation");
    }

    #[test]
    fn insufficient_days_returns_insufficient() {
        let outcome = select(&payload("select", select_input(12))).unwrap();
        assert_eq!(outcome.status, Status::Insufficient);
        assert_eq!(outcome.output["selectedQ"], Value::Null);
    }

    #[test]
    fn uncalibrated_parameters_are_refused() {
        let mut input = select_input(30);
        input["parameters"]["calibrated"] = json!(false);
        let outcome = select(&payload("select", input));
        assert!(outcome.is_err());
        assert_eq!(outcome.err().unwrap().status, Status::Insufficient);
    }

    #[test]
    fn predict_then_score_produces_finite_losses() {
        let select_outcome = select(&payload("select", select_input(30))).unwrap();
        let locked = select_outcome.output["lockedParameters"].clone();
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "ability.thinking",
            "history": observations(24),
            "target": {
                "targetKey": "t25",
                "participantKey": "p1",
                "seriesKey": "ability.thinking",
                "predictAtMs": 25 * DAY_MS - 1,
                "targetFromMs": 25 * DAY_MS,
                "targetThroughMs": 25 * DAY_MS,
                "scale": "ordinal_0_4"
            },
            "locked": locked
        });
        let predicted = predict(&payload("predict", predict_input)).unwrap();
        assert_eq!(predicted.status, Status::Ok);
        let distribution = predicted.output["distribution"].as_array().unwrap();
        assert_eq!(distribution.len(), 5);
        let sum: f64 = distribution.iter().map(|value| value.as_f64().unwrap()).sum();
        assert!((sum - 1.0).abs() < 1e-9);
        let score_input = json!({
            "predictions": [{
                "targetKey": "t25",
                "predictAtMs": 25 * DAY_MS - 1,
                "targetFromMs": 25 * DAY_MS,
                "targetThroughMs": 25 * DAY_MS,
                "scale": "ordinal_0_4",
                "probabilities": distribution
            }],
            "labels": [{
                "targetKey": "t25",
                "actual": 0,
                "labelAvailableAtMs": 25 * DAY_MS
            }]
        });
        let scored = score(&payload("score", score_input)).unwrap();
        assert_eq!(scored.status, Status::Ok);
        assert!(scored.metrics["meanOrdinalLogLoss"].as_f64().unwrap().is_finite());
    }
}
