use std::collections::BTreeSet;

use serde_json::{json, Map, Value};

use crate::models::common::{
    finite_or_null, insufficient, invalid, parse_evidence, parse_label, parse_prediction,
    parse_target, score_predictions, score_report_json, EvidenceRow, DAY_MS,
};
use crate::protocol::{
    canonical_hash, locked_config_core, optional_bool, optional_f64, reject_unknown_fields,
    require_array, require_bool, require_f64, require_i64, require_object, require_string,
    verify_config_hash, CommonPayload, ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{block_bootstrap, mean, ordered_log_loss, sigmoid};

const MODEL_VERSION: &str = "ability-context-0.1.0";
const MIN_OBSERVATIONS: usize = 12;
const MIN_DISTINCT_DATES: usize = 8;
const DEFAULT_RIDGE: f64 = 0.1;

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "ability context supports select, predict and score",
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Feature {
    Sleep,
    Fatigue,
    Stress,
    Energy,
    TimeOfDay,
    Exercise,
}

impl Feature {
    fn name(self) -> &'static str {
        match self {
            Feature::Sleep => "sleep",
            Feature::Fatigue => "fatigue",
            Feature::Stress => "stress",
            Feature::Energy => "energy",
            Feature::TimeOfDay => "timeOfDay",
            Feature::Exercise => "exercise",
        }
    }

    fn dims(self) -> usize {
        match self {
            Feature::TimeOfDay => 2,
            _ => 1,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct ScaleRange {
    min: f64,
    max: f64,
}

impl ScaleRange {
    fn mid(self) -> f64 {
        (self.min + self.max) / 2.0
    }

    fn half(self) -> f64 {
        (self.max - self.min) / 2.0
    }
}

#[derive(Debug, Clone, Default)]
struct ContextScales {
    fatigue: Option<ScaleRange>,
    stress: Option<ScaleRange>,
    energy: Option<ScaleRange>,
}

#[derive(Debug, Clone)]
struct ContextRecord {
    sleep_hours: Option<f64>,
    fatigue: Option<f64>,
    stress: Option<f64>,
    energy: Option<f64>,
    exercise_minutes: Option<f64>,
    local_time_minutes: Option<f64>,
    _timezone_offset_minutes: Option<i64>,
    consent: bool,
    reported_at_ms: Option<i64>,
}

#[derive(Debug, Clone)]
struct ContextRating {
    evidence: EvidenceRow,
    context: ContextRecord,
}

#[derive(Debug, Clone)]
struct Baseline {
    theta: f64,
    discrimination: f64,
    thresholds: [f64; 4],
    calibrated: bool,
    scale_version: String,
    calibration_version: String,
}

#[derive(Debug, Clone, Default)]
struct Standardization {
    sleep_mean: f64,
    sleep_sd: f64,
    exercise_mean: f64,
    exercise_sd: f64,
}

#[derive(Debug, Clone)]
struct FitResult {
    coefficients: Vec<f64>,
    covariance_diag: Vec<f64>,
    hessian_condition: f64,
    iterations: usize,
    converged: bool,
    objective: f64,
}

#[derive(Debug, Clone)]
struct HoldoutReport {
    rows: usize,
    candidate_loss: Option<f64>,
    baseline_loss: Option<f64>,
    improvement: Option<f64>,
    interval: Option<(f64, f64)>,
    improves_baseline: bool,
}

fn parse_feature(value: &Value, context: &str) -> Result<Feature, String> {
    match value.as_str() {
        Some("sleep") => Ok(Feature::Sleep),
        Some("fatigue") => Ok(Feature::Fatigue),
        Some("stress") => Ok(Feature::Stress),
        Some("energy") => Ok(Feature::Energy),
        Some("timeOfDay") => Ok(Feature::TimeOfDay),
        Some("exercise") => Ok(Feature::Exercise),
        _ => Err(format!("{context} is not a supported context feature")),
    }
}

fn canonical_features(raw: &[Value]) -> Result<Vec<Feature>, String> {
    if raw.is_empty() {
        return Err("features must not be empty".to_string());
    }
    let mut parsed = Vec::new();
    let mut seen = BTreeSet::new();
    for (index, item) in raw.iter().enumerate() {
        let feature = parse_feature(item, &format!("features[{index}]"))?;
        if !seen.insert(feature.name()) {
            return Err(format!("features contains duplicate {}", feature.name()));
        }
        parsed.push(feature);
    }
    let order = [
        Feature::Sleep,
        Feature::Fatigue,
        Feature::Stress,
        Feature::Energy,
        Feature::TimeOfDay,
        Feature::Exercise,
    ];
    parsed.sort_by_key(|feature| {
        order
            .iter()
            .position(|candidate| candidate == feature)
            .unwrap_or(order.len())
    });
    Ok(parsed)
}

fn parse_scale_range(value: &Value, context: &str) -> Result<ScaleRange, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(map, &["min", "max", "unit"], context)?;
    let min = require_f64(map, "min", context)?;
    let max = require_f64(map, "max", context)?;
    let _unit = require_string(map, "unit", context)?;
    if !min.is_finite() || !max.is_finite() || min >= max {
        return Err(format!("{context} must satisfy min < max"));
    }
    Ok(ScaleRange { min, max })
}

fn parse_scales(map: &Map<String, Value>) -> Result<ContextScales, String> {
    let Some(raw) = map.get("contextScales") else {
        return Ok(ContextScales::default());
    };
    if raw.is_null() {
        return Ok(ContextScales::default());
    }
    let scales = require_object(raw, "contextScales")?;
    reject_unknown_fields(scales, &["fatigue", "stress", "energy"], "contextScales")?;
    let mut parsed = ContextScales::default();
    if let Some(value) = scales.get("fatigue") {
        parsed.fatigue = Some(parse_scale_range(value, "contextScales.fatigue")?);
    }
    if let Some(value) = scales.get("stress") {
        parsed.stress = Some(parse_scale_range(value, "contextScales.stress")?);
    }
    if let Some(value) = scales.get("energy") {
        parsed.energy = Some(parse_scale_range(value, "contextScales.energy")?);
    }
    Ok(parsed)
}

fn parse_baseline(map: &Map<String, Value>, as_of_ms: i64) -> Result<Baseline, String> {
    let baseline = require_object(
        map.get("baseline")
            .ok_or_else(|| "baseline is required".to_string())?,
        "baseline",
    )?;
    reject_unknown_fields(
        baseline,
        &[
            "theta",
            "discrimination",
            "thresholds",
            "calibrated",
            "scaleVersion",
            "calibrationVersion",
            "effectiveFromMs",
            "status",
        ],
        "baseline",
    )?;
    let theta = require_f64(baseline, "theta", "baseline")?;
    if !theta.is_finite() {
        return Err("baseline.theta must be finite".to_string());
    }
    let discrimination = require_f64(baseline, "discrimination", "baseline")?;
    if discrimination <= 0.0 {
        return Err("baseline.discrimination must be positive".to_string());
    }
    let threshold_raw = require_array(
        baseline
            .get("thresholds")
            .ok_or_else(|| "baseline.thresholds is required".to_string())?,
        "baseline.thresholds",
    )?;
    if threshold_raw.len() != 4 {
        return Err("baseline.thresholds must have 4 entries".to_string());
    }
    let mut thresholds = [0.0_f64; 4];
    for (index, item) in threshold_raw.iter().enumerate() {
        thresholds[index] = item
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| "baseline.thresholds must be finite".to_string())?;
        if index > 0 && thresholds[index] <= thresholds[index - 1] {
            return Err("baseline.thresholds must be strictly increasing".to_string());
        }
    }
    let calibrated = require_bool(baseline, "calibrated", "baseline")?;
    let scale_version = require_string(baseline, "scaleVersion", "baseline")?;
    let calibration_version = require_string(baseline, "calibrationVersion", "baseline")?;
    let effective_from_ms = require_i64(baseline, "effectiveFromMs", "baseline")?;
    let status = require_string(baseline, "status", "baseline")?;
    if !calibrated || status != "active" || as_of_ms < effective_from_ms {
        return Err("baseline requires an active calibrated scale effective at asOfMs".to_string());
    }
    Ok(Baseline {
        theta,
        discrimination,
        thresholds,
        calibrated,
        scale_version,
        calibration_version,
    })
}

fn parse_context(value: &Value, context: &str) -> Result<ContextRecord, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &[
            "sleepHours",
            "fatigue",
            "stress",
            "energy",
            "exerciseMinutes",
            "localTimeMinutes",
            "timezoneOffsetMinutes",
            "source",
            "consent",
            "reportedAtMs",
        ],
        context,
    )?;
    let source = require_string(map, "source", context)?;
    if !matches!(source.as_str(), "self_report" | "device_authorized") {
        return Err(format!("{context}.source is not an allowed context source"));
    }
    let consent = optional_bool(map, "consent", context)?.unwrap_or(false);
    let reported_at_ms = crate::protocol::optional_i64(map, "reportedAtMs", context)?;
    let sleep_hours = optional_f64(map, "sleepHours", context)?;
    if let Some(value) = sleep_hours {
        if !(0.0..=16.0).contains(&value) {
            return Err(format!("{context}.sleepHours must be within 0-16"));
        }
    }
    let exercise_minutes = optional_f64(map, "exerciseMinutes", context)?;
    if let Some(value) = exercise_minutes {
        if !(0.0..=600.0).contains(&value) {
            return Err(format!("{context}.exerciseMinutes must be within 0-600"));
        }
    }
    let local_time_minutes = optional_f64(map, "localTimeMinutes", context)?;
    if let Some(value) = local_time_minutes {
        if !(0.0..=1439.0).contains(&value) || value.fract() != 0.0 {
            return Err(format!(
                "{context}.localTimeMinutes must be an integer minute 0-1439"
            ));
        }
    }
    let timezone_offset_minutes = crate::protocol::optional_i64(map, "timezoneOffsetMinutes", context)?;
    if let Some(value) = timezone_offset_minutes {
        if !(-840..=840).contains(&value) {
            return Err(format!(
                "{context}.timezoneOffsetMinutes must be within -840-840"
            ));
        }
    }
    Ok(ContextRecord {
        sleep_hours,
        fatigue: optional_f64(map, "fatigue", context)?,
        stress: optional_f64(map, "stress", context)?,
        energy: optional_f64(map, "energy", context)?,
        exercise_minutes,
        local_time_minutes,
        _timezone_offset_minutes: timezone_offset_minutes,
        consent,
        reported_at_ms,
    })
}

