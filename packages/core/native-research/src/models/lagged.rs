use std::collections::{BTreeMap, HashMap};

use serde_json::{json, Map, Value};

use crate::models::common::{
    budget_exceeded, finite_or_null, insufficient, invalid, DAY_MS,
};
use crate::protocol::{
    canonical_hash, locked_config_core, optional_bool, optional_f64, optional_i64, optional_string,
    reject_unknown_fields, require_array, require_object, require_string, value_to_f64,
    verify_config_hash, CommonPayload, ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{cluster_bootstrap, mean, median};

const BASELINE_FEATURES: [&str; 5] = [
    "lastAbility",
    "meanPastAbility",
    "medianPastAbility",
    "difficultyOrdinal",
    "timeTrendDays",
];
const ENHANCED_FEATURES: [&str; 7] = [
    "lastAbility",
    "meanPastAbility",
    "medianPastAbility",
    "difficultyOrdinal",
    "timeTrendDays",
    "habitMean",
    "habitLogCount",
];

#[derive(Debug, Clone)]
struct TargetRow {
    participant_key: String,
    target_key: String,
    task_id: String,
    occurred_at_ms: i64,
    available_at_ms: i64,
    ability_level: usize,
    difficulty: String,
}

#[derive(Debug, Clone)]
struct HabitRow {
    participant_key: String,
    occurred_at_ms: i64,
    available_at_ms: i64,
    value: f64,
    task_id: Option<String>,
}

#[derive(Debug, Clone)]
struct Features {
    participant_key: String,
    occurred_at_ms: i64,
    actual: f64,
    baseline: Vec<f64>,
    enhanced: Vec<f64>,
    habit_count: usize,
}

#[derive(Debug, Clone)]
struct RidgeModel {
    coefficients: Vec<f64>,
    means: Vec<f64>,
    sds: Vec<f64>,
}

impl RidgeModel {
    fn predict(&self, features: &[f64]) -> f64 {
        let mut value = self.coefficients[0];
        for (index, feature) in features.iter().enumerate() {
            let sd = if self.sds[index] > 0.0 {
                self.sds[index]
            } else {
                1.0
            };
            value += self.coefficients[index + 1] * ((feature - self.means[index]) / sd);
        }
        value
    }
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "score" => score(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "lagged supports select and score",
        )),
    }
}

fn parse_targets(value: &Value) -> Result<Vec<TargetRow>, String> {
    let array = require_array(value, "observations")?;
    let mut out = Vec::with_capacity(array.len());
    for (index, row) in array.iter().enumerate() {
        let context = format!("observations[{index}]");
        let map = require_object(row, &context)?;
        reject_unknown_fields(
            map,
            &[
                "participantKey",
                "targetKey",
                "taskId",
                "occurredAtMs",
                "availableAtMs",
                "abilityLevel",
                "difficulty",
                "assistance",
                "independentContribution",
                "reviewStatus",
                "seriesKey",
                "targetScale",
            ],
            &context,
        )?;
        let participant_key = require_string(map, "participantKey", &context)?;
        let target_key = require_string(map, "targetKey", &context)?;
        let task_id = require_string(map, "taskId", &context)?;
        let occurred_at_ms = crate::protocol::require_i64(map, "occurredAtMs", &context)?;
        let available_at_ms = crate::protocol::require_i64(map, "availableAtMs", &context)?;
        if occurred_at_ms < 0 || available_at_ms < occurred_at_ms {
            return Err(format!(
                "{context} must satisfy 0 <= occurredAtMs <= availableAtMs"
            ));
        }
        let ability_level = crate::protocol::require_i64(map, "abilityLevel", &context)?;
        if !(0..=4).contains(&ability_level) {
            return Err(format!("{context}.abilityLevel must be 0-4"));
        }
        let difficulty = require_string(map, "difficulty", &context)?;
        if !matches!(difficulty.as_str(), "easy" | "moderate" | "hard") {
            return Err(format!("{context}.difficulty must be easy, moderate or hard"));
        }
        if let Some(assistance) = optional_string(map, "assistance", &context)? {
            if matches!(assistance.as_str(), "ai_assisted" | "delegated") {
                continue;
            }
        }
        if optional_bool(map, "independentContribution", &context)? == Some(false) {
            continue;
        }
        if matches!(
            optional_string(map, "reviewStatus", &context)?.as_deref(),
            Some("provisional") | Some("rejected")
        ) {
            continue;
        }
        if let Some(scale) = optional_string(map, "targetScale", &context)? {
            if scale != "ordinal_0_4" {
                return Err(format!("{context}.targetScale must be ordinal_0_4"));
            }
        }
        out.push(TargetRow {
            participant_key,
            target_key,
            task_id,
            occurred_at_ms,
            available_at_ms,
            ability_level: ability_level as usize,
            difficulty,
        });
    }
    Ok(out)
}

