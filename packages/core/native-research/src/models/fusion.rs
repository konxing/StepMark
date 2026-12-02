use std::collections::{BTreeSet, HashMap};

use serde_json::{json, Map, Value};

use crate::models::common::{
    budget_exceeded, finite_or_null, insufficient, invalid, DAY_MS,
};
use crate::protocol::{
    canonical_hash, optional_f64, parse_distribution, reject_unknown_fields,
    require_array, require_i64, require_object, require_string, verify_config_hash, CommonPayload,
    ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{block_bootstrap, mean, ordered_log_loss};

const TARGET_FIELDS: &[&str] = &[
    "targetKey",
    "predictAtMs",
    "targetFromMs",
    "targetThroughMs",
    "scale",
    "actual",
    "labelAvailableAtMs",
    "candidates",
];

#[derive(Debug, Clone)]
struct Candidate {
    id: String,
    version: String,
    probabilities: Vec<f64>,
}

#[derive(Debug, Clone)]
struct FusionTarget {
    target_key: String,
    predict_at_ms: i64,
    target_from_ms: i64,
    target_through_ms: i64,
    scale: String,
    actual: Option<usize>,
    candidates: Vec<Candidate>,
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid("UNSUPPORTED_STAGE", "fusion supports select, predict and score")),
    }
}