fn parse_context_rating(value: &Value, context: &str) -> Result<ContextRating, String> {
    let map = require_object(value, context)?;
    let context_raw = map
        .get("context")
        .ok_or_else(|| format!("{context}.context is required"))?;
    let parsed_context = parse_context(context_raw, &format!("{context}.context"))?;
    let mut evidence_map = map.clone();
    evidence_map.remove("context");
    let evidence = parse_evidence(&Value::Object(evidence_map), context)?;
    Ok(ContextRating {
        evidence,
        context: parsed_context,
    })
}

fn date_key(row: &EvidenceRow) -> String {
    row.local_date
        .clone()
        .unwrap_or_else(|| (row.occurred_at_ms.div_euclid(DAY_MS)).to_string())
}

fn filter_ratings(
    ratings: &[ContextRating],
    task_id: &str,
    task_version: &str,
    participant_key: &str,
    series_key: &str,
    as_of_ms: i64,
) -> Result<(Vec<ContextRating>, Value), ModelError> {
    let mut latest: std::collections::HashMap<String, ContextRating> = std::collections::HashMap::new();
    for rating in ratings {
        match latest.get(&rating.evidence.evidence_id) {
            None => {
                latest.insert(rating.evidence.evidence_id.clone(), rating.clone());
            }
            Some(existing) => {
                if rating.evidence.revision > existing.evidence.revision {
                    latest.insert(rating.evidence.evidence_id.clone(), rating.clone());
                } else if rating.evidence.revision == existing.evidence.revision {
                    return Err(invalid(
                        "DUPLICATE_EVIDENCE_REVISION",
                        format!(
                            "evidence {} has more than one record at revision {}",
                            rating.evidence.evidence_id, rating.evidence.revision
                        ),
                    ));
                }
            }
        }
    }
    let mut usable = Vec::new();
    let mut counters = [0_usize; 9];
    for rating in latest.into_values() {
        if rating.evidence.deleted == Some(true) {
            counters[0] += 1;
            continue;
        }
        if rating.evidence.available_at_ms > as_of_ms {
            counters[1] += 1;
            continue;
        }
        if rating.evidence.participant_key != participant_key
            || rating.evidence.series_key != series_key
        {
            counters[2] += 1;
            continue;
        }
        if rating.evidence.task_id.as_deref() != Some(task_id)
            || rating.evidence.rubric_version.as_deref() != Some(task_version)
        {
            counters[3] += 1;
            continue;
        }
        if rating.evidence.scale != "ordinal_0_4" {
            counters[4] += 1;
            continue;
        }
        if rating.evidence.value.is_none() {
            counters[5] += 1;
            continue;
        }
        if !matches!(
            rating.evidence.source.as_str(),
            "task_verified" | "task_user_confirmed"
        ) || rating.evidence.independent_contribution == Some(false)
            || rating
                .evidence
                .assistance
                .as_deref()
                .is_some_and(|value| value != "independent")
        {
            counters[6] += 1;
            continue;
        }
        if !rating.context.consent {
            counters[7] += 1;
            continue;
        }
        if rating
            .context
            .reported_at_ms
            .is_some_and(|reported| reported > rating.evidence.available_at_ms)
        {
            counters[8] += 1;
            continue;
        }
        usable.push(rating);
    }
    usable.sort_by(|a, b| {
        a.evidence
            .occurred_at_ms
            .cmp(&b.evidence.occurred_at_ms)
            .then_with(|| a.evidence.evidence_id.cmp(&b.evidence.evidence_id))
    });
    Ok((
        usable,
        json!({
            "rowsDeleted": counters[0],
            "rowsFutureExcluded": counters[1],
            "rowsIdentityMismatch": counters[2],
            "rowsTaskMismatch": counters[3],
            "rowsWrongScale": counters[4],
            "rowsMissingValue": counters[5],
            "rowsNotIndependent": counters[6],
            "rowsNoConsent": counters[7],
            "rowsLateContext": counters[8]
        }),
    ))
}

fn validate_context_value(
    value: f64,
    feature: Feature,
    scales: &ContextScales,
    context: &str,
) -> Result<(), String> {
    match feature {
        Feature::Fatigue => {
            let Some(range) = scales.fatigue else {
                return Err(format!("{context} requires contextScales.fatigue"));
            };
            if !(range.min..=range.max).contains(&value) {
                return Err(format!("{context} is outside the declared fatigue scale"));
            }
        }
        Feature::Stress => {
            let Some(range) = scales.stress else {
                return Err(format!("{context} requires contextScales.stress"));
            };
            if !(range.min..=range.max).contains(&value) {
                return Err(format!("{context} is outside the declared stress scale"));
            }
        }
        Feature::Energy => {
            let Some(range) = scales.energy else {
                return Err(format!("{context} requires contextScales.energy"));
            };
            if !(range.min..=range.max).contains(&value) {
                return Err(format!("{context} is outside the declared energy scale"));
            }
        }
        _ => {}
    }
    Ok(())
}

fn raw_feature_dimensions(features: &[Feature]) -> usize {
    features.iter().map(|feature| feature.dims()).sum()
}

fn raw_vector(
    context: &ContextRecord,
    features: &[Feature],
    scales: &ContextScales,
    path: &str,
) -> Result<(Vec<Option<f64>>, Vec<String>), String> {
    let mut values = Vec::with_capacity(raw_feature_dimensions(features));
    let mut missing = Vec::new();
    for feature in features {
        match feature {
            Feature::Sleep => {
                if let Some(value) = context.sleep_hours {
                    values.push(Some(value));
                } else {
                    values.push(None);
                    missing.push(feature.name().to_string());
                }
            }
            Feature::Exercise => {
                if let Some(value) = context.exercise_minutes {
                    values.push(Some(value));
                } else {
                    values.push(None);
                    missing.push(feature.name().to_string());
                }
            }
            Feature::Fatigue | Feature::Stress | Feature::Energy => {
                let value = match feature {
                    Feature::Fatigue => context.fatigue,
                    Feature::Stress => context.stress,
                    _ => context.energy,
                };
                if let Some(value) = value {
                    validate_context_value(value, *feature, scales, &format!("{path}.{}", feature.name()))?;
                    let range = match feature {
                        Feature::Fatigue => scales.fatigue.unwrap(),
                        Feature::Stress => scales.stress.unwrap(),
                        _ => scales.energy.unwrap(),
                    };
                    values.push(Some((value - range.mid()) / range.half()));
                } else {
                    values.push(None);
                    missing.push(feature.name().to_string());
                }
            }
            Feature::TimeOfDay => {
                if let Some(minutes) = context.local_time_minutes {
                    let angle = 2.0 * std::f64::consts::PI * minutes / 1440.0;
                    values.push(Some(angle.sin()));
                    values.push(Some(angle.cos()));
                } else {
                    values.push(None);
                    values.push(None);
                    missing.push(feature.name().to_string());
                }
            }
        }
    }
    Ok((values, missing))
}