fn parse_habit(value: &Value, indicator: &str) -> Result<Vec<HabitRow>, String> {
    let array = require_array(value, "habit")?;
    let mut out = Vec::with_capacity(array.len());
    for (index, row) in array.iter().enumerate() {
        let context = format!("habit[{index}]");
        let map = require_object(row, &context)?;
        reject_unknown_fields(
            map,
            &[
                "participantKey",
                "occurredAtMs",
                "availableAtMs",
                "value",
                "taskId",
                "source",
            ],
            &context,
        )?;
        let participant_key = require_string(map, "participantKey", &context)?;
        let occurred_at_ms = crate::protocol::require_i64(map, "occurredAtMs", &context)?;
        let available_at_ms = crate::protocol::require_i64(map, "availableAtMs", &context)?;
        if occurred_at_ms < 0 || available_at_ms < occurred_at_ms {
            return Err(format!(
                "{context} must satisfy 0 <= occurredAtMs <= availableAtMs"
            ));
        }
        let raw_value = map
            .get("value")
            .ok_or_else(|| format!("{context}.value is required"))?;
        let value = value_to_f64(raw_value)?;
        if indicator == "practice_volume" {
            if value < 0.0 {
                return Err(format!("{context}.value must be non-negative"));
            }
        } else if !(0.0..=4.0).contains(&value) || value.fract() != 0.0 {
            return Err(format!(
                "{context}.value must be an integer 0-4 for {indicator}"
            ));
        }
        out.push(HabitRow {
            participant_key,
            occurred_at_ms,
            available_at_ms,
            value,
            task_id: optional_string(map, "taskId", &context)?,
        });
    }
    Ok(out)
}

fn difficulty_ordinal(value: &str) -> f64 {
    match value {
        "easy" => 0.0,
        "moderate" => 1.0,
        _ => 2.0,
    }
}

fn lag_hits(
    target: &TargetRow,
    habit: &[HabitRow],
    lag_days: i64,
    window_days: i64,
) -> (f64, f64, usize) {
    let predict_at = target.occurred_at_ms - 1;
    let end = target.occurred_at_ms - lag_days * DAY_MS;
    let start = end - window_days * DAY_MS;
    let mut values = Vec::new();
    for row in habit {
        if row.participant_key != target.participant_key {
            continue;
        }
        if row.available_at_ms > predict_at {
            continue;
        }
        if row.occurred_at_ms < start || row.occurred_at_ms >= end {
            continue;
        }
        if row.task_id.as_deref() == Some(target.task_id.as_str()) {
            continue;
        }
        values.push(row.value);
    }
    if values.is_empty() {
        (0.0, 0.0, 0)
    } else {
        let total: f64 = values.iter().sum();
        (total / values.len() as f64, (values.len() as f64).ln_1p(), values.len())
    }
}

fn build_features(
    targets: &[TargetRow],
    habit: &[HabitRow],
    lag_days: i64,
    window_days: i64,
    as_of_ms: i64,
) -> Vec<Features> {
    let mut sorted: Vec<&TargetRow> = targets.iter().collect();
    sorted.sort_by(|a, b| {
        a.occurred_at_ms
            .cmp(&b.occurred_at_ms)
            .then_with(|| a.participant_key.cmp(&b.participant_key))
            .then_with(|| a.target_key.cmp(&b.target_key))
    });
    let mut first_seen: HashMap<&str, i64> = HashMap::new();
    for target in &sorted {
        first_seen
            .entry(target.participant_key.as_str())
            .or_insert(target.occurred_at_ms);
    }
    let mut output = Vec::new();
    for target in sorted {
        if target.available_at_ms > as_of_ms {
            continue;
        }
        let predict_at = target.occurred_at_ms - 1;
        let mut past: Vec<&TargetRow> = targets
            .iter()
            .filter(|row| {
                row.participant_key == target.participant_key
                    && row.occurred_at_ms < predict_at
                    && row.available_at_ms <= predict_at
            })
            .collect();
        if past.is_empty() {
            continue;
        }
        past.sort_by_key(|row| row.occurred_at_ms);
        let last = past.last().map(|row| row.ability_level as f64).unwrap_or(0.0);
        let past_values: Vec<f64> = past.iter().map(|row| row.ability_level as f64).collect();
        let past_mean = mean(&past_values);
        let past_median = median(&past_values).unwrap_or(past_mean);
        let first = *first_seen
            .get(target.participant_key.as_str())
            .unwrap_or(&target.occurred_at_ms);
        let trend_days = (target.occurred_at_ms - first) as f64 / DAY_MS as f64;
        let difficulty = difficulty_ordinal(&target.difficulty);
        let (habit_mean, habit_log_count, habit_count) =
            lag_hits(target, habit, lag_days, window_days);
        output.push(Features {
            participant_key: target.participant_key.clone(),
            occurred_at_ms: target.occurred_at_ms,
            actual: target.ability_level as f64,
            baseline: vec![last, past_mean, past_median, difficulty, trend_days],
            enhanced: vec![
                last,
                past_mean,
                past_median,
                difficulty,
                trend_days,
                habit_mean,
                habit_log_count,
            ],
            habit_count,
        });
    }
    output
}