fn parse_targets(
    value: &Value,
    require_labels: bool,
    as_of_ms: i64,
    tolerance: f64,
) -> Result<Vec<FusionTarget>, ModelError> {
    let array = require_array(value, "targets")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if array.is_empty() {
        return Err(invalid("INVALID_INPUT", "targets must not be empty"));
    }
    let mut targets = Vec::with_capacity(array.len());
    let mut seen_targets = std::collections::HashSet::new();
    for (index, item) in array.iter().enumerate() {
        let context = format!("targets[{index}]");
        let map = require_object(item, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(map, TARGET_FIELDS, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let target_key = require_string(map, "targetKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !seen_targets.insert(target_key.clone()) {
            return Err(invalid(
                "DUPLICATE_TARGET",
                format!("targetKey {target_key} appears more than once"),
            ));
        }
        let predict_at_ms = require_i64(map, "predictAtMs", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let target_from_ms = require_i64(map, "targetFromMs", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let target_through_ms = require_i64(map, "targetThroughMs", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !(predict_at_ms < target_from_ms && target_from_ms <= target_through_ms) {
            return Err(invalid(
                "INVALID_TARGET",
                format!("{context} must satisfy predictAtMs < targetFromMs <= targetThroughMs"),
            ));
        }
        let scale = require_string(map, "scale", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let length = match scale.as_str() {
            "ordinal_0_4" => 5,
            "binary" => 2,
            _ => {
                return Err(invalid(
                    "SCALE_MISMATCH",
                    format!("{context}.scale is not a supported distribution scale"),
                ))
            }
        };
        let actual = match map.get("actual") {
            None | Some(Value::Null) => None,
            Some(raw) => {
                let value = crate::protocol::value_to_i64(raw)
                    .map_err(|message| invalid("INVALID_LABEL", message))?;
                if value < 0 || value as usize >= length {
                    return Err(invalid("LABEL_OUT_OF_SCALE", format!("{context}.actual is outside its scale")));
                }
                Some(value as usize)
            }
        };
        let label_available_at_ms = match map.get("labelAvailableAtMs") {
            None | Some(Value::Null) => None,
            Some(raw) => Some(
                crate::protocol::value_to_i64(raw)
                    .map_err(|message| invalid("INVALID_LABEL", message))?,
            ),
        };
        if require_labels {
            let actual = actual.ok_or_else(|| {
                invalid("MISSING_LABEL", format!("{context}.actual is required"))
            })?;
            let _ = actual;
            let available = label_available_at_ms.ok_or_else(|| {
                invalid(
                    "MISSING_LABEL_TIME",
                    format!("{context}.labelAvailableAtMs is required"),
                )
            })?;
            if available < target_from_ms {
                return Err(invalid(
                    "LABEL_BEFORE_TARGET",
                    format!("{context} label was available before targetFromMs"),
                ));
            }
            if available > as_of_ms {
                return Err(invalid(
                    "FUTURE_LABEL",
                    format!("{context} label was not available at asOfMs"),
                ));
            }
        }
        let candidates_raw = require_array(
            map.get("candidates")
                .ok_or_else(|| invalid("INVALID_INPUT", format!("{context}.candidates is required")))?,
            "candidates",
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        if candidates_raw.is_empty() {
            return Err(invalid(
                "INVALID_INPUT",
                format!("{context}.candidates must not be empty"),
            ));
        }
        let mut candidates = Vec::with_capacity(candidates_raw.len());
        let mut seen_candidates = std::collections::HashSet::new();
        for (candidate_index, raw) in candidates_raw.iter().enumerate() {
            let candidate_context = format!("{context}.candidates[{candidate_index}]");
            let candidate_map = require_object(raw, &candidate_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            reject_unknown_fields(
                candidate_map,
                &[
                    "candidateId",
                    "candidateVersion",
                    "generatedAtMs",
                    "probabilities",
                ],
                &candidate_context,
            )
            .map_err(|message| invalid("INVALID_INPUT", message))?;
            let id = require_string(candidate_map, "candidateId", &candidate_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            if !seen_candidates.insert(id.clone()) {
                return Err(invalid(
                    "DUPLICATE_CANDIDATE",
                    format!("candidate {id} appears more than once for {target_key}"),
                ));
            }
            let version = require_string(candidate_map, "candidateVersion", &candidate_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            let generated_at_ms = require_i64(candidate_map, "generatedAtMs", &candidate_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            if generated_at_ms > predict_at_ms {
                return Err(invalid(
                    "FUTURE_CANDIDATE",
                    format!("candidate {id} was generated after predictAtMs"),
                ));
            }
            let probabilities = candidate_map
                .get("probabilities")
                .ok_or_else(|| invalid("MISSING_PROBABILITIES", "probabilities is required"))
                .and_then(|value| {
                    parse_distribution(value, length, tolerance, &format!("{candidate_context}.probabilities"))
                        .map_err(|message| invalid("INVALID_DISTRIBUTION", message))
                })?;
            candidates.push(Candidate {
                id,
                version,
                probabilities,
            });
        }
        targets.push(FusionTarget {
            target_key,
            predict_at_ms,
            target_from_ms,
            target_through_ms,
            scale,
            actual,
            candidates,
        });
    }
    targets.sort_by(|a, b| {
        a.target_from_ms
            .cmp(&b.target_from_ms)
            .then_with(|| a.target_key.cmp(&b.target_key))
    });
    Ok(targets)
}

fn candidate_layout(targets: &[FusionTarget]) -> Result<Vec<String>, ModelError> {
    let first = &targets[0].candidates;
    let ids: Vec<String> = first.iter().map(|candidate| candidate.id.clone()).collect();
    let versions: HashMap<&str, &str> = first
        .iter()
        .map(|candidate| (candidate.id.as_str(), candidate.version.as_str()))
        .collect();
    for target in targets {
        let target_ids: BTreeSet<&str> = target
            .candidates
            .iter()
            .map(|candidate| candidate.id.as_str())
            .collect();
        let expected: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
        if target_ids != expected {
            return Err(invalid(
                "CANDIDATE_SET_MISMATCH",
                format!("target {} does not share the same candidate set", target.target_key),
            ));
        }
        for candidate in &target.candidates {
            if versions.get(candidate.id.as_str()) != Some(&candidate.version.as_str()) {
                return Err(invalid(
                    "CANDIDATE_VERSION_MISMATCH",
                    format!(
                        "candidate {} has inconsistent versions across targets",
                        candidate.id
                    ),
                ));
            }
        }
        if target.scale != targets[0].scale {
            return Err(invalid(
                "SCALE_MISMATCH",
                "all fused targets must share one scale",
            ));
        }
    }
    Ok(ids)
}

fn candidate_probabilities(target: &FusionTarget, ids: &[String]) -> Vec<Vec<f64>> {
    ids.iter()
        .map(|id| {
            target
                .candidates
                .iter()
                .find(|candidate| candidate.id == *id)
                .map(|candidate| candidate.probabilities.clone())
                .unwrap_or_default()
        })
        .collect()
}

fn mixture(target: &FusionTarget, ids: &[String], weights: &[f64]) -> Result<Vec<f64>, ModelError> {
    let length = match target.scale.as_str() {
        "ordinal_0_4" => 5,
        _ => 2,
    };
    let rows = candidate_probabilities(target, ids);
    let mut out = vec![0.0_f64; length];
    for (weight, row) in weights.iter().zip(rows.iter()) {
        for (slot, probability) in out.iter_mut().zip(row.iter()) {
            *slot += weight * probability;
        }
    }
    let total: f64 = out.iter().sum();
    if !total.is_finite() || total <= 0.0 {
        return Err(invalid("INVALID_DISTRIBUTION", "mixture has no mass"));
    }
    for value in &mut out {
        *value /= total;
    }
    Ok(out)
}

fn log_loss(target: &FusionTarget, ids: &[String], weights: &[f64]) -> Result<f64, ModelError> {
    let actual = target
        .actual
        .ok_or_else(|| invalid("MISSING_LABEL", "target has no label"))?;
    let distribution = mixture(target, ids, weights)?;
    ordered_log_loss(actual, &distribution)
        .map_err(|message| invalid("INVALID_DISTRIBUTION", message))
}

fn mean_loss(
    targets: &[&FusionTarget],
    ids: &[String],
    weights: &[f64],
) -> Result<f64, ModelError> {
    let mut total = 0.0;
    for target in targets {
        total += log_loss(target, ids, weights)?;
    }
    Ok(total / targets.len() as f64)
}

fn regularizer(weights: &[f64], strength: f64) -> f64 {
    strength * weights.iter().map(|weight| weight * weight).sum::<f64>()
}

fn objective(
    targets: &[&FusionTarget],
    ids: &[String],
    weights: &[f64],
    strength: f64,
) -> Result<f64, ModelError> {
    Ok(mean_loss(targets, ids, weights)? + regularizer(weights, strength))
}

fn project_simplex(values: &mut [f64]) {
    let length = values.len() as f64;
    let total: f64 = values.iter().sum();
    if total <= 0.0 {
        let equal = 1.0 / length;
        for value in values.iter_mut() {
            *value = equal;
        }
        return;
    }
    for value in values.iter_mut() {
        *value = value.max(0.0) / total;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| b.partial_cmp(a).unwrap_or(std::cmp::Ordering::Equal));
    let mut cumulative = 0.0;
    let mut rho = 0_usize;
    for (index, value) in sorted.iter().enumerate() {
        cumulative += value;
        if value - (cumulative - 1.0) / (index as f64 + 1.0) > 0.0 {
            rho = index;
        }
    }
    let theta = (sorted[..=rho].iter().sum::<f64>() - 1.0) / (rho as f64 + 1.0);
    for value in values.iter_mut() {
        *value = (*value - theta).max(0.0);
    }
}

fn learn_weights(
    targets: &[&FusionTarget],
    ids: &[String],
    strength: f64,
    max_iterations: usize,
) -> Result<Vec<f64>, ModelError> {
    let count = ids.len();
    let mut weights = vec![1.0 / count as f64; count];
    let mut best = weights.clone();
    let mut best_objective = objective(targets, ids, &weights, strength)?;
    let mut round = 0;
    while round < max_iterations.min(400) {
        round += 1;
        let mut improved = false;
        for source in 0..count {
            for destination in 0..count {
                if source == destination {
                    continue;
                }
                for fraction in [0.5, 0.25, 0.1, 0.05, 0.02] {
                    if weights[source] < 1e-9 {
                        continue;
                    }
                    let mut candidate = weights.clone();
                    let move_mass = candidate[source] * fraction;
                    candidate[source] -= move_mass;
                    candidate[destination] += move_mass;
                    project_simplex(&mut candidate);
                    let loss = objective(targets, ids, &candidate, strength)?;
                    if loss < best_objective - 1e-12 {
                        best_objective = loss;
                        best = candidate.clone();
                        weights = candidate;
                        improved = true;
                    }
                }
            }
        }
        if !improved {
            break;
        }
    }
    Ok(best)
}

fn split_index(targets: &[FusionTarget], fraction: f64) -> usize {
    if targets.len() < 2 {
        return targets.len();
    }
    let target = ((targets.len() as f64) * fraction).floor() as usize;
    let mut boundary = target.clamp(1, targets.len() - 1);
    while boundary < targets.len()
        && targets[boundary].target_from_ms.div_euclid(DAY_MS)
            == targets[boundary - 1].target_from_ms.div_euclid(DAY_MS)
    {
        boundary += 1;
    }
    boundary
}

fn parse_split(map: &Map<String, Value>) -> Result<(f64, f64), ModelError> {
    let fraction = match map.get("split") {
        None | Some(Value::Null) => 0.5,
        Some(raw) => {
            let split = require_object(raw, "split")
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            reject_unknown_fields(split, &["trainFraction"], "split")
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            optional_f64(split, "trainFraction", "split")
                .map_err(|message| invalid("INVALID_INPUT", message))?
                .unwrap_or(0.5)
        }
    };
    if !(0.3..=0.7).contains(&fraction) {
        return Err(invalid("INVALID_INPUT", "split.trainFraction must be 0.3-0.7"));
    }
    let strength = optional_f64(map, "ridgeStrength", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.01);
    if !(0.0..=10.0).contains(&strength) {
        return Err(invalid("INVALID_INPUT", "ridgeStrength must be within 0-10"));
    }
    Ok((fraction, strength))
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &["targets", "incumbentId", "split", "ridgeStrength", "probabilityTolerance"],
    )?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    let targets = parse_targets(
        map.get("targets")
            .ok_or_else(|| invalid("INVALID_INPUT", "targets is required"))?,
        true,
        payload.as_of_ms,
        tolerance,
    )?;
    if targets.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "targets exceed maxObservations",
        ));
    }
    let incumbent_id = require_string(map, "incumbentId", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let ids = candidate_layout(&targets)?;
    if ids.len() < 2 {
        return Err(insufficient(
            "INSUFFICIENT_CANDIDATES",
            "fusion needs at least two candidate distributions",
        ));
    }
    if ids.len() > payload.budget.max_candidates {
        return Err(budget_exceeded(
            "CANDIDATE_BUDGET_EXCEEDED",
            "candidate count exceeds maxCandidates",
        ));
    }
    if !ids.contains(&incumbent_id) {
        return Err(invalid(
            "INCUMBENT_MISSING",
            "incumbentId is not part of the candidate set",
        ));
    }
    let (fraction, strength) = parse_split(map)?;
    let boundary = split_index(&targets, fraction);
    if boundary < 8 || targets.len() - boundary < 8 {
        return Err(insufficient(
            "INSUFFICIENT_TARGETS",
            "fusion needs at least 8 training and 8 future targets",
        ));
    }
    let train: Vec<&FusionTarget> = targets[..boundary].iter().collect();
    let weights = learn_weights(&train, &ids, strength, payload.budget.max_iterations)?;
    let equal = vec![1.0 / ids.len() as f64; ids.len()];
    let incumbent_index = ids
        .iter()
        .position(|id| id == &incumbent_id)
        .ok_or_else(|| invalid("INCUMBENT_MISSING", "incumbent missing"))?;
    let mut one_hot = vec![0.0_f64; ids.len()];
    one_hot[incumbent_index] = 1.0;
    let mut per_candidate = Vec::new();
    for (index, id) in ids.iter().enumerate() {
        let mut one = vec![0.0_f64; ids.len()];
        one[index] = 1.0;
        per_candidate.push(json!({
            "candidateId": id,
            "trainingLogLoss": finite_or_null(mean_loss(&train, &ids, &one)?)
        }));
    }
    let best_single_index = ids
        .iter()
        .enumerate()
        .min_by(|(_, a), (_, b)| {
            let loss_a = mean_loss(&train, &ids, &{
                let mut one = vec![0.0_f64; ids.len()];
                let index = ids.iter().position(|id| id == *a).unwrap_or(0);
                one[index] = 1.0;
                one
            });
            let loss_b = mean_loss(&train, &ids, &{
                let mut one = vec![0.0_f64; ids.len()];
                let index = ids.iter().position(|id| id == *b).unwrap_or(0);
                one[index] = 1.0;
                one
            });
            loss_a
                .unwrap_or(f64::INFINITY)
                .partial_cmp(&loss_b.unwrap_or(f64::INFINITY))
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|(index, _)| index)
        .unwrap_or(0);
    let best_single_id = ids[best_single_index].clone();
    let learned_loss = mean_loss(&train, &ids, &weights)?;
    let equal_loss = mean_loss(&train, &ids, &equal)?;
    let incumbent_loss = mean_loss(&train, &ids, &one_hot)?;
    let train_end_ms = train.last().map(|target| target.target_through_ms).unwrap_or(0);
    let locked_core = json!({
        "candidateIds": ids,
        "weights": weights,
        "incumbentId": incumbent_id,
        "bestSingleId": best_single_id,
        "ridgeStrength": strength,
        "trainFraction": fraction,
        "trainEndMs": train_end_ms,
        "method": "simplex_coordinate_descent_v1"
    });
    let config_hash = canonical_hash(&locked_core);
    let mut locked = locked_core.clone();
    if let Some(object) = locked.as_object_mut() {
        object.insert("configHash".to_string(), json!(config_hash));
    }
    let output = json!({
        "locked": locked,
        "configHash": config_hash,
        "trainingMetrics": {
            "targets": train.len(),
            "learnedLogLoss": finite_or_null(learned_loss),
            "equalWeightLogLoss": finite_or_null(equal_loss),
            "incumbentLogLoss": finite_or_null(incumbent_loss),
            "bestSingleId": best_single_id,
            "perCandidate": per_candidate
        },
        "weights": ids
            .iter()
            .zip(weights.iter())
            .map(|(id, weight)| json!({"candidateId": id, "weight": finite_or_null(*weight)}))
            .collect::<Vec<_>>(),
        "nonNegative": weights.iter().all(|weight| *weight >= -1e-12),
        "sumToOne": (weights.iter().sum::<f64>() - 1.0).abs() <= 1e-6,
        "selectionOnly": "weights use the training window only; future labels neither selected nor regularized them"
    });
    let metrics = json!({
        "trainingTargets": train.len(),
        "candidates": ids.len(),
        "learnedLogLoss": finite_or_null(learned_loss),
        "incumbentLogLoss": finite_or_null(incumbent_loss),
        "ridgeStrength": strength
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        metrics,
        json!({"trainFraction": fraction, "selectedBestSingle": best_single_id}),
    ))
}

type LockedFusion = (Vec<String>, Vec<f64>, String, String, i64);

fn parse_locked(map: &Map<String, Value>) -> Result<LockedFusion, ModelError> {
    let locked_map = require_object(
        map.get("locked")
            .ok_or_else(|| invalid("INVALID_INPUT", "locked is required"))?,
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    reject_unknown_fields(
        locked_map,
        &[
            "candidateIds",
            "weights",
            "incumbentId",
            "bestSingleId",
            "ridgeStrength",
            "trainFraction",
            "trainEndMs",
            "method",
            "configHash",
        ],
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let ids_raw = require_array(
        locked_map
            .get("candidateIds")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.candidateIds is required"))?,
        "candidateIds",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let mut ids = Vec::new();
    for raw in ids_raw {
        ids.push(
            raw.as_str()
                .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "candidateIds must be strings"))?
                .to_string(),
        );
    }
    let weights_raw = require_array(
        locked_map
            .get("weights")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.weights is required"))?,
        "weights",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let mut weights = Vec::new();
    for raw in weights_raw {
        let value = raw
            .as_f64()
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "weights must be numbers"))?;
        if !value.is_finite() || value < 0.0 {
            return Err(invalid(
                "INVALID_LOCKED_CONFIG",
                "weights must be finite and non-negative",
            ));
        }
        weights.push(value);
    }
    if ids.len() != weights.len() || ids.len() < 2 {
        return Err(invalid(
            "INVALID_LOCKED_CONFIG",
            "candidateIds and weights must have matching length >= 2",
        ));
    }
    if (weights.iter().sum::<f64>() - 1.0).abs() > 1e-6 {
        return Err(invalid("INVALID_LOCKED_CONFIG", "weights must sum to 1"));
    }
    let incumbent_id = require_string(locked_map, "incumbentId", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let best_single_id = require_string(locked_map, "bestSingleId", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let train_end_ms = require_i64(locked_map, "trainEndMs", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let ridge_strength = crate::protocol::require_f64(locked_map, "ridgeStrength", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let train_fraction = crate::protocol::require_f64(locked_map, "trainFraction", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let method = require_string(locked_map, "method", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let locked_core = json!({
        "candidateIds": ids,
        "weights": weights,
        "incumbentId": incumbent_id,
        "bestSingleId": best_single_id,
        "ridgeStrength": ridge_strength,
        "trainFraction": train_fraction,
        "trainEndMs": train_end_ms,
        "method": method
    });
    verify_config_hash(locked_map, &locked_core)?;
    Ok((ids, weights, incumbent_id, best_single_id, train_end_ms))
}

fn check_candidate_ids(targets: &[FusionTarget], ids: &[String]) -> Result<(), ModelError> {
    let locked: BTreeSet<&str> = ids.iter().map(String::as_str).collect();
    for target in targets {
        let available: BTreeSet<&str> = target
            .candidates
            .iter()
            .map(|candidate| candidate.id.as_str())
            .collect();
        if available != locked {
            return Err(invalid(
                "CANDIDATE_SET_MISMATCH",
                format!(
                    "target {} does not match the locked candidate set",
                    target.target_key
                ),
            ));
        }
    }
    Ok(())
}

fn predict(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &["targets", "locked", "probabilityTolerance"],
    )?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    let targets = parse_targets(
        map.get("targets")
            .ok_or_else(|| invalid("INVALID_INPUT", "targets is required"))?,
        false,
        payload.as_of_ms,
        tolerance,
    )?;
    let (ids, weights, _incumbent, _best, _train_end) = parse_locked(map)?;
    check_candidate_ids(&targets, &ids)?;
    let mut outputs = Vec::new();
    for target in &targets {
        let distribution = mixture(target, &ids, &weights)?;
        outputs.push(json!({
            "targetKey": target.target_key,
            "predictAtMs": target.predict_at_ms,
            "targetFromMs": target.target_from_ms,
            "targetThroughMs": target.target_through_ms,
            "scale": target.scale,
            "distribution": distribution,
            "mass": finite_or_null(distribution.iter().sum::<f64>())
        }));
    }
    let output = json!({
        "predictions": outputs,
        "weights": ids
            .iter()
            .zip(weights.iter())
            .map(|(id, weight)| json!({"candidateId": id, "weight": finite_or_null(*weight)}))
            .collect::<Vec<_>>()
    });
    Ok(Outcome::new(Status::Ok, output, json!({}), json!({})))
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &["targets", "locked", "probabilityTolerance"],
    )?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    let targets = parse_targets(
        map.get("targets")
            .ok_or_else(|| invalid("INVALID_INPUT", "targets is required"))?,
        true,
        payload.as_of_ms,
        tolerance,
    )?;
    if targets.len() > payload.budget.max_observations {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "targets exceed maxObservations",
        ));
    }
    let (ids, weights, incumbent_id, best_single_id, train_end_ms) = parse_locked(map)?;
    check_candidate_ids(&targets, &ids)?;
    let future: Vec<&FusionTarget> = targets
        .iter()
        .filter(|target| target.target_from_ms > train_end_ms)
        .collect();
    if future.len() < 8 {
        return Err(insufficient(
            "INSUFFICIENT_FUTURE_TARGETS",
            "fusion scoring needs at least 8 future labelled targets",
        ));
    }
    let incumbent_index = ids
        .iter()
        .position(|id| id == &incumbent_id)
        .ok_or_else(|| invalid("INCUMBENT_MISSING", "incumbentId is not locked"))?;
    let best_index = ids
        .iter()
        .position(|id| id == &best_single_id)
        .ok_or_else(|| invalid("BEST_SINGLE_MISSING", "bestSingleId is not locked"))?;
    let mut incumbent = vec![0.0_f64; ids.len()];
    incumbent[incumbent_index] = 1.0;
    let mut best = vec![0.0_f64; ids.len()];
    best[best_index] = 1.0;
    let equal = vec![1.0 / ids.len() as f64; ids.len()];
    let incumbent_loss = mean_loss(&future, &ids, &incumbent)?;
    let best_loss = mean_loss(&future, &ids, &best)?;
    let equal_loss = mean_loss(&future, &ids, &equal)?;
    let learned_loss = mean_loss(&future, &ids, &weights)?;
    let improvements: Vec<f64> = future
        .iter()
        .map(|target| {
            let baseline = log_loss(target, &ids, &incumbent)?;
            let candidate = log_loss(target, &ids, &weights)?;
            Ok(baseline - candidate)
        })
        .collect::<Result<Vec<f64>, ModelError>>()?;
    let block = (improvements.len() / 4).clamp(2, 7);
    let iterations = payload.budget.max_iterations.min(2000);
    if iterations < 200 {
        return Err(budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 200 for the paired bootstrap",
        ));
    }
    let interval = block_bootstrap(&improvements, block, iterations, payload.seed);
    let improvement = mean(&improvements);
    let improves = improvement > 0.0 && interval.is_some_and(|(low, _)| low > 0.0);
    let output = json!({
        "futureTargets": future.len(),
        "outerMetrics": {
            "learnedLogLoss": finite_or_null(learned_loss),
            "incumbentLogLoss": finite_or_null(incumbent_loss),
            "bestSingleLogLoss": finite_or_null(best_loss),
            "equalWeightLogLoss": finite_or_null(equal_loss),
            "bestSingleId": best_single_id
        },
        "improvementOverIncumbent": finite_or_null(improvement),
        "improvementInterval95": interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
        "improvesIncumbent": improves,
        "weightsFrozen": true,
        "comparisonPolicy": "outer window compares the frozen learned mixture with the incumbent, the pre-selected best single model and an equal-weight blend"
    });
    let metrics = json!({
        "futureTargets": future.len(),
        "learnedLogLoss": finite_or_null(learned_loss),
        "incumbentLogLoss": finite_or_null(incumbent_loss),
        "bestSingleLogLoss": finite_or_null(best_loss),
        "equalWeightLogLoss": finite_or_null(equal_loss),
        "improvementOverIncumbent": finite_or_null(improvement),
        "improvesIncumbent": improves
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        metrics,
        json!({"bootstrapIterations": iterations, "trainEndMs": train_end_ms}),
    ))
}