fn compute_standardization(rows: &[Vec<Option<f64>>], features: &[Feature]) -> Result<Standardization, String> {
    let mut standardized = Standardization::default();
    let mut offset = 0;
    for feature in features {
        match feature {
            Feature::Sleep => {
                let values: Vec<f64> = rows.iter().filter_map(|row| row[offset]).collect();
                let mean = mean(&values);
                let variance = values.iter().map(|value| (value - mean).powi(2)).sum::<f64>()
                    / values.len() as f64;
                let sd = variance.sqrt();
                if !sd.is_finite() || sd < 1e-6 {
                    return Err("sleep has no variation in the complete training rows".to_string());
                }
                standardized.sleep_mean = mean;
                standardized.sleep_sd = sd;
            }
            Feature::Exercise => {
                let values: Vec<f64> = rows.iter().filter_map(|row| row[offset]).collect();
                let mean = mean(&values);
                let variance = values.iter().map(|value| (value - mean).powi(2)).sum::<f64>()
                    / values.len() as f64;
                let sd = variance.sqrt();
                if !sd.is_finite() || sd < 1e-6 {
                    return Err("exercise has no variation in the complete training rows".to_string());
                }
                standardized.exercise_mean = mean;
                standardized.exercise_sd = sd;
            }
            _ => {}
        }
        offset += feature.dims();
    }
    Ok(standardized)
}

fn standardized_vector(
    raw: &[Option<f64>],
    features: &[Feature],
    standardization: &Standardization,
) -> Result<Option<Vec<f64>>, String> {
    let mut out = Vec::with_capacity(raw.len());
    let mut offset = 0;
    for feature in features {
        match feature {
            Feature::Sleep => {
                let Some(value) = raw[offset] else {
                    return Ok(None);
                };
                out.push((value - standardization.sleep_mean) / standardization.sleep_sd);
            }
            Feature::Exercise => {
                let Some(value) = raw[offset] else {
                    return Ok(None);
                };
                out.push((value - standardization.exercise_mean) / standardization.exercise_sd);
            }
            Feature::TimeOfDay => {
                let Some(sin) = raw[offset] else {
                    return Ok(None);
                };
                let Some(cos) = raw[offset + 1] else {
                    return Ok(None);
                };
                out.push(sin);
                out.push(cos);
            }
            _ => {
                let Some(value) = raw[offset] else {
                    return Ok(None);
                };
                out.push(value);
            }
        }
        offset += feature.dims();
    }
    Ok(Some(out))
}

fn outcome_probability(
    level: usize,
    eta: f64,
    discrimination: f64,
    thresholds: &[f64; 4],
) -> f64 {
    let cumulative = |index: usize| -> f64 {
        if index == 0 {
            1.0
        } else if index == 5 {
            0.0
        } else {
            sigmoid(discrimination * (eta - thresholds[index - 1]))
        }
    };
    (cumulative(level) - cumulative(level + 1)).max(0.0)
}

fn eta_derivatives(
    level: usize,
    eta: f64,
    discrimination: f64,
    thresholds: &[f64; 4],
) -> Option<(f64, f64)> {
    let mut cumulative = [0.0_f64; 6];
    let mut first = [0.0_f64; 6];
    let mut second = [0.0_f64; 6];
    cumulative[0] = 1.0;
    cumulative[5] = 0.0;
    for index in 1..=4 {
        let s = sigmoid(discrimination * (eta - thresholds[index - 1]));
        cumulative[index] = s;
        first[index] = discrimination * s * (1.0 - s);
        second[index] = discrimination * discrimination * s * (1.0 - s) * (1.0 - 2.0 * s);
    }
    let p = cumulative[level] - cumulative[level + 1];
    if p <= 1e-15 {
        return None;
    }
    let dp = first[level] - first[level + 1];
    let ddp = second[level] - second[level + 1];
    Some((dp / p, ddp / p - (dp / p).powi(2)))
}

fn penalized_nll(
    coefficients: &[f64],
    rows: &[(usize, Vec<f64>)],
    baseline: &Baseline,
    lambda: f64,
) -> Option<f64> {
    let mut total = 0.0;
    for (level, features) in rows {
        let eta = baseline.theta
            + features
                .iter()
                .zip(coefficients.iter())
                .map(|(value, coefficient)| value * coefficient)
                .sum::<f64>();
        let probability = outcome_probability(*level, eta, baseline.discrimination, &baseline.thresholds);
        if probability <= 1e-15 || !probability.is_finite() {
            return None;
        }
        total -= probability.ln();
    }
    total += 0.5 * lambda * coefficients.iter().map(|value| value * value).sum::<f64>();
    Some(total)
}

type Matrix = Vec<Vec<f64>>;

fn gradient_hessian(
    coefficients: &[f64],
    rows: &[(usize, Vec<f64>)],
    baseline: &Baseline,
    lambda: f64,
) -> Option<(Vec<f64>, Matrix, Matrix)> {
    let dimension = coefficients.len();
    let mut gradient = vec![0.0_f64; dimension];
    let mut observed = vec![vec![0.0_f64; dimension]; dimension];
    let mut fisher = vec![vec![0.0_f64; dimension]; dimension];
    for (level, features) in rows {
        let eta = baseline.theta
            + features
                .iter()
                .zip(coefficients.iter())
                .map(|(value, coefficient)| value * coefficient)
                .sum::<f64>();
        let (dlog, d2log) = eta_derivatives(*level, eta, baseline.discrimination, &baseline.thresholds)?;
        for i in 0..dimension {
            gradient[i] -= dlog * features[i];
            for j in 0..dimension {
                let outer = features[i] * features[j];
                observed[i][j] -= d2log * outer;
                fisher[i][j] += dlog * dlog * outer;
            }
        }
    }
    for i in 0..dimension {
        gradient[i] += lambda * coefficients[i];
        observed[i][i] += lambda;
        fisher[i][i] += lambda;
    }
    Some((gradient, observed, fisher))
}

fn cholesky(matrix: &[Vec<f64>]) -> Option<(Vec<Vec<f64>>, f64)> {
    let n = matrix.len();
    let mut lower = vec![vec![0.0_f64; n]; n];
    for i in 0..n {
        for j in 0..=i {
            let mut sum = matrix[i][j];
            for k in 0..j {
                sum -= lower[i][k] * lower[j][k];
            }
            if i == j {
                if !sum.is_finite() || sum <= 1e-12 {
                    return None;
                }
                lower[i][j] = sum.sqrt();
            } else {
                lower[i][j] = sum / lower[j][j];
            }
        }
    }
    let mut max_diag: f64 = 0.0;
    let mut min_diag = f64::INFINITY;
    for (index, row) in lower.iter().enumerate() {
        max_diag = max_diag.max(row[index]);
        min_diag = min_diag.min(row[index]);
    }
    Some((lower, (max_diag / min_diag).powi(2)))
}

fn cholesky_solve(lower: &[Vec<f64>], rhs: &[f64]) -> Vec<f64> {
    let n = rhs.len();
    let mut y = vec![0.0_f64; n];
    for i in 0..n {
        let mut sum = rhs[i];
        for k in 0..i {
            sum -= lower[i][k] * y[k];
        }
        y[i] = sum / lower[i][i];
    }
    let mut x = vec![0.0_f64; n];
    for i in (0..n).rev() {
        let mut sum = y[i];
        for k in (i + 1)..n {
            sum -= lower[k][i] * x[k];
        }
        x[i] = sum / lower[i][i];
    }
    x
}