fn solve_ridge(features: &[Vec<f64>], y: &[f64], alpha: f64) -> Result<RidgeModel, String> {
    if features.is_empty() || features.len() != y.len() {
        return Err("empty regression sample".to_string());
    }
    let dimension = features[0].len();
    let mut means = vec![0.0_f64; dimension];
    let mut sds = vec![1.0_f64; dimension];
    for (index, column) in means.iter_mut().enumerate() {
        *column = mean(&features.iter().map(|row| row[index]).collect::<Vec<_>>());
    }
    for (index, column) in sds.iter_mut().enumerate() {
        let values: Vec<f64> = features
            .iter()
            .map(|row| (row[index] - means[index]).powi(2))
            .collect();
        let sd = (mean(&values)).sqrt();
        *column = if sd > 1e-12 { sd } else { 1.0 };
    }
    let design: Vec<Vec<f64>> = features
        .iter()
        .map(|row| {
            let mut z = Vec::with_capacity(dimension + 1);
            z.push(1.0);
            for index in 0..dimension {
                z.push((row[index] - means[index]) / sds[index]);
            }
            z
        })
        .collect();
    let width = dimension + 1;
    let mut matrix = vec![vec![0.0_f64; width]; width];
    let mut rhs = vec![0.0_f64; width];
    for (row, outcome) in design.iter().zip(y.iter()) {
        for i in 0..width {
            rhs[i] += row[i] * outcome;
            for j in 0..width {
                matrix[i][j] += row[i] * row[j];
            }
        }
    }
    matrix[0][0] += 1e-9;
    for (index, row) in matrix.iter_mut().enumerate().skip(1) {
        row[index] += alpha;
    }
    for pivot in 0..width {
        let mut best = pivot;
        for row in pivot + 1..width {
            if matrix[row][pivot].abs() > matrix[best][pivot].abs() {
                best = row;
            }
        }
        if matrix[best][pivot].abs() < 1e-12 {
            return Err("singular ridge system".to_string());
        }
        if best != pivot {
            matrix.swap(best, pivot);
            rhs.swap(best, pivot);
        }
        let divisor = matrix[pivot][pivot];
        for value in matrix[pivot].iter_mut().skip(pivot) {
            *value /= divisor;
        }
        rhs[pivot] /= divisor;
        for row in 0..width {
            if row == pivot {
                continue;
            }
            let factor = matrix[row][pivot];
            if factor == 0.0 {
                continue;
            }
            for column in pivot..width {
                matrix[row][column] -= factor * matrix[pivot][column];
            }
            rhs[row] -= factor * rhs[pivot];
        }
    }
    Ok(RidgeModel {
        coefficients: rhs,
        means,
        sds,
    })
}

fn mse(predictions: &[f64], actuals: &[f64]) -> f64 {
    if predictions.is_empty() {
        return f64::NAN;
    }
    predictions
        .iter()
        .zip(actuals.iter())
        .map(|(prediction, actual)| (prediction - actual).powi(2))
        .sum::<f64>()
        / predictions.len() as f64
}

fn mae(predictions: &[f64], actuals: &[f64]) -> f64 {
    if predictions.is_empty() {
        return f64::NAN;
    }
    predictions
        .iter()
        .zip(actuals.iter())
        .map(|(prediction, actual)| (prediction - actual).abs())
        .sum::<f64>()
        / predictions.len() as f64
}

fn participant_equal_rmse(predictions: &[f64], actuals: &[f64], participants: &[String]) -> f64 {
    let mut per_person: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
    for ((prediction, actual), participant) in
        predictions.iter().zip(actuals.iter()).zip(participants.iter())
    {
        per_person
            .entry(participant.as_str())
            .or_default()
            .push((prediction - actual).powi(2));
    }
    if per_person.is_empty() {
        return f64::NAN;
    }
    let person_mse: Vec<f64> = per_person
        .values()
        .map(|values| values.iter().sum::<f64>() / values.len() as f64)
        .collect();
    mean(&person_mse).sqrt()
}

fn split_index(features: &[Features], fraction: f64) -> usize {
    if features.len() < 2 {
        return features.len();
    }
    let target = ((features.len() as f64) * fraction).floor() as usize;
    let mut boundary = target.clamp(1, features.len() - 1);
    while boundary < features.len()
        && features[boundary].occurred_at_ms.div_euclid(DAY_MS)
            == features[boundary - 1].occurred_at_ms.div_euclid(DAY_MS)
    {
        boundary += 1;
    }
    boundary
}

fn fit_models(
    train: &[&Features],
    alpha: f64,
) -> Result<(RidgeModel, RidgeModel), ModelError> {
    let baseline_rows: Vec<Vec<f64>> = train.iter().map(|row| row.baseline.clone()).collect();
    let enhanced_rows: Vec<Vec<f64>> = train.iter().map(|row| row.enhanced.clone()).collect();
    let outcomes: Vec<f64> = train.iter().map(|row| row.actual).collect();
    let baseline = solve_ridge(&baseline_rows, &outcomes, alpha)
        .map_err(|message| invalid("RIDGE_FIT_FAILED", message))?;
    let enhanced = solve_ridge(&enhanced_rows, &outcomes, alpha)
        .map_err(|message| invalid("RIDGE_FIT_FAILED", message))?;
    Ok((baseline, enhanced))
}

fn evaluate(
    rows: &[&Features],
    baseline: &RidgeModel,
    enhanced: &RidgeModel,
) -> (Vec<f64>, Vec<f64>, Vec<f64>, Vec<String>) {
    let mut base_predictions = Vec::new();
    let mut enhanced_predictions = Vec::new();
    let mut actuals = Vec::new();
    let mut participants = Vec::new();
    for row in rows {
        base_predictions.push(baseline.predict(&row.baseline));
        enhanced_predictions.push(enhanced.predict(&row.enhanced));
        actuals.push(row.actual);
        participants.push(row.participant_key.clone());
    }
    (base_predictions, enhanced_predictions, actuals, participants)
}

fn choose_lag(
    habit: &[HabitRow],
    targets: &[TargetRow],
    lag_candidates: &[i64],
    window_days: i64,
    alpha: f64,
    inner_fraction: f64,
    as_of_ms: i64,
) -> (Option<i64>, Vec<(i64, f64, usize)>) {
    let mut candidates = Vec::new();
    for lag in lag_candidates {
        let rebuilt = build_features(targets, habit, *lag, window_days, as_of_ms);
        let boundary = split_index(&rebuilt, inner_fraction);
        if boundary == 0 || boundary >= rebuilt.len() {
            continue;
        }
        let inner_train: Vec<&Features> = rebuilt[..boundary]
            .iter()
            .filter(|row| row.habit_count > 0)
            .collect();
        let inner_test: Vec<&Features> = rebuilt[boundary..]
            .iter()
            .filter(|row| row.habit_count > 0)
            .collect();
        if inner_train.len() < 4 || inner_test.is_empty() {
            continue;
        }
        let Ok((baseline, enhanced)) = fit_models(&inner_train, alpha) else {
            continue;
        };
        let (base_predictions, enhanced_predictions, actuals, _) =
            evaluate(&inner_test, &baseline, &enhanced);
        let loss = mse(&enhanced_predictions, &actuals);
        let baseline_loss = mse(&base_predictions, &actuals);
        let _ = baseline_loss;
        candidates.push((*lag, loss, inner_test.len()));
    }
    if candidates.is_empty() {
        return (None, candidates);
    }
    let mut best = candidates[0];
    for candidate in candidates.iter().skip(1) {
        if candidate.1 < best.1 - 1e-12
            || ((candidate.1 - best.1).abs() <= 1e-12 && candidate.0 < best.0)
        {
            best = *candidate;
        }
    }
    (Some(best.0), candidates)
}