fn fit_coefficients(
    rows: &[(usize, Vec<f64>)],
    baseline: &Baseline,
    lambda: f64,
    max_iterations: usize,
) -> Result<FitResult, ModelError> {
    let dimension = rows.first().map(|(_, features)| features.len()).unwrap_or(0);
    if dimension == 0 || rows.len() <= dimension {
        return Err(insufficient(
            "INSUFFICIENT_ROWS",
            "context regression needs more complete rows than free coefficients",
        ));
    }
    let mut coefficients = vec![0.0_f64; dimension];
    let mut converged = false;
    let mut iterations = 0;
    for iteration in 0..max_iterations {
        iterations = iteration + 1;
        let Some((gradient, _observed, fisher)) =
            gradient_hessian(&coefficients, rows, baseline, lambda)
        else {
            return Err(invalid(
                "NUMERICAL_FAILURE",
                "ordinal likelihood became numerically invalid",
            ));
        };
        let max_gradient = gradient.iter().fold(0.0_f64, |acc, value| acc.max(value.abs()));
        if max_gradient < 1e-8 {
            converged = true;
            break;
        }
        let Some((lower, _)) = cholesky(&fisher) else {
            return Err(insufficient(
                "HESSIAN_NOT_POSITIVE_DEFINITE",
                "Fisher information is not positive definite",
            ));
        };
        let negative: Vec<f64> = gradient.iter().map(|value| -value).collect();
        let step = cholesky_solve(&lower, &negative);
        let current = penalized_nll(&coefficients, rows, baseline, lambda)
            .ok_or_else(|| invalid("NUMERICAL_FAILURE", "invalid objective"))?;
        let mut scale = 1.0;
        let mut accepted = false;
        for _ in 0..20 {
            let candidate: Vec<f64> = coefficients
                .iter()
                .zip(step.iter())
                .map(|(value, delta)| value + scale * delta)
                .collect();
            if let Some(objective) = penalized_nll(&candidate, rows, baseline, lambda) {
                if objective <= current + 1e-4 * scale * gradient.iter().zip(step.iter()).map(|(g, s)| g * s).sum::<f64>() {
                    coefficients = candidate;
                    accepted = true;
                    break;
                }
            }
            scale *= 0.5;
        }
        if !accepted {
            // The observed objective stopped improving; keep the current point and
            // report a non-converged fit rather than forcing a step.
            break;
        }
    }
    let Some((gradient, observed, _)) = gradient_hessian(&coefficients, rows, baseline, lambda) else {
        return Err(invalid("NUMERICAL_FAILURE", "invalid final gradient"));
    };
    let max_gradient = gradient.iter().fold(0.0_f64, |acc, value| acc.max(value.abs()));
    converged = converged || max_gradient < 1e-6;
    let Some((lower, condition)) = cholesky(&observed) else {
        return Err(insufficient(
            "HESSIAN_NOT_POSITIVE_DEFINITE",
            "observed Hessian is not positive definite",
        ));
    };
    if condition > 1e12 {
        return Err(insufficient(
            "FEATURE_COLLINEAR",
            "observed Hessian is ill-conditioned; context coefficients are not identifiable",
        ));
    }
    let mut covariance_diag = Vec::with_capacity(dimension);
    for index in 0..dimension {
        let mut unit = vec![0.0_f64; dimension];
        unit[index] = 1.0;
        let column = cholesky_solve(&lower, &unit);
        covariance_diag.push(column[index].max(0.0));
    }
    let objective = penalized_nll(&coefficients, rows, baseline, lambda)
        .ok_or_else(|| invalid("NUMERICAL_FAILURE", "invalid final objective"))?;
    Ok(FitResult {
        coefficients,
        covariance_diag,
        hessian_condition: condition,
        iterations,
        converged,
        objective,
    })
}

fn predict_eta(features: &[f64], coefficients: &[f64], theta: f64) -> f64 {
    theta
        + features
            .iter()
            .zip(coefficients.iter())
            .map(|(value, coefficient)| value * coefficient)
            .sum::<f64>()
}

fn distributions(
    features: &[f64],
    baseline: &Baseline,
    coefficients: &[f64],
) -> ([f64; 5], [f64; 5], f64, f64) {
    let context_eta = predict_eta(features, coefficients, baseline.theta);
    let mut context = [0.0_f64; 5];
    let mut base = [0.0_f64; 5];
    for level in 0..5 {
        context[level] = outcome_probability(
            level,
            context_eta,
            baseline.discrimination,
            &baseline.thresholds,
        );
        base[level] = outcome_probability(
            level,
            baseline.theta,
            baseline.discrimination,
            &baseline.thresholds,
        );
    }
    let context_total: f64 = context.iter().sum();
    let base_total: f64 = base.iter().sum();
    for level in 0..5 {
        context[level] /= context_total;
        base[level] /= base_total;
    }
    (context, base, context_eta, baseline.theta)
}

fn evaluate_holdout(
    visible: &[(usize, Vec<f64>, i64)],
    baseline: &Baseline,
    lambda: f64,
    max_iterations: usize,
    iterations: usize,
    seed: i64,
) -> Result<HoldoutReport, ModelError> {
    if visible.len() < 8 {
        return Ok(HoldoutReport {
            rows: 0,
            candidate_loss: None,
            baseline_loss: None,
            improvement: None,
            interval: None,
            improves_baseline: false,
        });
    }
    let holdout_count = ((visible.len() as f64) * 0.3).round().max(4.0) as usize;
    if holdout_count >= visible.len() {
        return Ok(HoldoutReport {
            rows: 0,
            candidate_loss: None,
            baseline_loss: None,
            improvement: None,
            interval: None,
            improves_baseline: false,
        });
    }
    let split = visible.len() - holdout_count;
    let train_rows: Vec<(usize, Vec<f64>)> = visible[..split]
        .iter()
        .map(|(level, features, _)| (*level, features.clone()))
        .collect();
    let fit = match fit_coefficients(&train_rows, baseline, lambda, max_iterations) {
        Ok(fit) => fit,
        Err(_) => {
            return Ok(HoldoutReport {
                rows: holdout_count,
                candidate_loss: None,
                baseline_loss: None,
                improvement: None,
                interval: None,
                improves_baseline: false,
            })
        }
    };
    let mut candidate_losses = Vec::new();
    let mut baseline_losses = Vec::new();
    for (level, features, _) in &visible[split..] {
        let (context, base, _, _) = distributions(features, baseline, &fit.coefficients);
        candidate_losses.push(ordered_log_loss(*level, &context).map_err(|message| invalid("NUMERICAL_FAILURE", message))?);
        baseline_losses.push(ordered_log_loss(*level, &base).map_err(|message| invalid("NUMERICAL_FAILURE", message))?);
    }
    let candidate_loss = mean(&candidate_losses);
    let baseline_loss = mean(&baseline_losses);
    let improvements: Vec<f64> = baseline_losses
        .iter()
        .zip(candidate_losses.iter())
        .map(|(base, context)| base - context)
        .collect();
    let block = (improvements.len() / 4).clamp(2, 7);
    let interval = if improvements.len() >= block * 4 && iterations >= 200 {
        block_bootstrap(&improvements, block, iterations.min(1000), seed)
    } else {
        None
    };
    let improvement = mean(&improvements);
    Ok(HoldoutReport {
        rows: holdout_count,
        candidate_loss: Some(candidate_loss),
        baseline_loss: Some(baseline_loss),
        improvement: Some(improvement),
        interval,
        improves_baseline: improvement > 0.0 && interval.is_some_and(|(low, _)| low > 0.0),
    })
}

fn expanded_feature_names(features: &[Feature]) -> Vec<&'static str> {
    let mut names = Vec::new();
    for feature in features {
        match feature {
            Feature::TimeOfDay => {
                names.push("timeOfDaySin");
                names.push("timeOfDayCos");
            }
            _ => names.push(feature.name()),
        }
    }
    names
}

fn feature_summaries(
    visible: &[Vec<f64>],
    features: &[Feature],
    standardization: &Standardization,
    scales: &ContextScales,
    raw_rows: &[Vec<Option<f64>>],
) -> Map<String, Value> {
    let mut summaries = Map::new();
    let mut offset = 0;
    for feature in features {
        match feature {
            Feature::Sleep => {
                let values: Vec<f64> = raw_rows.iter().filter_map(|row| row[offset]).collect();
                summaries.insert(
                    "sleep".to_string(),
                    json!({
                        "min": 0.0,
                        "max": 16.0,
                        "mean": finite_or_null(standardization.sleep_mean),
                        "sd": finite_or_null(standardization.sleep_sd),
                        "count": values.len()
                    }),
                );
            }
            Feature::Exercise => {
                let values: Vec<f64> = raw_rows.iter().filter_map(|row| row[offset]).collect();
                summaries.insert(
                    "exercise".to_string(),
                    json!({
                        "min": 0.0,
                        "max": 600.0,
                        "mean": finite_or_null(standardization.exercise_mean),
                        "sd": finite_or_null(standardization.exercise_sd),
                        "count": values.len()
                    }),
                );
            }
            Feature::Fatigue | Feature::Stress | Feature::Energy => {
                let range = match feature {
                    Feature::Fatigue => scales.fatigue,
                    Feature::Stress => scales.stress,
                    _ => scales.energy,
                };
                if let Some(range) = range {
                    let raw_values: Vec<f64> = raw_rows
                        .iter()
                        .filter_map(|row| row[offset])
                        .map(|z| range.mid() + z * range.half())
                        .collect();
                    summaries.insert(
                        feature.name().to_string(),
                        json!({
                            "min": range.min,
                            "max": range.max,
                            "mean": finite_or_null(mean(&raw_values)),
                            "sd": Value::Null,
                            "count": raw_values.len()
                        }),
                    );
                }
            }
            Feature::TimeOfDay => {
                summaries.insert(
                    "timeOfDay".to_string(),
                    json!({"min": 0.0, "max": 1439.0, "mean": Value::Null, "sd": Value::Null, "count": visible.len()}),
                );
            }
        }
        offset += feature.dims();
    }
    summaries
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "seriesKey",
            "taskId",
            "taskVersion",
            "baseline",
            "features",
            "contextScales",
            "ridgeLambda",
            "ratings",
            "minObservations",
            "minDistinctDates",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let task_id = require_string(map, "taskId", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let task_version = require_string(map, "taskVersion", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let baseline = parse_baseline(map, payload.as_of_ms)
        .map_err(|message| invalid("INVALID_BASELINE", message))?;
    let features_raw = require_array(
        map.get("features")
            .ok_or_else(|| invalid("INVALID_INPUT", "features is required"))?,
        "features",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let features = canonical_features(features_raw)
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let scales = parse_scales(map).map_err(|message| invalid("INVALID_INPUT", message))?;
    for feature in &features {
        match feature {
            Feature::Fatigue if scales.fatigue.is_none() => {
                return Err(invalid(
                    "INVALID_INPUT",
                    "fatigue requires contextScales.fatigue",
                ))
            }
            Feature::Stress if scales.stress.is_none() => {
                return Err(invalid(
                    "INVALID_INPUT",
                    "stress requires contextScales.stress",
                ))
            }
            Feature::Energy if scales.energy.is_none() => {
                return Err(invalid(
                    "INVALID_INPUT",
                    "energy requires contextScales.energy",
                ))
            }
            _ => {}
        }
    }
    let lambda = optional_f64(map, "ridgeLambda", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(DEFAULT_RIDGE);
    if !(1e-6..=100.0).contains(&lambda) {
        return Err(invalid(
            "INVALID_INPUT",
            "ridgeLambda must be within 1e-6-100",
        ));
    }
    let min_observations = optional_f64(map, "minObservations", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_OBSERVATIONS)
        .max(MIN_OBSERVATIONS);
    let min_dates = optional_f64(map, "minDistinctDates", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_DISTINCT_DATES)
        .max(MIN_DISTINCT_DATES);
    let ratings_raw = require_array(
        map.get("ratings")
            .ok_or_else(|| invalid("INVALID_INPUT", "ratings is required"))?,
        "ratings",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if ratings_raw.len() > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "ratings exceed maxObservations",
        ));
    }
    let mut ratings = Vec::with_capacity(ratings_raw.len());
    for (index, raw) in ratings_raw.iter().enumerate() {
        ratings.push(
            parse_context_rating(raw, &format!("ratings[{index}]"))
                .map_err(|message| invalid("INVALID_INPUT", message))?,
        );
    }
    let (visible, filter_diagnostics) = filter_ratings(
        &ratings,
        &task_id,
        &task_version,
        &participant_key,
        &series_key,
        payload.as_of_ms,
    )?;
    let distinct_dates: BTreeSet<String> = visible
        .iter()
        .map(|rating| date_key(&rating.evidence))
        .collect();

    let mut raw_visible = Vec::new();
    let mut level_features = Vec::new();
    let mut missing_rows = 0;
    for (index, rating) in visible.iter().enumerate() {
        let (raw, missing) = raw_vector(
            &rating.context,
            &features,
            &scales,
            &format!("ratings[{index}].context"),
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !missing.is_empty() {
            missing_rows += 1;
        }
        raw_visible.push(raw);
        level_features.push(rating.evidence.value.unwrap_or(0.0) as usize);
    }
    let complete_indices: Vec<usize> = raw_visible
        .iter()
        .enumerate()
        .filter(|(_, raw)| raw.iter().all(Option::is_some))
        .map(|(index, _)| index)
        .collect();
    let complete_raw: Vec<Vec<Option<f64>>> = complete_indices
        .iter()
        .map(|index| raw_visible[*index].clone())
        .collect();
    let target_summary = json!({
        "observations": visible.len(),
        "evidenceDays": distinct_dates.len(),
        "completeContextRows": complete_indices.len(),
        "missingContextRows": missing_rows,
        "cutoffMs": payload.as_of_ms,
        "taskId": task_id,
        "taskVersion": task_version
    });
    if complete_indices.len() < min_observations || distinct_dates.len() < min_dates {
        let output = json!({
            "participantKey": participant_key,
            "seriesKey": series_key,
            "taskId": task_id,
            "taskVersion": task_version,
            "status": "INSUFFICIENT",
            "reason": "INSUFFICIENT_COMPLETE_CONTEXT_EVIDENCE",
            "minimumObservations": min_observations,
            "minimumDistinctDates": min_dates,
            "target": target_summary,
            "locked": Value::Null,
            "configHash": Value::Null,
            "modelVersion": MODEL_VERSION,
            "limitations": ["missing context values are never filled with zero"]
        });
        return Ok(Outcome::new(
            Status::Insufficient,
            output,
            json!({"completeRows": complete_indices.len()}),
            filter_diagnostics,
        )
        .with_reasons(vec!["INSUFFICIENT_COMPLETE_CONTEXT_EVIDENCE".to_string()]));
    }
    let standardization = compute_standardization(&complete_raw, &features)
        .map_err(|message| insufficient("FEATURE_NOT_IDENTIFIABLE", message))?;
    let mut visible_with_time = Vec::new();
    for index in &complete_indices {
        let raw = &raw_visible[*index];
        let Some(standardized) = standardized_vector(raw, &features, &standardization)
            .map_err(|message| invalid("INVALID_INPUT", message))?
        else {
            continue;
        };
        let rating = &visible[*index];
        visible_with_time.push((
            level_features[*index],
            standardized,
            rating.evidence.occurred_at_ms,
        ));
    }
    visible_with_time.sort_by_key(|(_, _, at)| *at);
    let rows: Vec<(usize, Vec<f64>)> = visible_with_time
        .iter()
        .map(|(level, features, _)| (*level, features.clone()))
        .collect();
    let max_iterations = payload.budget.max_iterations.min(2000);
    if max_iterations < 50 {
        return Err(crate::models::common::budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 50 for ordinal IRLS",
        ));
    }
    let holdout = evaluate_holdout(
        &visible_with_time,
        &baseline,
        lambda,
        max_iterations,
        payload.budget.max_iterations.max(200),
        payload.seed,
    )?;
    let fit = fit_coefficients(&rows, &baseline, lambda, max_iterations)?;
    let effective_model = if holdout.improves_baseline {
        "context"
    } else {
        "baseline"
    };
    let expanded_names = expanded_feature_names(&features);
    let coefficient_output: Vec<Value> = expanded_names
        .iter()
        .take(fit.coefficients.len())
        .enumerate()
        .map(|(index, name)| {
            json!({
                "name": name,
                "coefficient": finite_or_null(fit.coefficients[index]),
                "posteriorSd": finite_or_null(fit.covariance_diag[index].sqrt()),
                "interval95": [
                    finite_or_null(fit.coefficients[index] - 1.96 * fit.covariance_diag[index].sqrt()),
                    finite_or_null(fit.coefficients[index] + 1.96 * fit.covariance_diag[index].sqrt())
                ]
            })
        })
        .collect();
    let summaries = feature_summaries(
        &rows.iter().map(|(_, features)| features.clone()).collect::<Vec<_>>(),
        &features,
        &standardization,
        &scales,
        &complete_raw,
    );
    let locked_core = json!({
        "model": "ability-context-v1",
        "taskId": task_id,
        "taskVersion": task_version,
        "scaleVersion": baseline.scale_version,
        "calibrationVersion": baseline.calibration_version,
        "theta": baseline.theta,
        "discrimination": baseline.discrimination,
        "thresholds": baseline.thresholds,
        "calibrated": baseline.calibrated,
        "featureNames": expanded_names,
        "coefficients": fit.coefficients,
        "coefficientSd": fit.covariance_diag.iter().map(|value| value.sqrt()).collect::<Vec<_>>(),
        "lambda": lambda,
        "standardization": {
            "sleepMean": standardization.sleep_mean,
            "sleepSd": standardization.sleep_sd,
            "exerciseMean": standardization.exercise_mean,
            "exerciseSd": standardization.exercise_sd
        },
        "summaries": summaries,
        "effectiveModel": effective_model,
        "trainingCutoffMs": payload.as_of_ms
    });
    let config_hash = canonical_hash(&locked_core);
    let mut locked = locked_core;
    locked["configHash"] = json!(config_hash);
    locked["configHashAlgorithm"] = json!("sha256");
    let output = json!({
        "participantKey": participant_key,
        "seriesKey": series_key,
        "taskId": task_id,
        "taskVersion": task_version,
        "status": "OK",
        "target": target_summary,
        "baselineTheta": finite_or_null(baseline.theta),
        "baselineModified": false,
        "features": features.iter().map(|feature| feature.name()).collect::<Vec<_>>(),
        "standardization": {
            "sleepMean": finite_or_null(standardization.sleep_mean),
            "sleepSd": finite_or_null(standardization.sleep_sd),
            "exerciseMean": finite_or_null(standardization.exercise_mean),
            "exerciseSd": finite_or_null(standardization.exercise_sd),
            "scales": {
                "fatigue": scales.fatigue.map(|range| json!([range.min, range.max])),
                "stress": scales.stress.map(|range| json!([range.min, range.max])),
                "energy": scales.energy.map(|range| json!([range.min, range.max]))
            }
        },
        "coefficients": coefficient_output,
        "fit": {
            "lambda": lambda,
            "iterations": fit.iterations,
            "converged": fit.converged,
            "objective": finite_or_null(fit.objective),
            "hessianConditionEstimate": finite_or_null(fit.hessian_condition),
            "rowsUsed": rows.len()
        },
        "holdout": {
            "rows": holdout.rows,
            "candidateLoss": holdout.candidate_loss.map(finite_or_null),
            "baselineLoss": holdout.baseline_loss.map(finite_or_null),
            "improvement": holdout.improvement.map(finite_or_null),
            "improvementInterval95": holdout.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
            "improvesBaseline": holdout.improves_baseline
        },
        "effectiveModel": effective_model,
        "locked": locked,
        "configHash": config_hash,
        "modelVersion": MODEL_VERSION,
        "limitations": [
            "the long-term theta is fixed from a calibrated baseline and is never changed by context coefficients",
            "context increments are observational associations, not causal effects",
            "missing context is excluded from fitting and explicitly marginalized at prediction",
            "a context model is used for frozen predictions only when held-out loss improves with a bootstrap interval above zero"
        ]
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({
            "completeRows": rows.len(),
            "coefficients": fit.coefficients.len(),
            "contextSelected": holdout.improves_baseline
        }),
        filter_diagnostics,
    ))
}

fn parse_locked(map: &Map<String, Value>) -> Result<(Map<String, Value>, String), ModelError> {
    let locked = require_object(
        map.get("locked")
            .ok_or_else(|| invalid("INVALID_INPUT", "locked is required"))?,
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    reject_unknown_fields(
        locked,
        &[
            "model",
            "taskId",
            "taskVersion",
            "scaleVersion",
            "calibrationVersion",
            "theta",
            "discrimination",
            "thresholds",
            "calibrated",
            "featureNames",
            "coefficients",
            "coefficientSd",
            "lambda",
            "standardization",
            "summaries",
            "effectiveModel",
            "trainingCutoffMs",
            "configHashAlgorithm",
            "configHash",
        ],
        "locked",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let core = locked_config_core(locked);
    verify_config_hash(locked, &core)?;
    let hash = locked
        .get("configHash")
        .and_then(Value::as_str)
        .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.configHash is required"))?;
    Ok((locked.clone(), hash.to_string()))
}

fn sample_values(feature: Feature, summaries: &Map<String, Value>) -> Result<Vec<f64>, ModelError> {
    let key = feature.name();
    let summary = summaries
        .get(key)
        .and_then(Value::as_object)
        .ok_or_else(|| insufficient("MISSING_FEATURE_SUMMARY", format!("no summary for {key}")))?;
    let min = summary.get("min").and_then(Value::as_f64).unwrap_or(0.0);
    let max = summary.get("max").and_then(Value::as_f64).unwrap_or(1.0);
    let mean = summary.get("mean").and_then(Value::as_f64);
    let sd = summary.get("sd").and_then(Value::as_f64);
    let values = match feature {
        Feature::TimeOfDay => (0..8).map(|index| index as f64 * 180.0).collect(),
        Feature::Fatigue | Feature::Stress | Feature::Energy => {
            (0..5).map(|index| min + (max - min) * index as f64 / 4.0).collect()
        }
        _ => {
            let (Some(mean), Some(sd)) = (mean, sd) else {
                return Err(insufficient(
                    "MISSING_FEATURE_SUMMARY",
                    format!("{key} summary lacks mean/sd"),
                ));
            };
            [-1.2816_f64, -0.5244, 0.0, 0.5244, 1.2816]
                .iter()
                .map(|z| (mean + z * sd).clamp(min, max))
                .collect()
        }
    };
    Ok(values)
}

fn expand_contexts(
    context: &ContextRecord,
    missing: &[Feature],
    summaries: &Map<String, Value>,
) -> Result<Vec<ContextRecord>, ModelError> {
    if missing.len() > 2 {
        return Err(insufficient(
            "TOO_MANY_MISSING_FEATURES",
            "at most two base context features can be marginalized in one prediction",
        ));
    }
    let mut contexts = vec![context.clone()];
    for feature in missing {
        let values = sample_values(*feature, summaries)?;
        let mut expanded = Vec::with_capacity(contexts.len() * values.len());
        for base in &contexts {
            for value in &values {
                let mut next = base.clone();
                match feature {
                    Feature::Sleep => next.sleep_hours = Some(*value),
                    Feature::Fatigue => next.fatigue = Some(*value),
                    Feature::Stress => next.stress = Some(*value),
                    Feature::Energy => next.energy = Some(*value),
                    Feature::Exercise => next.exercise_minutes = Some(*value),
                    Feature::TimeOfDay => next.local_time_minutes = Some(*value),
                }
                if expanded.len() >= 64 {
                    return Err(insufficient(
                        "MARGINALIZATION_TOO_LARGE",
                        "context marginalization exceeded 64 combinations",
                    ));
                }
                expanded.push(next);
            }
        }
        contexts = expanded;
    }
    Ok(contexts)
}

fn predict(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "seriesKey",
            "taskId",
            "taskVersion",
            "target",
            "context",
            "locked",
            "marginalizeMissing",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let task_id = require_string(map, "taskId", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let task_version = require_string(map, "taskVersion", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let target = parse_target(
        map.get("target")
            .ok_or_else(|| invalid("INVALID_INPUT", "target is required"))?,
        "target",
    )
    .map_err(|message| invalid("INVALID_TARGET", message))?;
    if target.scale != "ordinal_0_4" {
        return Err(invalid(
            "SCALE_MISMATCH",
            "ability context target scale must be ordinal_0_4",
        ));
    }
    if target
        .participant_key
        .as_deref()
        .is_some_and(|value| value != participant_key)
        || target
            .series_key
            .as_deref()
            .is_some_and(|value| value != series_key)
    {
        return Err(invalid("TARGET_MISMATCH", "target identity does not match input"));
    }
    let marginalize = optional_bool(map, "marginalizeMissing", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(true);
    let context = parse_context(
        map.get("context")
            .ok_or_else(|| invalid("INVALID_INPUT", "context is required"))?,
        "context",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if !context.consent {
        return Err(insufficient(
            "NO_CONTEXT_CONSENT",
            "context prediction requires explicit consent",
        ));
    }
    let (locked, config_hash) = parse_locked(map)?;
    if require_string(&locked, "taskId", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?
        != task_id
        || require_string(&locked, "taskVersion", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?
            != task_version
    {
        return Err(invalid(
            "TASK_VERSION_MISMATCH",
            "locked config was fitted for a different task or version",
        ));
    }
    let baseline = Baseline {
        theta: require_f64(&locked, "theta", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        discrimination: require_f64(&locked, "discrimination", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        thresholds: {
            let raw = require_array(
                locked
                    .get("thresholds")
                    .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.thresholds is required"))?,
                "locked.thresholds",
            )
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
            if raw.len() != 4 {
                return Err(invalid(
                    "INVALID_LOCKED_CONFIG",
                    "locked.thresholds must have 4 entries",
                ));
            }
            let mut thresholds = [0.0_f64; 4];
            for (index, item) in raw.iter().enumerate() {
                thresholds[index] = item
                    .as_f64()
                    .filter(|value| value.is_finite())
                    .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "thresholds must be finite"))?;
            }
            thresholds
        },
        calibrated: require_bool(&locked, "calibrated", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        scale_version: String::new(),
        calibration_version: String::new(),
    };
    if !baseline.calibrated {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "locked context baseline is not calibrated",
        ));
    }
    let features_raw = require_array(
        locked
            .get("featureNames")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.featureNames is required"))?,
        "locked.featureNames",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let feature_names: Vec<String> = features_raw
        .iter()
        .map(|item| {
            item.as_str()
                .map(|value| value.to_string())
                .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "featureNames must be strings"))
        })
        .collect::<Result<_, _>>()?;
    let selected_features = retrieve_features(&feature_names)?;
    let coefficients_raw = require_array(
        locked
            .get("coefficients")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.coefficients is required"))?,
        "locked.coefficients",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let coefficients: Vec<f64> = coefficients_raw
        .iter()
        .map(|item| {
            item.as_f64()
                .filter(|value| value.is_finite())
                .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "coefficients must be finite"))
        })
        .collect::<Result<_, _>>()?;
    if coefficients.len() != feature_names.len() {
        return Err(invalid(
            "INVALID_LOCKED_CONFIG",
            "locked coefficients must align with locked featureNames",
        ));
    }
    let standardization_raw = require_object(
        locked
            .get("standardization")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.standardization is required"))?,
        "locked.standardization",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let standardization = Standardization {
        sleep_mean: require_f64(standardization_raw, "sleepMean", "locked.standardization")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        sleep_sd: require_f64(standardization_raw, "sleepSd", "locked.standardization")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        exercise_mean: require_f64(standardization_raw, "exerciseMean", "locked.standardization")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        exercise_sd: require_f64(standardization_raw, "exerciseSd", "locked.standardization")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
    };
    let summaries = require_object(
        locked
            .get("summaries")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.summaries is required"))?,
        "locked.summaries",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let (_, missing) = raw_vector(&context, &selected_features, &context_scales_from_lock(summaries)?, "context")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if !missing.is_empty() && !marginalize {
        return Err(insufficient(
            "MISSING_CONTEXT",
            format!(
                "missing context features without marginalization: {}",
                missing.join(",")
            ),
        ));
    }
    let missing_features: Vec<Feature> = selected_features
        .iter()
        .filter(|feature| missing.contains(&feature.name().to_string()))
        .copied()
        .collect();
    let contexts = expand_contexts(&context, &missing_features, summaries)?;
    let mut context_probabilities = [0.0_f64; 5];
    let mut baseline_probabilities = [0.0_f64; 5];
    let mut context_eta_sum = 0.0;
    let mut baseline_eta = 0.0;
    let mut used = 0_usize;
    for variant in &contexts {
        let (variant_raw, variant_missing) = raw_vector(
            variant,
            &selected_features,
            &context_scales_from_lock(summaries)?,
            "context",
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !variant_missing.is_empty() {
            return Err(insufficient(
                "MISSING_CONTEXT",
                "marginalized context still contains a missing feature",
            ));
        }
        let Some(features) = standardized_vector(&variant_raw, &selected_features, &standardization)
            .map_err(|message| invalid("INVALID_INPUT", message))?
        else {
            return Err(insufficient("MISSING_CONTEXT", "context feature missing"));
        };
        let (context_distribution, baseline_distribution, context_eta, base_eta) =
            distributions(&features, &baseline, &coefficients);
        for level in 0..5 {
            context_probabilities[level] += context_distribution[level];
            baseline_probabilities[level] += baseline_distribution[level];
        }
        context_eta_sum += context_eta;
        baseline_eta = base_eta;
        used += 1;
    }
    for level in 0..5 {
        context_probabilities[level] /= used as f64;
        baseline_probabilities[level] /= used as f64;
    }
    let context_eta = context_eta_sum / used as f64;
    let effective_model = require_string(&locked, "effectiveModel", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let (selected, selected_name) = if effective_model == "context" {
        (context_probabilities, "context")
    } else {
        (baseline_probabilities, "baseline")
    };
    let prediction = json!({
        "targetKey": target.target_key,
        "predictAtMs": target.predict_at_ms,
        "targetFromMs": target.target_from_ms,
        "targetThroughMs": target.target_through_ms,
        "scale": target.scale,
        "probabilities": selected,
        "baselineProbabilities": baseline_probabilities
    });
    let output = json!({
        "status": "OK",
        "prediction": prediction,
        "details": {
            "taskId": task_id,
            "taskVersion": task_version,
            "selectedModel": selected_name,
            "longTermTheta": finite_or_null(baseline.theta),
            "longTermThetaModified": false,
            "baselineEta": finite_or_null(baseline_eta),
            "contextEta": finite_or_null(context_eta),
            "deltaEta": finite_or_null(context_eta - baseline_eta),
            "contextProbabilities": context_probabilities,
            "missingFeatures": missing,
            "marginalization": if missing.is_empty() {
                "none".to_string()
            } else {
                format!("empirical_quantiles_{used}_variants")
            },
            "predictAtMs": target.predict_at_ms,
            "configHash": config_hash
        },
        "configHash": config_hash
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({"variants": used, "missingFeatures": missing.len()}),
        json!({"effectiveModel": effective_model}),
    ))
}

fn retrieve_features(names: &[String]) -> Result<Vec<Feature>, ModelError> {
    let mut features = Vec::with_capacity(names.len());
    for name in names {
        let feature = match name.as_str() {
            "sleep" => Feature::Sleep,
            "fatigue" => Feature::Fatigue,
            "stress" => Feature::Stress,
            "energy" => Feature::Energy,
            "timeOfDaySin" | "timeOfDayCos" => {
                if !features.contains(&Feature::TimeOfDay) {
                    features.push(Feature::TimeOfDay);
                }
                continue;
            }
            "exercise" => Feature::Exercise,
            _ => {
                return Err(invalid(
                    "INVALID_LOCKED_CONFIG",
                    format!("unknown locked feature {name}"),
                ))
            }
        };
        features.push(feature);
    }
    Ok(features)
}

fn context_scales_from_lock(summaries: &Map<String, Value>) -> Result<ContextScales, ModelError> {
    let mut scales = ContextScales::default();
    for (key, slot) in [
        ("fatigue", &mut scales.fatigue),
        ("stress", &mut scales.stress),
        ("energy", &mut scales.energy),
    ] {
        if let Some(summary) = summaries.get(key).and_then(Value::as_object) {
            let min = summary.get("min").and_then(Value::as_f64).unwrap_or(0.0);
            let max = summary.get("max").and_then(Value::as_f64).unwrap_or(1.0);
            *slot = Some(ScaleRange { min, max });
        }
    }
    Ok(scales)
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(map, &["predictions", "labels"])?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(crate::models::common::DEFAULT_PROBABILITY_TOLERANCE);
    let predictions_raw = require_array(
        map.get("predictions")
            .ok_or_else(|| invalid("INVALID_INPUT", "predictions is required"))?,
        "predictions",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if predictions_raw.len() > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "predictions exceed maxObservations",
        ));
    }
    let mut predictions = Vec::with_capacity(predictions_raw.len());
    for (index, value) in predictions_raw.iter().enumerate() {
        predictions.push(
            parse_prediction(value, tolerance, &format!("predictions[{index}]"))
                .map_err(|message| invalid("INVALID_PREDICTION", message))?,
        );
    }
    let labels_raw = require_array(
        map.get("labels")
            .ok_or_else(|| invalid("INVALID_INPUT", "labels is required"))?,
        "labels",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut labels = Vec::with_capacity(labels_raw.len());
    for (index, value) in labels_raw.iter().enumerate() {
        labels.push(
            parse_label(value, &format!("labels[{index}]"))
                .map_err(|message| invalid("INVALID_LABEL", message))?,
        );
    }
    let report = score_predictions(&predictions, &labels, payload.as_of_ms, payload.seed)?;
    let metrics = score_report_json(&report);
    let output = json!({
        "metrics": metrics,
        "zeroProbabilityHandling": "clamp at f64 EPSILON before log",
        "improvementDefinition": "baseline loss minus candidate loss; positive favours context"
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        metrics,
        json!({"targetsScored": report.per_target.len()}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;

    fn payload(stage: &str, as_of: i64, input: Value) -> CommonPayload {
        CommonPayload::parse(&json!({
            "schemaVersion": 2,
            "jobKey": "context-test",
            "modelCode": "ability-context-v1",
            "mode": "context",
            "stage": stage,
            "inputRevision": "rev-1",
            "asOfMs": as_of,
            "seed": 20261202,
            "budget": {"maxObservations": 5000, "maxCandidates": 64, "maxIterations": 1000, "maxThreads": 1},
            "dataOrigin": "synthetic",
            "input": input
        }))
        .unwrap()
    }

    fn baseline() -> Value {
        json!({
            "theta": 0.0,
            "discrimination": 1.2,
            "thresholds": [-1.5, -0.5, 0.5, 1.5],
            "calibrated": true,
            "scaleVersion": "ability-0-4",
            "calibrationVersion": "cal-2026-12",
            "effectiveFromMs": 0,
            "status": "active"
        })
    }

    fn rating(
        id: &str,
        day: i64,
        level: u8,
        sleep: Option<f64>,
        fatigue: Option<f64>,
        consent: bool,
        reported_at: Option<i64>,
    ) -> Value {
        json!({
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "evidenceId": id,
            "revision": 1,
            "occurredAtMs": day * DAY,
            "availableAtMs": day * DAY,
            "source": "task_verified",
            "target": "thinking",
            "scale": "ordinal_0_4",
            "value": level,
            "taskId": "task-logic",
            "rubricVersion": "rubric-v1",
            "assistance": "independent",
            "independentContribution": true,
            "reviewStatus": "system_verified",
            "confidence": 1.0,
            "localDate": format!("2026-12-{:02}", (day % 28) + 1),
            "context": {
                "sleepHours": sleep,
                "fatigue": fatigue,
                "stress": 5,
                "energy": 5,
                "exerciseMinutes": 20.0 + (day % 7) as f64 * 5.0,
                "localTimeMinutes": 480 + day % 8 * 60,
                "timezoneOffsetMinutes": 480,
                "source": "self_report",
                "consent": consent,
                "reportedAtMs": reported_at.unwrap_or(day * DAY)
            }
        })
    }

    fn synthetic_rows(days: i64) -> Vec<Value> {
        (1..=days)
            .map(|day| {
                let fatigue = (day % 11) as f64;
                let sleep = 6.5 + (day % 4) as f64 * 0.5;
                let eta = -0.45 * (fatigue - 5.0) / 5.0 + 0.55 * (sleep - 8.0);
                let level = (2.0 + 1.6 * eta).round().clamp(0.0, 4.0) as u8;
                rating(
                    &format!("r{day:02}"),
                    day,
                    level,
                    Some(sleep),
                    Some(fatigue),
                    true,
                    None,
                )
            })
            .collect()
    }

    fn base_input(ratings: Vec<Value>) -> Value {
        json!({
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "taskId": "task-logic",
            "taskVersion": "rubric-v1",
            "baseline": baseline(),
            "features": ["sleep", "fatigue"],
            "contextScales": {
                "fatigue": {"min": 0, "max": 10, "unit": "scale_0_10"},
                "stress": {"min": 0, "max": 10, "unit": "scale_0_10"},
                "energy": {"min": 0, "max": 10, "unit": "scale_0_10"}
            },
            "ridgeLambda": 0.1,
            "ratings": ratings
        })
    }

    #[test]
    fn context_changes_prediction_but_not_the_long_term_baseline() {
        let selected = select(&payload("select", 60 * DAY, base_input(synthetic_rows(40)))).unwrap();
        assert_eq!(selected.status, Status::Ok);
        let sleep_coefficient = selected.output["coefficients"][0]["coefficient"]
            .as_f64()
            .unwrap();
        assert!(sleep_coefficient > 0.1, "sleep={sleep_coefficient}");
        let fatigue_coefficient = selected.output["coefficients"][1]["coefficient"]
            .as_f64()
            .unwrap();
        assert!(fatigue_coefficient < -0.1, "fatigue={fatigue_coefficient}");
        assert_eq!(selected.output["baselineModified"], false);

        let locked = selected.output["locked"].clone();
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "taskId": "task-logic",
            "taskVersion": "rubric-v1",
            "target": {
                "targetKey": "next",
                "participantKey": "p1",
                "seriesKey": "ability.logic",
                "predictAtMs": 41 * DAY - 1,
                "targetFromMs": 41 * DAY,
                "targetThroughMs": 41 * DAY,
                "scale": "ordinal_0_4"
            },
            "context": {
                "sleepHours": 4.0,
                "fatigue": 9,
                "stress": 5,
                "energy": 5,
                "exerciseMinutes": 20,
                "localTimeMinutes": 600,
                "timezoneOffsetMinutes": 480,
                "source": "self_report",
                "consent": true
            },
            "locked": locked
        });
        let low_sleep = predict(&payload("predict", 60 * DAY, predict_input)).unwrap();
        let low_eta = low_sleep.output["details"]["contextEta"].as_f64().unwrap();
        let base_eta = low_sleep.output["details"]["baselineEta"].as_f64().unwrap();
        assert!(low_eta < base_eta);
        assert_eq!(low_sleep.output["details"]["longTermThetaModified"], false);
        assert_eq!(low_sleep.output["details"]["longTermTheta"], 0.0);
    }

    #[test]
    fn missing_sleep_is_marginalized_and_never_zero_filled() {
        let selected = select(&payload("select", 60 * DAY, base_input(synthetic_rows(40)))).unwrap();
        let locked = selected.output["locked"].clone();
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "taskId": "task-logic",
            "taskVersion": "rubric-v1",
            "target": {
                "targetKey": "next",
                "predictAtMs": 41 * DAY - 1,
                "targetFromMs": 41 * DAY,
                "targetThroughMs": 41 * DAY,
                "scale": "ordinal_0_4"
            },
            "context": {
                "fatigue": 5,
                "stress": 5,
                "energy": 5,
                "exerciseMinutes": 20,
                "localTimeMinutes": 600,
                "source": "self_report",
                "consent": true
            },
            "locked": locked
        });
        let predicted = predict(&payload("predict", 60 * DAY, predict_input)).unwrap();
        let method = predicted.output["details"]["marginalization"]
            .as_str()
            .unwrap();
        assert!(method.starts_with("empirical_quantiles"));
        assert!(predicted.output["details"]["missingFeatures"]
            .as_array()
            .unwrap()
            .iter()
            .any(|value| value == "sleep"));
    }

    #[test]
    fn non_consented_context_and_late_reports_are_excluded() {
        let mut rows = synthetic_rows(40);
        rows.push(rating("noconsent", 41, 4, Some(8.0), Some(5.0), false, None));
        rows.push(rating(
            "late",
            42,
            4,
            Some(8.0),
            Some(5.0),
            true,
            Some(43 * DAY),
        ));
        let outcome = select(&payload("select", 60 * DAY, base_input(rows))).unwrap();
        assert_eq!(outcome.diagnostics["rowsNoConsent"], 1);
        assert_eq!(outcome.diagnostics["rowsLateContext"], 1);
        assert_eq!(outcome.output["target"]["observations"], 40);
    }

    #[test]
    fn task_version_mismatch_is_rejected() {
        let mut rows = synthetic_rows(40);
        rows[0]["rubricVersion"] = json!("rubric-v0");
        let outcome = select(&payload("select", 60 * DAY, base_input(rows))).unwrap();
        assert_eq!(outcome.diagnostics["rowsTaskMismatch"], 1);
    }

    #[test]
    fn constant_context_feature_is_not_identifiable() {
        let mut rows = synthetic_rows(40);
        for row in &mut rows {
            row["context"]["sleepHours"] = json!(8.0);
        }
        let error = select(&payload("select", 60 * DAY, base_input(rows))).unwrap_err();
        assert_eq!(error.reason_codes[0], "FEATURE_NOT_IDENTIFIABLE");
    }

    #[test]
    fn tampered_context_lock_fail_closed() {
        let selected = select(&payload("select", 60 * DAY, base_input(synthetic_rows(40)))).unwrap();
        let mut locked = selected.output["locked"].clone();
        locked["coefficients"][0] = json!(5.0);
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "ability.logic",
            "taskId": "task-logic",
            "taskVersion": "rubric-v1",
            "target": {
                "targetKey": "next",
                "predictAtMs": 41 * DAY - 1,
                "targetFromMs": 41 * DAY,
                "targetThroughMs": 41 * DAY,
                "scale": "ordinal_0_4"
            },
            "context": {
                "sleepHours": 7.0,
                "fatigue": 5,
                "stress": 5,
                "energy": 5,
                "exerciseMinutes": 20,
                "localTimeMinutes": 600,
                "source": "self_report",
                "consent": true
            },
            "locked": locked
        });
        let error = predict(&payload("predict", 60 * DAY, predict_input)).unwrap_err();
        assert_eq!(error.reason_codes[0], "CONFIG_HASH_MISMATCH");
    }
}