fn parse_split(
    map: &Map<String, Value>,
) -> Result<(f64, Vec<i64>, i64, f64), ModelError> {
    let Some(value) = map.get("split") else {
        return Ok((0.6, vec![0, 1, 2, 3, 5, 7, 10, 14], 7, 0.7));
    };
    if value.is_null() {
        return Ok((0.6, vec![0, 1, 2, 3, 5, 7, 10, 14], 7, 0.7));
    }
    let split = require_object(value, "split")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    reject_unknown_fields(
        split,
        &[
            "trainFraction",
            "lagCandidatesDays",
            "windowDays",
            "innerTrainFraction",
        ],
        "split",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let train_fraction = optional_f64(split, "trainFraction", "split")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.6);
    if !(0.3..=0.9).contains(&train_fraction) {
        return Err(invalid("INVALID_INPUT", "split.trainFraction must be 0.3-0.9"));
    }
    let lag_candidates = match split.get("lagCandidatesDays") {
        None | Some(Value::Null) => vec![0, 1, 2, 3, 5, 7, 10, 14],
        Some(raw) => {
            let array = require_array(raw, "split.lagCandidatesDays")
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            let mut out = Vec::new();
            for item in array {
                let lag = crate::protocol::value_to_i64(item)
                    .map_err(|message| invalid("INVALID_INPUT", message))?;
                if !(0..=60).contains(&lag) {
                    return Err(invalid("INVALID_INPUT", "lag days must be 0-60"));
                }
                if !out.contains(&lag) {
                    out.push(lag);
                }
            }
            out
        }
    };
    if lag_candidates.is_empty() {
        return Err(invalid("INVALID_INPUT", "lagCandidatesDays must not be empty"));
    }
    let window_days = optional_i64(split, "windowDays", "split")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(7);
    if !(1..=90).contains(&window_days) {
        return Err(invalid("INVALID_INPUT", "split.windowDays must be 1-90"));
    }
    let inner_fraction = optional_f64(split, "innerTrainFraction", "split")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.7);
    if !(0.4..=0.9).contains(&inner_fraction) {
        return Err(invalid(
            "INVALID_INPUT",
            "split.innerTrainFraction must be 0.4-0.9",
        ));
    }
    Ok((train_fraction, lag_candidates, window_days, inner_fraction))
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "abilityCode",
            "habitIndicator",
            "observations",
            "habit",
            "split",
            "ridgeStrength",
            "minimumTrainTargets",
        ],
    )?;
    let ability_code = require_string(map, "abilityCode", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let indicator = require_string(map, "habitIndicator", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if !matches!(indicator.as_str(), "initiation" | "execution" | "practice_volume") {
        return Err(invalid(
            "INVALID_INPUT",
            "habitIndicator must be initiation, execution or practice_volume",
        ));
    }
    let targets_value = map
        .get("observations")
        .ok_or_else(|| invalid("INVALID_INPUT", "observations is required"))?;
    let targets = parse_targets(targets_value)
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let habit_value = map
        .get("habit")
        .ok_or_else(|| invalid("INVALID_INPUT", "habit is required"))?;
    let habit = parse_habit(habit_value, &indicator)
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if targets.len() > payload.budget.max_observations
        || habit.len() > payload.budget.max_observations
    {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "observations or habit rows exceed maxObservations",
        ));
    }
    let (train_fraction, lag_candidates, window_days, inner_fraction) = parse_split(map)?;
    if lag_candidates.len() > payload.budget.max_candidates {
        return Err(budget_exceeded(
            "CANDIDATE_BUDGET_EXCEEDED",
            "lag candidates exceed maxCandidates",
        ));
    }
    let alpha = optional_f64(map, "ridgeStrength", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(1.0);
    if !(0.0..=100.0).contains(&alpha) || alpha == 0.0 {
        return Err(invalid("INVALID_INPUT", "ridgeStrength must be within (0,100]"));
    }
    let minimum_train = optional_i64(map, "minimumTrainTargets", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(8);
    if !(2..=1000).contains(&minimum_train) {
        return Err(invalid("INVALID_INPUT", "minimumTrainTargets must be 2-1000"));
    }
    let full_features = build_features(
        &targets,
        &habit,
        lag_candidates[0],
        window_days,
        payload.as_of_ms,
    );
    let boundary = split_index(&full_features, train_fraction);
    if boundary < minimum_train as usize || boundary >= full_features.len() {
        return Err(insufficient(
            "INSUFFICIENT_TRAINING_TARGETS",
            format!(
                "{} training targets are below the required {minimum_train}",
                boundary
            ),
        ));
    }
    let outer_end_ms = full_features[boundary - 1].occurred_at_ms;
    let train_targets: Vec<TargetRow> = targets
        .iter()
        .filter(|target| target.occurred_at_ms <= outer_end_ms)
        .cloned()
        .collect();
    let (lag, lag_losses) = choose_lag(
        &habit,
        &train_targets,
        &lag_candidates,
        window_days,
        alpha,
        inner_fraction,
        payload.as_of_ms,
    );
    let Some(lag) = lag else {
        return Err(insufficient(
            "INSUFFICIENT_INNER_TARGETS",
            "no lag candidate has enough paired inner training and validation targets",
        ));
    };
    let rebuilt = build_features(&targets, &habit, lag, window_days, payload.as_of_ms);
    let boundary = split_index(&rebuilt, train_fraction);
    let train: Vec<&Features> = rebuilt[..boundary]
        .iter()
        .filter(|row| row.habit_count > 0)
        .collect();
    if train.len() < minimum_train as usize {
        return Err(insufficient(
            "INSUFFICIENT_PAIRED_TRAINING_TARGETS",
            "too few training targets carry same-person habit coverage",
        ));
    }
    let (baseline, enhanced) = fit_models(&train, alpha)?;
    let (base_predictions, enhanced_predictions, actuals, participants) =
        evaluate(&train, &baseline, &enhanced);
    let train_end_ms = rebuilt[boundary - 1].occurred_at_ms;
    let locked_core = json!({
        "abilityCode": ability_code,
        "habitIndicator": indicator,
        "lagDays": lag,
        "windowDays": window_days,
        "ridgeStrength": alpha,
        "innerTrainFraction": inner_fraction,
        "trainFraction": train_fraction,
        "trainEndMs": train_end_ms,
        "featureNames": {
            "baseline": BASELINE_FEATURES,
            "enhanced": ENHANCED_FEATURES
        },
        "normalization": {
            "baseline": {"means": baseline.means, "sds": baseline.sds},
            "enhanced": {"means": enhanced.means, "sds": enhanced.sds}
        },
        "coefficients": {
            "baseline": baseline.coefficients,
            "enhanced": enhanced.coefficients
        }
    });
    let config_hash = canonical_hash(&locked_core);
    let lag_losses_json: Vec<Value> = lag_losses
        .iter()
        .map(|(lag, loss, count)| {
            json!({"lagDays": lag, "innerValidationMse": finite_or_null(*loss), "targets": count})
        })
        .collect();
    let mut locked = locked_core.clone();
    if let Some(object) = locked.as_object_mut() {
        object.insert("configHash".to_string(), json!(config_hash));
    }
    let output = json!({
        "abilityCode": ability_code,
        "habitIndicator": indicator,
        "locked": locked,
        "configHash": config_hash,
        "lagSelection": {
            "method": "time_ordered_inner_validation",
            "candidates": lag_losses_json,
            "selectedLagDays": lag,
            "windowDays": window_days
        },
        "training": {
            "targets": train.len(),
            "participants": participants.iter().collect::<std::collections::BTreeSet<_>>().len(),
            "trainEndMs": train_end_ms,
            "baselineRmse": finite_or_null(mse(&base_predictions, &actuals).sqrt()),
            "enhancedRmse": finite_or_null(mse(&enhanced_predictions, &actuals).sqrt()),
            "baselineMae": finite_or_null(mae(&base_predictions, &actuals)),
            "enhancedMae": finite_or_null(mae(&enhanced_predictions, &actuals))
        },
        "associationOnly": true,
        "causalClaim": false
    });
    let metrics = json!({
        "trainingTargets": train.len(),
        "selectedLagDays": lag,
        "candidateCount": lag_candidates.len(),
        "ridgeStrength": alpha
    });
    let diagnostics = json!({
        "targetRowsParsed": targets.len(),
        "habitRowsParsed": habit.len(),
        "featureNames": {"baseline": BASELINE_FEATURES, "enhanced": ENHANCED_FEATURES},
        "splitRule": "time ordered; a UTC day never crosses the boundary",
        "targetTaskExcludedFromPractice": true
    });
    Ok(Outcome::new(Status::Ok, output, metrics, diagnostics))
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "abilityCode",
            "habitIndicator",
            "observations",
            "habit",
            "locked",
            "minimumTestTargets",
            "minimumParticipants",
            "split",
            "ridgeStrength",
            "minimumTrainTargets",
        ],
    )?;
    let ability_code = require_string(map, "abilityCode", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let indicator = require_string(map, "habitIndicator", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let targets = parse_targets(
        map.get("observations")
            .ok_or_else(|| invalid("INVALID_INPUT", "observations is required"))?,
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let habit = parse_habit(
        map.get("habit")
            .ok_or_else(|| invalid("INVALID_INPUT", "habit is required"))?,
        &indicator,
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if targets.len() > payload.budget.max_observations
        || habit.len() > payload.budget.max_observations
    {
        return Err(budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "observations or habit rows exceed maxObservations",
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
        &[
            "abilityCode",
            "habitIndicator",
            "lagDays",
            "windowDays",
            "ridgeStrength",
            "innerTrainFraction",
            "trainFraction",
            "trainEndMs",
            "featureNames",
            "normalization",
            "coefficients",
            "configHash",
        ],
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    if let Some(locked_ability) = optional_string(locked_map, "abilityCode", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?
    {
        if locked_ability != ability_code {
            return Err(invalid(
                "LOCKED_CONFIG_MISMATCH",
                "locked abilityCode does not match the scored ability",
            ));
        }
    }
    if let Some(locked_indicator) = optional_string(locked_map, "habitIndicator", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?
    {
        if locked_indicator != indicator {
            return Err(invalid(
                "LOCKED_CONFIG_MISMATCH",
                "locked habitIndicator does not match the scored indicator",
            ));
        }
    }
    let lag_days = crate::protocol::require_i64(locked_map, "lagDays", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let window_days = crate::protocol::require_i64(locked_map, "windowDays", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    if !(0..=60).contains(&lag_days) || !(1..=90).contains(&window_days) {
        return Err(invalid("INVALID_LOCKED_CONFIG", "locked lag/window out of range"));
    }
    let train_end_ms = crate::protocol::require_i64(locked_map, "trainEndMs", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let ridge_strength = crate::protocol::require_f64(locked_map, "ridgeStrength", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let inner_train_fraction =
        crate::protocol::require_f64(locked_map, "innerTrainFraction", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let train_fraction = crate::protocol::require_f64(locked_map, "trainFraction", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let normalization = require_object(
        locked_map
            .get("normalization")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.normalization is required"))?,
        "locked.normalization",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let coefficients = require_object(
        locked_map
            .get("coefficients")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.coefficients is required"))?,
        "locked.coefficients",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let baseline = parse_ridge(normalization, coefficients, "baseline", "locked")?;
    let enhanced = parse_ridge(normalization, coefficients, "enhanced", "locked")?;
    if baseline.means.len() != BASELINE_FEATURES.len()
        || enhanced.means.len() != ENHANCED_FEATURES.len()
    {
        return Err(invalid(
            "INVALID_LOCKED_CONFIG",
            "locked coefficient widths do not match the feature sets",
        ));
    }
    let mut locked_core = locked_config_core(locked_map);
    if let Some(core) = locked_core.as_object_mut() {
        core.insert("ridgeStrength".to_string(), json!(ridge_strength));
        core.insert(
            "innerTrainFraction".to_string(),
            json!(inner_train_fraction),
        );
        core.insert("trainFraction".to_string(), json!(train_fraction));
        core.insert(
            "normalization".to_string(),
            json!({
                "baseline": {"means": baseline.means.clone(), "sds": baseline.sds.clone()},
                "enhanced": {"means": enhanced.means.clone(), "sds": enhanced.sds.clone()}
            }),
        );
        core.insert(
            "coefficients".to_string(),
            json!({
                "baseline": baseline.coefficients.clone(),
                "enhanced": enhanced.coefficients.clone()
            }),
        );
    }
    verify_config_hash(locked_map, &locked_core)?;
    let minimum_test = optional_i64(map, "minimumTestTargets", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(8);
    let minimum_participants = optional_i64(map, "minimumParticipants", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(5);
    if !(1..=1000).contains(&minimum_test) || !(1..=1000).contains(&minimum_participants) {
        return Err(invalid(
            "INVALID_INPUT",
            "minimumTestTargets/participants out of range",
        ));
    }
    let features = build_features(&targets, &habit, lag_days, window_days, payload.as_of_ms);
    let test_rows: Vec<&Features> = features
        .iter()
        .filter(|row| row.occurred_at_ms > train_end_ms && row.habit_count > 0)
        .collect();
    if test_rows.len() < minimum_test as usize {
        return Err(insufficient(
            "INSUFFICIENT_TEST_TARGETS",
            format!(
                "{} paired future targets are below the required {minimum_test}",
                test_rows.len()
            ),
        ));
    }
    let participants: std::collections::BTreeSet<&str> = test_rows
        .iter()
        .map(|row| row.participant_key.as_str())
        .collect();
    if participants.len() < minimum_participants as usize {
        return Err(insufficient(
            "INSUFFICIENT_PARTICIPANTS",
            format!(
                "{} paired participants are below the required {minimum_participants}",
                participants.len()
            ),
        ));
    }
    let (base_predictions, enhanced_predictions, actuals, participant_keys) =
        evaluate(&test_rows, &baseline, &enhanced);
    let baseline_rmse = participant_equal_rmse(&base_predictions, &actuals, &participant_keys);
    let enhanced_rmse =
        participant_equal_rmse(&enhanced_predictions, &actuals, &participant_keys);
    let improvement = baseline_rmse.powi(2) - enhanced_rmse.powi(2);
    let mut per_person: BTreeMap<&str, Vec<f64>> = BTreeMap::new();
    for (((baseline, enhanced), actual), participant) in base_predictions
        .iter()
        .zip(enhanced_predictions.iter())
        .zip(actuals.iter())
        .zip(participant_keys.iter())
    {
        per_person
            .entry(participant.as_str())
            .or_default()
            .push((baseline - actual).powi(2) - (enhanced - actual).powi(2));
    }
    let person_values: Vec<(String, f64)> = per_person
        .iter()
        .map(|(participant, values)| (participant.to_string(), mean(values)))
        .collect();
    let point_improvement = mean(&person_values.iter().map(|(_, value)| *value).collect::<Vec<_>>());
    let iterations = payload.budget.max_iterations.min(2000);
    if iterations < 200 {
        return Err(budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 200 for the paired bootstrap",
        ));
    }
    let interval = cluster_bootstrap(&person_values, iterations, payload.seed);
    let interpretation = match interval {
        Some((low, _)) if low > 0.0 => "clear_gain",
        Some(_) => "no_clear_gain",
        None => "insufficient_evidence",
    };
    let conclusion_zh = match interpretation {
        "clear_gain" => "存在预测增益",
        "no_clear_gain" => "尚无明确增益",
        _ => "证据不足",
    };
    let output = json!({
        "abilityCode": ability_code,
        "habitIndicator": indicator,
        "lagDays": lag_days,
        "windowDays": window_days,
        "trainEndMs": train_end_ms,
        "pairedTargets": test_rows.len(),
        "pairedParticipants": participants.len(),
        "baselineMetrics": {
            "rmse": finite_or_null(baseline_rmse),
            "mae": finite_or_null(mae(&base_predictions, &actuals)),
            "targetEqualRmse": finite_or_null(mse(&base_predictions, &actuals).sqrt())
        },
        "enhancedMetrics": {
            "rmse": finite_or_null(enhanced_rmse),
            "mae": finite_or_null(mae(&enhanced_predictions, &actuals)),
            "targetEqualRmse": finite_or_null(mse(&enhanced_predictions, &actuals).sqrt())
        },
        "improvement": finite_or_null(improvement),
        "pointImprovement": finite_or_null(point_improvement),
        "improvementInterval95": interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
        "interpretation": interpretation,
        "conclusionZh": conclusion_zh,
        "associationOnly": true,
        "causalClaim": false,
        "metricDefinition": "participant-equal squared error; improvement = baseline minus enhanced (positive favours habit information)"
    });
    let metrics = json!({
        "pairedTargets": test_rows.len(),
        "pairedParticipants": participants.len(),
        "baselineRmse": finite_or_null(baseline_rmse),
        "enhancedRmse": finite_or_null(enhanced_rmse),
        "improvement": finite_or_null(improvement),
        "improvementLow": interval.map(|(low, _)| finite_or_null(low)),
        "improvementHigh": interval.map(|(_, high)| finite_or_null(high))
    });
    let diagnostics = json!({
        "targetRowsParsed": targets.len(),
        "habitRowsParsed": habit.len(),
        "trainRowsUsedForHistory": features.iter().filter(|row| row.occurred_at_ms <= train_end_ms).count(),
        "futureEvidenceCutoffMs": payload.as_of_ms,
        "sameDayNeverCrossesSplit": true,
        "bootstrapIterations": iterations
    });
    Ok(Outcome::new(Status::Ok, output, metrics, diagnostics))
}

fn parse_ridge(
    normalization: &Map<String, Value>,
    coefficients: &Map<String, Value>,
    name: &str,
    context: &str,
) -> Result<RidgeModel, ModelError> {
    let norm = require_object(
        normalization
            .get(name)
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", format!("{context}.normalization.{name} is required")))?,
        &format!("{context}.normalization.{name}"),
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let means_raw = require_array(
        norm.get("means")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked means are required"))?,
        "means",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let sds_raw = require_array(
        norm.get("sds")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked sds are required"))?,
        "sds",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let coefficients_raw = require_array(
        coefficients
            .get(name)
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", format!("locked.coefficients.{name} is required")))?,
        "coefficients",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let mut means = Vec::new();
    for item in means_raw {
        means.push(value_to_f64(item).map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?);
    }
    let mut sds = Vec::new();
    for item in sds_raw {
        let sd = value_to_f64(item).map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        if sd <= 0.0 {
            return Err(invalid("INVALID_LOCKED_CONFIG", "locked sds must be positive"));
        }
        sds.push(sd);
    }
    let mut coefs = Vec::new();
    for item in coefficients_raw {
        coefs.push(value_to_f64(item).map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?);
    }
    if coefs.len() != means.len() + 1 {
        return Err(invalid(
            "INVALID_LOCKED_CONFIG",
            "locked coefficient width must be feature count + intercept",
        ));
    }
    Ok(RidgeModel {
        coefficients: coefs,
        means,
        sds,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::CommonPayload;

    fn build_rows(habit_effect: bool) -> (Value, Value) {
        let day = DAY_MS;
        let mut observations = Vec::new();
        let mut habit = Vec::new();
        for participant in 0..8 {
            for step in 0..14 {
                let occurred = (10 + step as i64 + participant as i64 * 3) * day;
                observations.push(json!({
                    "participantKey": format!("p{participant}"),
                    "targetKey": format!("p{participant}-t{step}"),
                    "taskId": format!("p{participant}-task{step}"),
                    "occurredAtMs": occurred,
                    "availableAtMs": occurred + 1000,
                    "abilityLevel": (step % 5).min(4),
                    "difficulty": "moderate",
                    "assistance": "independent",
                    "independentContribution": true,
                    "reviewStatus": "system_verified"
                }));
                let value = if habit_effect { step % 5 } else { 2 };
                habit.push(json!({
                    "participantKey": format!("p{participant}"),
                    "occurredAtMs": occurred - 2 * day,
                    "availableAtMs": occurred - 2 * day + 1000,
                    "value": value,
                    "taskId": format!("p{participant}-practice{step}")
                }));
            }
        }
        (Value::Array(observations), Value::Array(habit))
    }

    fn payload(stage: &str, input: Value) -> CommonPayload {
        CommonPayload::parse(&json!({
            "schemaVersion": 2,
            "jobKey": "lag-test",
            "modelCode": "habit-ability-lag-v1",
            "mode": "lagged",
            "stage": stage,
            "inputRevision": "rev-1",
            "asOfMs": 400 * DAY_MS,
            "seed": 20261130,
            "budget": {"maxObservations": 1000, "maxCandidates": 16, "maxIterations": 500},
            "dataOrigin": "synthetic",
            "input": input
        }))
        .unwrap()
    }

    #[test]
    fn select_and_score_produce_a_locked_paired_analysis() {
        let (observations, habit) = build_rows(true);
        let mut input = json!({
            "abilityCode": "thinking",
            "habitIndicator": "initiation",
            "observations": observations,
            "habit": habit,
            "split": {"trainFraction": 0.6, "windowDays": 3, "lagCandidatesDays": [0, 1, 2, 3]},
            "ridgeStrength": 1.0
        });
        let selected = select(&payload("select", input.clone())).unwrap();
        assert_eq!(selected.status, Status::Ok);
        let locked = selected.output["locked"].clone();
        assert!(locked["configHash"].is_string());
        input["locked"] = locked;
        input["minimumTestTargets"] = json!(8);
        input["minimumParticipants"] = json!(5);
        let scored = score(&payload("score", input)).unwrap();
        assert_eq!(scored.status, Status::Ok);
        assert!(scored.output["improvement"].is_number());
        assert!(scored.output["improvementInterval95"].is_array());
    }

    #[test]
    fn one_participant_reports_paired_errors_without_inventing_an_interval() {
        let (observations, habit) = build_rows(true);
        let observations = Value::Array(
            observations
                .as_array()
                .expect("observations")
                .iter()
                .filter(|row| row["participantKey"] == "p0")
                .cloned()
                .collect(),
        );
        let habit = Value::Array(
            habit
                .as_array()
                .expect("habit")
                .iter()
                .filter(|row| row["participantKey"] == "p0")
                .cloned()
                .collect(),
        );
        let mut input = json!({
            "abilityCode": "thinking",
            "habitIndicator": "initiation",
            "observations": observations,
            "habit": habit,
            "split": {"trainFraction": 0.6, "windowDays": 3, "lagCandidatesDays": [0, 1, 2, 3]},
            "ridgeStrength": 1.0,
            "minimumTrainTargets": 7
        });
        let selected = select(&payload("select", input.clone())).unwrap();
        assert_eq!(selected.status, Status::Ok);
        input["locked"] = selected.output["locked"].clone();
        input["minimumTestTargets"] = json!(1);
        input["minimumParticipants"] = json!(0);
        assert_eq!(
            score(&payload("score", input.clone())).unwrap_err().status,
            Status::Invalid
        );
        input["minimumParticipants"] = json!(1);
        let scored = score(&payload("score", input)).unwrap();
        assert_eq!(scored.status, Status::Ok);
        assert_eq!(scored.output["pairedParticipants"], json!(1));
        assert!(scored.output["baselineMetrics"]["rmse"].is_number());
        assert!(scored.output["enhancedMetrics"]["rmse"].is_number());
        assert_eq!(scored.output["improvementInterval95"], Value::Null);
        assert_eq!(scored.output["interpretation"], json!("insufficient_evidence"));
    }

    #[test]
    fn changing_future_labels_does_not_move_the_selected_lag() {
        let (observations, habit) = build_rows(true);
        let input = json!({
            "abilityCode": "thinking",
            "habitIndicator": "initiation",
            "observations": observations,
            "habit": habit,
            "split": {"trainFraction": 0.6, "windowDays": 3, "lagCandidatesDays": [0, 1, 2, 3]},
            "ridgeStrength": 1.0
        });
        let first = select(&payload("select", input.clone())).unwrap();
        let train_end = first.output["training"]["trainEndMs"]
            .as_i64()
            .expect("train end");
        let mut altered = input;
        if let Some(rows) = altered["observations"].as_array_mut() {
            for (index, row) in rows.iter_mut().enumerate() {
                if row["occurredAtMs"].as_i64().unwrap_or(0) > train_end {
                    row["abilityLevel"] = json!((index % 5).min(4));
                }
            }
        }
        let second = select(&payload("select", altered)).unwrap();
        assert_eq!(
            first.output["lagSelection"]["selectedLagDays"],
            second.output["lagSelection"]["selectedLagDays"]
        );
    }
}