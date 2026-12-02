use std::collections::{BTreeSet, HashMap};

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
use crate::stats::{block_bootstrap, graded_response_probability, mean};

const RATE_KEYS: [&str; 3] = ["alpha", "beta", "rho"];
const RATE_MIN: f64 = 0.02;
const RATE_SPAN: f64 = 0.33;
const MODEL_VERSION: &str = "habit-hier-map-0.1.0";
const MIN_TARGET_OBSERVATIONS: usize = 12;
const MIN_TARGET_DATES: usize = 8;
const MAX_PRIOR_SD: f64 = 5.0;

fn transition_for(key: &str) -> Option<Transition> {
    match key {
        "alpha" => Some(Transition::Reinforcement),
        "beta" => Some(Transition::Decline),
        "rho" => Some(Transition::Recovery),
        _ => None,
    }
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "habit hierarchical supports select, predict and score",
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Transition {
    None,
    Reinforcement,
    Decline,
    Recovery,
}

#[derive(Debug, Clone)]
struct HabitRating {
    evidence: EvidenceRow,
    transition: Transition,
}

#[derive(Debug, Clone, Copy)]
struct HabitParameters {
    h_min: f64,
    h_max: f64,
    q: f64,
    discrimination: f64,
    thresholds: [f64; 4],
    calibrated: bool,
}

impl HabitParameters {
    fn validate(&self, context: &str) -> Result<(), String> {
        if !self.h_min.is_finite()
            || !self.h_max.is_finite()
            || self.h_min < 0.0
            || self.h_max > 4.0
            || self.h_min >= self.h_max
        {
            return Err(format!("{context}.hMin/hMax must satisfy 0 <= hMin < hMax <= 4"));
        }
        if !self.q.is_finite() || self.q < 0.0 || self.q > 10.0 {
            return Err(format!("{context}.q must be finite within 0-10"));
        }
        if !self.discrimination.is_finite() || self.discrimination <= 0.0 {
            return Err(format!("{context}.discrimination must be positive"));
        }
        for (index, threshold) in self.thresholds.iter().enumerate() {
            if !threshold.is_finite() || (index > 0 && *threshold <= self.thresholds[index - 1]) {
                return Err(format!("{context}.thresholds must be strictly increasing"));
            }
        }
        Ok(())
    }

    fn matches(&self, other: &HabitParameters) -> bool {
        (self.h_min - other.h_min).abs() < 1e-9
            && (self.h_max - other.h_max).abs() < 1e-9
            && (self.discrimination - other.discrimination).abs() < 1e-9
            && self
                .thresholds
                .iter()
                .zip(other.thresholds.iter())
                .all(|(a, b)| (a - b).abs() < 1e-9)
    }
}

#[derive(Debug, Clone)]
struct PriorRecord {
    mean: f64,
    sd: f64,
    available_at_ms: i64,
    revision: i64,
    independent_evidence_count: usize,
    measurement_version: String,
    source_scope: String,
    source_rights: Vec<String>,
}

#[derive(Debug, Clone)]
struct Topic {
    topic_key: String,
    series_key: String,
    dimension: String,
    construct_key: String,
    measurement_version: String,
    compatible: bool,
    parameters: HabitParameters,
    scale_version: String,
    calibration_version: String,
    ratings: Vec<HabitRating>,
    incumbent: [f64; 3],
    prior: Option<PriorRecord>,
}

#[derive(Debug, Clone)]
struct PriorConfig {
    mu_global: f64,
    tau_group: f64,
    tau_user_default: f64,
    tau_topic: f64,
    tau_min: f64,
}

impl Default for PriorConfig {
    fn default() -> Self {
        Self {
            mu_global: 0.0,
            tau_group: 1.0,
            tau_user_default: 1.0,
            tau_topic: 0.75,
            tau_min: 0.05,
        }
    }
}

#[derive(Debug, Clone)]
struct Pair {
    transition: Transition,
    previous_level: usize,
    next_level: usize,
    next_at_ms: i64,
    next_date: String,
}

#[derive(Debug, Clone)]
struct TopicEstimate {
    topic_key: String,
    z: f64,
    variance: f64,
}

#[derive(Debug, Clone)]
struct UserPrior {
    mean: f64,
    sd: f64,
    source: &'static str,
    topics: Vec<String>,
    between_variance: Option<f64>,
    weighted_mean: Option<f64>,
}

#[derive(Debug, Clone)]
struct SensitivityFit {
    prior_sd: f64,
    map_z: Option<f64>,
    map_rate: Option<f64>,
    interval: Option<(f64, f64)>,
}

#[derive(Debug, Clone)]
struct RateFit {
    status: &'static str,
    map_z: Option<f64>,
    map_rate: Option<f64>,
    posterior_sd: Option<f64>,
    interval: Option<(f64, f64)>,
    hessian: Option<f64>,
    events: usize,
    distinct_dates: usize,
    fixed_reason: Option<String>,
    sensitivity: Vec<SensitivityFit>,
}

#[derive(Debug, Clone)]
struct HoldoutReport {
    pairs: usize,
    train_pairs: usize,
    candidate_loss: Option<f64>,
    baseline_loss: Option<f64>,
    improvement: Option<f64>,
    interval: Option<(f64, f64)>,
    improves_baseline: bool,
}

fn rate_from_z(z: f64) -> f64 {
    RATE_MIN + RATE_SPAN / (1.0 + (-z).exp())
}

fn clamp_z(z: f64) -> f64 {
    z.clamp(-8.0, 8.0)
}

fn date_key(row: &EvidenceRow) -> String {
    row.local_date
        .clone()
        .unwrap_or_else(|| (row.occurred_at_ms.div_euclid(DAY_MS)).to_string())
}

fn parse_transition(value: &Value, context: &str) -> Result<Transition, String> {
    let text = value
        .as_str()
        .ok_or_else(|| format!("{context} must be a string"))?;
    match text {
        "none" => Ok(Transition::None),
        "reinforcement" => Ok(Transition::Reinforcement),
        "decline" => Ok(Transition::Decline),
        "recovery" => Ok(Transition::Recovery),
        _ => Err(format!("{context} is not a supported transition")),
    }
}

fn parse_habit_rating(value: &Value, context: &str) -> Result<HabitRating, String> {
    let map = require_object(value, context)?;
    let transition_raw = map
        .get("transition")
        .ok_or_else(|| format!("{context}.transition is required"))?;
    let transition = parse_transition(transition_raw, &format!("{context}.transition"))?;
    let mut evidence_map = map.clone();
    evidence_map.remove("transition");
    let evidence = parse_evidence(&Value::Object(evidence_map), context)?;
    Ok(HabitRating {
        evidence,
        transition,
    })
}

fn parse_parameters(map: &Map<String, Value>, context: &str) -> Result<HabitParameters, String> {
    let parameters = require_object(
        map.get("parameters")
            .ok_or_else(|| format!("{context}.parameters is required"))?,
        &format!("{context}.parameters"),
    )?;
    reject_unknown_fields(
        parameters,
        &["hMin", "hMax", "q", "discrimination", "thresholds", "calibrated"],
        &format!("{context}.parameters"),
    )?;
    let h_min = require_f64(parameters, "hMin", &format!("{context}.parameters"))?;
    let h_max = require_f64(parameters, "hMax", &format!("{context}.parameters"))?;
    let q = require_f64(parameters, "q", &format!("{context}.parameters"))?;
    let discrimination =
        require_f64(parameters, "discrimination", &format!("{context}.parameters"))?;
    let threshold_raw = require_array(
        parameters
            .get("thresholds")
            .ok_or_else(|| format!("{context}.parameters.thresholds is required"))?,
        &format!("{context}.parameters.thresholds"),
    )?;
    if threshold_raw.len() != 4 {
        return Err(format!("{context}.parameters.thresholds must have 4 entries"));
    }
    let mut thresholds = [0.0_f64; 4];
    for (index, item) in threshold_raw.iter().enumerate() {
        thresholds[index] = item
            .as_f64()
            .filter(|value| value.is_finite())
            .ok_or_else(|| format!("{context}.parameters.thresholds must be finite"))?;
    }
    let calibrated = require_bool(parameters, "calibrated", &format!("{context}.parameters"))?;
    let parsed = HabitParameters {
        h_min,
        h_max,
        q,
        discrimination,
        thresholds,
        calibrated,
    };
    parsed.validate(&format!("{context}.parameters"))?;
    Ok(parsed)
}

fn parse_calibration(map: &Map<String, Value>, context: &str) -> Result<(String, String, i64, String), String> {
    let calibration = require_object(
        map.get("calibration")
            .ok_or_else(|| format!("{context}.calibration is required"))?,
        &format!("{context}.calibration"),
    )?;
    reject_unknown_fields(
        calibration,
        &["scaleVersion", "calibrationVersion", "effectiveFromMs", "status"],
        &format!("{context}.calibration"),
    )?;
    let scale_version = require_string(calibration, "scaleVersion", &format!("{context}.calibration"))?;
    let calibration_version =
        require_string(calibration, "calibrationVersion", &format!("{context}.calibration"))?;
    let effective =
        require_i64(calibration, "effectiveFromMs", &format!("{context}.calibration"))?;
    let status = require_string(calibration, "status", &format!("{context}.calibration"))?;
    Ok((scale_version, calibration_version, effective, status))
}

fn parse_incumbent(map: &Map<String, Value>, context: &str) -> Result<[f64; 3], String> {
    let incumbent = require_object(
        map.get("incumbent")
            .ok_or_else(|| format!("{context}.incumbent is required"))?,
        &format!("{context}.incumbent"),
    )?;
    reject_unknown_fields(
        incumbent,
        &RATE_KEYS,
        &format!("{context}.incumbent"),
    )?;
    let mut rates = [0.0_f64; 3];
    for (index, key) in RATE_KEYS.iter().enumerate() {
        let rate = require_f64(incumbent, key, &format!("{context}.incumbent"))?;
        if !(RATE_MIN..=RATE_MIN + RATE_SPAN).contains(&rate) {
            return Err(format!(
                "{context}.incumbent.{key} must lie within {RATE_MIN}-{}",
                RATE_MIN + RATE_SPAN
            ));
        }
        rates[index] = rate;
    }
    Ok(rates)
}

fn parse_prior_record(map: &Map<String, Value>, context: &str) -> Result<Option<PriorRecord>, String> {
    let Some(raw) = map.get("prior") else {
        return Ok(None);
    };
    if raw.is_null() {
        return Ok(None);
    }
    let prior = require_object(raw, &format!("{context}.prior"))?;
    reject_unknown_fields(
        prior,
        &[
            "sourceScope",
            "measurementVersion",
            "availableAtMs",
            "revision",
            "mean",
            "sd",
            "independentEvidenceCount",
            "sourceRights",
        ],
        &format!("{context}.prior"),
    )?;
    let source_scope = require_string(prior, "sourceScope", &format!("{context}.prior"))?;
    let measurement_version =
        require_string(prior, "measurementVersion", &format!("{context}.prior"))?;
    let available_at_ms = require_i64(prior, "availableAtMs", &format!("{context}.prior"))?;
    let revision = require_i64(prior, "revision", &format!("{context}.prior"))?;
    if revision < 1 || available_at_ms < 0 {
        return Err(format!("{context}.prior revision/availableAtMs is invalid"));
    }
    let mean = require_f64(prior, "mean", &format!("{context}.prior"))?;
    let sd = require_f64(prior, "sd", &format!("{context}.prior"))?;
    if !mean.is_finite() || !sd.is_finite() || sd <= 0.0 || sd > MAX_PRIOR_SD {
        return Err(format!("{context}.prior mean/sd is invalid"));
    }
    let independent_evidence_count = require_i64(
        prior,
        "independentEvidenceCount",
        &format!("{context}.prior"),
    )?;
    if independent_evidence_count < 1 {
        return Err(format!(
            "{context}.prior.independentEvidenceCount must be at least 1"
        ));
    }
    let rights_raw = require_array(
        prior
            .get("sourceRights")
            .ok_or_else(|| format!("{context}.prior.sourceRights is required"))?,
        &format!("{context}.prior.sourceRights"),
    )?;
    let mut source_rights = Vec::new();
    for item in rights_raw {
        let right = item
            .as_str()
            .ok_or_else(|| format!("{context}.prior.sourceRights must be strings"))?;
        if right.is_empty() {
            return Err(format!("{context}.prior.sourceRights must not be empty"));
        }
        source_rights.push(right.to_string());
    }
    if source_rights.is_empty() {
        return Err(format!("{context}.prior.sourceRights must not be empty"));
    }
    Ok(Some(PriorRecord {
        mean,
        sd,
        available_at_ms,
        revision,
        independent_evidence_count: independent_evidence_count as usize,
        measurement_version,
        source_scope,
        source_rights,
    }))
}

fn parse_topic(value: &Value, index: usize) -> Result<Topic, String> {
    let context = format!("topics[{index}]");
    let map = require_object(value, &context)?;
    reject_unknown_fields(
        map,
        &[
            "topicKey",
            "seriesKey",
            "dimension",
            "constructKey",
            "measurementVersion",
            "compatible",
            "parameters",
            "calibration",
            "ratings",
            "incumbent",
            "prior",
        ],
        &context,
    )?;
    let topic_key = require_string(map, "topicKey", &context)?;
    let series_key = require_string(map, "seriesKey", &context)?;
    let dimension = require_string(map, "dimension", &context)?;
    if !matches!(dimension.as_str(), "initiation" | "execution") {
        return Err(format!("{context}.dimension must be initiation or execution"));
    }
    let construct_key = require_string(map, "constructKey", &context)?;
    let measurement_version = require_string(map, "measurementVersion", &context)?;
    let compatible = require_bool(map, "compatible", &context)?;
    let parameters = parse_parameters(map, &context)?;
    let (scale_version, calibration_version, effective, status) = parse_calibration(map, &context)?;
    if !parameters.calibrated || status != "active" {
        return Err(format!(
            "{context} requires an active calibrated habit scale"
        ));
    }
    if effective < 0 {
        return Err(format!("{context}.calibration.effectiveFromMs must be non-negative"));
    }
    let ratings_raw = require_array(
        map.get("ratings")
            .ok_or_else(|| format!("{context}.ratings is required"))?,
        &format!("{context}.ratings"),
    )?;
    let mut ratings = Vec::with_capacity(ratings_raw.len());
    for (rating_index, item) in ratings_raw.iter().enumerate() {
        ratings.push(
            parse_habit_rating(item, &format!("{context}.ratings[{rating_index}]"))
                .map_err(|message| message.to_string())?,
        );
    }
    let incumbent = parse_incumbent(map, &context)?;
    let prior = parse_prior_record(map, &context)?;
    Ok(Topic {
        topic_key,
        series_key,
        dimension,
        construct_key,
        measurement_version,
        compatible,
        parameters,
        scale_version,
        calibration_version,
        ratings,
        incumbent,
        prior,
    })
}

fn parse_prior_config(map: &Map<String, Value>) -> Result<PriorConfig, String> {
    let Some(raw) = map.get("priorConfig") else {
        return Ok(PriorConfig::default());
    };
    if raw.is_null() {
        return Ok(PriorConfig::default());
    }
    let config = require_object(raw, "priorConfig")?;
    reject_unknown_fields(
        config,
        &[
            "muGlobalMean",
            "tauGroupSd",
            "tauUserDefaultSd",
            "tauTopicSd",
            "tauMinSd",
        ],
        "priorConfig",
    )?;
    let mut parsed = PriorConfig::default();
    if let Some(value) = optional_f64(config, "muGlobalMean", "priorConfig")? {
        parsed.mu_global = value;
    }
    for (key, slot, low, high) in [
        ("tauGroupSd", &mut parsed.tau_group, 0.05, 5.0),
        ("tauUserDefaultSd", &mut parsed.tau_user_default, 0.05, 5.0),
        ("tauTopicSd", &mut parsed.tau_topic, 0.01, 5.0),
        ("tauMinSd", &mut parsed.tau_min, 0.01, 2.0),
    ] {
        if let Some(value) = optional_f64(config, key, "priorConfig")? {
            if !(low..=high).contains(&value) {
                return Err(format!("priorConfig.{key} must be within {low}-{high}"));
            }
            *slot = value;
        }
    }
    if parsed.tau_min > parsed.tau_topic {
        return Err("priorConfig.tauMinSd must not exceed tauTopicSd".to_string());
    }
    Ok(parsed)
}

fn filter_ratings(
    topic: &Topic,
    as_of_ms: i64,
) -> Result<(Vec<HabitRating>, Value), ModelError> {
    let mut latest: HashMap<String, HabitRating> = HashMap::new();
    for rating in &topic.ratings {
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
    let mut deleted = 0;
    let mut future = 0;
    let mut missing = 0;
    let mut wrong_source = 0;
    let mut wrong_target = 0;
    let mut wrong_scale = 0;
    let mut wrong_series = 0;
    for rating in latest.into_values() {
        if rating.evidence.deleted == Some(true) {
            deleted += 1;
            continue;
        }
        if rating.evidence.available_at_ms > as_of_ms {
            future += 1;
            continue;
        }
        if rating.evidence.source != "self_report" {
            wrong_source += 1;
            continue;
        }
        if rating.evidence.series_key != topic.series_key {
            wrong_series += 1;
            continue;
        }
        if rating.evidence.target != topic.dimension {
            wrong_target += 1;
            continue;
        }
        if rating.evidence.scale != "ordinal_0_4" {
            wrong_scale += 1;
            continue;
        }
        if rating.evidence.value.is_none() {
            missing += 1;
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
            "rowsDeleted": deleted,
            "rowsFutureExcluded": future,
            "rowsMissingValue": missing,
            "rowsNonSelfReport": wrong_source,
            "rowsWrongTarget": wrong_target,
            "rowsWrongScale": wrong_scale,
            "rowsWrongSeries": wrong_series
        }),
    ))
}

fn build_pairs(ratings: &[HabitRating]) -> Vec<Pair> {
    let mut pairs = Vec::new();
    for window in ratings.windows(2) {
        let previous = &window[0];
        let next = &window[1];
        if previous.transition == Transition::None {
            continue;
        }
        let previous_level = previous.evidence.value.unwrap_or(0.0) as usize;
        let next_level = next.evidence.value.unwrap_or(0.0) as usize;
        pairs.push(Pair {
            transition: previous.transition,
            previous_level,
            next_level,
            next_at_ms: next.evidence.occurred_at_ms,
            next_date: date_key(&next.evidence),
        });
    }
    pairs
}

fn transition_mean(level: usize, transition: Transition, rate: f64, parameters: &HabitParameters) -> f64 {
    let h = parameters.h_min
        + (parameters.h_max - parameters.h_min) * (level.min(4) as f64) / 4.0;
    let moved = match transition {
        Transition::Reinforcement => h + rate * (parameters.h_max - h),
        Transition::Decline => h - rate * (h - parameters.h_min),
        Transition::Recovery => h + rate * (parameters.h_max - h),
        Transition::None => h,
    };
    moved.clamp(parameters.h_min, parameters.h_max)
}

fn ordinal_probability(level: usize, mean_level: f64, parameters: &HabitParameters) -> f64 {
    let center = (parameters.h_min + parameters.h_max) / 2.0;
    graded_response_probability(
        level,
        mean_level - center,
        parameters.discrimination,
        &parameters.thresholds,
    )
    .unwrap_or(0.0)
}

fn pair_log_likelihood(pair: &Pair, rate: f64, parameters: &HabitParameters) -> f64 {
    let predicted = transition_mean(pair.previous_level, pair.transition, rate, parameters);
    let probability = ordinal_probability(pair.next_level, predicted, parameters);
    probability.max(1e-300).ln()
}

fn rate_log_posterior(
    pairs: &[Pair],
    key: &str,
    z: f64,
    parameters: &HabitParameters,
    prior_mean: f64,
    prior_sd: f64,
) -> f64 {
    let Some(transition) = transition_for(key) else {
        return f64::NEG_INFINITY;
    };
    let rate = rate_from_z(clamp_z(z));
    let mut total = 0.0;
    for pair in pairs {
        if pair.transition == transition {
            total += pair_log_likelihood(pair, rate, parameters);
        }
    }
    let prior = -0.5 * ((z - prior_mean) / prior_sd).powi(2);
    total + prior
}

fn maximize_1d<F: Fn(f64) -> f64>(function: F, low: f64, high: f64) -> (f64, f64) {
    let ratio = (5.0_f64.sqrt() - 1.0) / 2.0;
    let mut a = low;
    let mut b = high;
    let mut c = b - ratio * (b - a);
    let mut d = a + ratio * (b - a);
    let mut fc = function(c);
    let mut fd = function(d);
    for _ in 0..200 {
        if (b - a).abs() < 1e-10 {
            break;
        }
        if fc > fd {
            b = d;
            d = c;
            fd = fc;
            c = b - ratio * (b - a);
            fc = function(c);
        } else {
            a = c;
            c = d;
            fc = fd;
            d = a + ratio * (b - a);
            fd = function(d);
        }
    }
    let x = (a + b) / 2.0;
    (x, function(x))
}

fn log_posterior_second_derivative<F: Fn(f64) -> f64>(function: &F, x: f64) -> f64 {
    let h = 1e-3;
    (function(x + h) - 2.0 * function(x) + function(x - h)) / (h * h)
}

fn laplace_sd<F: Fn(f64) -> f64>(
    function: &F,
    map_z: f64,
) -> Option<(f64, f64)> {
    let second = log_posterior_second_derivative(function, map_z);
    if !second.is_finite() || second >= -1e-6 {
        return None;
    }
    let sd = (-second).sqrt().recip();
    if !sd.is_finite() || sd <= 0.0 {
        return None;
    }
    Some((sd, second))
}

fn count_distinct_dates(pairs: &[Pair], transition: Transition) -> usize {
    pairs
        .iter()
        .filter(|pair| pair.transition == transition)
        .map(|pair| pair.next_date.as_str())
        .collect::<BTreeSet<_>>()
        .len()
}

fn count_events(pairs: &[Pair], transition: Transition) -> usize {
    pairs
        .iter()
        .filter(|pair| pair.transition == transition)
        .count()
}

fn fit_rate(
    pairs: &[Pair],
    key: &str,
    parameters: &HabitParameters,
    prior_mean: f64,
    prior_sd: f64,
) -> RateFit {
    let Some(transition) = transition_for(key) else {
        return RateFit {
            status: "FIXED",
            map_z: None,
            map_rate: None,
            posterior_sd: None,
            interval: None,
            hessian: None,
            events: 0,
            distinct_dates: 0,
            fixed_reason: Some("UNKNOWN_RATE_KEY".to_string()),
            sensitivity: Vec::new(),
        };
    };
    let events = count_events(pairs, transition);
    let distinct_dates = count_distinct_dates(pairs, transition);
    let fixed = |reason: &str, sensitivity: Vec<SensitivityFit>| RateFit {
        status: "FIXED",
        map_z: None,
        map_rate: None,
        posterior_sd: None,
        interval: None,
        hessian: None,
        events,
        distinct_dates,
        fixed_reason: Some(reason.to_string()),
        sensitivity,
    };
    if events < 2 || distinct_dates < 2 {
        return fixed("INSUFFICIENT_TRANSITION_EVIDENCE", Vec::new());
    }
    let function = |z: f64| {
        rate_log_posterior(pairs, key, z, parameters, prior_mean, prior_sd)
    };
    let (map_z, map_value) = maximize_1d(function, -8.0, 8.0);
    if !map_value.is_finite() {
        return fixed("NUMERICAL_FAILURE", Vec::new());
    }
    if map_z <= -6.0 || map_z >= 6.0 {
        return fixed("POSTERIOR_BOUNDARY_SATURATED", Vec::new());
    }
    let Some((sd, hessian)) = laplace_sd(&function, map_z) else {
        return fixed("HESSIAN_NOT_NEGATIVE_DEFINITE", Vec::new());
    };
    if sd > 3.0 {
        return fixed("POSTERIOR_TOO_DIFFUSE", Vec::new());
    }
    let map_rate = rate_from_z(map_z);
    let interval = Some((
        rate_from_z(map_z - 1.96 * sd),
        rate_from_z(map_z + 1.96 * sd),
    ));
    let mut sensitivity = Vec::new();
    for multiplier in [0.5_f64, 2.0] {
        let variant_sd = (prior_sd * multiplier).clamp(0.01, MAX_PRIOR_SD);
        let variant = |z: f64| {
            rate_log_posterior(pairs, key, z, parameters, prior_mean, variant_sd)
        };
        let (variant_z, variant_value) = maximize_1d(variant, -8.0, 8.0);
        if variant_value.is_finite() {
            let variant_sd_z = laplace_sd(&variant, variant_z).map(|(value, _)| value);
            sensitivity.push(SensitivityFit {
                prior_sd: variant_sd,
                map_z: Some(variant_z),
                map_rate: Some(rate_from_z(variant_z)),
                interval: variant_sd_z.map(|value| {
                    (
                        rate_from_z(variant_z - 1.96 * value),
                        rate_from_z(variant_z + 1.96 * value),
                    )
                }),
            });
        } else {
            sensitivity.push(SensitivityFit {
                prior_sd: variant_sd,
                map_z: None,
                map_rate: None,
                interval: None,
            });
        }
    }
    RateFit {
        status: "OK",
        map_z: Some(map_z),
        map_rate: Some(map_rate),
        posterior_sd: Some(sd),
        interval,
        hessian: Some(hessian),
        events,
        distinct_dates,
        fixed_reason: None,
        sensitivity,
    }
}

fn estimate_transfer_topic(
    topic: &Topic,
    pairs: &[Pair],
    key: &str,
    as_of_ms: i64,
    group_prior: (f64, f64),
) -> Result<Option<TopicEstimate>, ModelError> {
    let Some(transition) = transition_for(key) else {
        return Ok(None);
    };
    let events = count_events(pairs, transition);
    let distinct_dates = count_distinct_dates(pairs, transition);
    if events < 2 || distinct_dates < 2 {
        return Ok(None);
    }
    let mut prior_mean = group_prior.0;
    let mut prior_sd = group_prior.1;
    if let Some(record) = &topic.prior {
        if record.available_at_ms > as_of_ms {
            return Ok(None);
        }
        if record.revision < 1 || record.measurement_version != topic.measurement_version {
            return Ok(None);
        }
        if record.source_scope == topic.topic_key {
            // A topic's own posterior must not be reused as its prior while its
            // observations are fitted again.
            return Ok(None);
        }
        if record.independent_evidence_count == 0 || record.source_rights.is_empty() {
            return Ok(None);
        }
        prior_mean = record.mean;
        prior_sd = record.sd.clamp(0.01, MAX_PRIOR_SD);
    }
    let function = |z: f64| {
        rate_log_posterior(pairs, key, z, &topic.parameters, prior_mean, prior_sd)
    };
    let (map_z, map_value) = maximize_1d(function, -8.0, 8.0);
    if !map_value.is_finite() || map_z <= -6.0 || map_z >= 6.0 {
        return Ok(None);
    }
    let Some((sd, _)) = laplace_sd(&function, map_z) else {
        return Ok(None);
    };
    if sd > 3.0 {
        return Ok(None);
    }
    Ok(Some(TopicEstimate {
        topic_key: topic.topic_key.clone(),
        z: map_z,
        variance: sd * sd,
    }))
}

fn user_prior(
    target_key: &str,
    estimates: &[(String, TopicEstimate)],
    config: &PriorConfig,
    group_enabled: bool,
    user_enabled: bool,
    key: &str,
) -> UserPrior {
    let relevant: Vec<&TopicEstimate> = estimates
        .iter()
        .filter(|(_, estimate)| estimate.topic_key != target_key)
        .filter(|(estimate_key, _)| estimate_key == key)
        .map(|(_, estimate)| estimate)
        .collect();
    let group_mean = if group_enabled { config.mu_global } else { 0.0 };
    let group_variance = if group_enabled {
        config.tau_group * config.tau_group
    } else {
        0.0
    };
    if !user_enabled || relevant.is_empty() {
        return UserPrior {
            mean: group_mean,
            sd: (group_variance + config.tau_topic * config.tau_topic)
                .sqrt()
                .max(config.tau_min),
            source: "configured_group_prior",
            topics: Vec::new(),
            between_variance: None,
            weighted_mean: None,
        };
    }
    if relevant.len() == 1 {
        let estimate = relevant[0];
        return UserPrior {
            mean: estimate.z,
            sd: (config.tau_user_default * config.tau_user_default
                + config.tau_topic * config.tau_topic)
                .sqrt(),
            source: "single_topic_default_sd",
            topics: vec![estimate.topic_key.clone()],
            between_variance: None,
            weighted_mean: Some(estimate.z),
        };
    }
    let total_weight: f64 = relevant.iter().map(|estimate| 1.0 / estimate.variance).sum();
    let weighted_mean: f64 = relevant
        .iter()
        .map(|estimate| estimate.z / estimate.variance)
        .sum::<f64>()
        / total_weight;
    let q_statistic: f64 = relevant
        .iter()
        .map(|estimate| (estimate.z - weighted_mean).powi(2) / estimate.variance)
        .sum();
    let between = ((q_statistic - (relevant.len() as f64 - 1.0)) / total_weight)
        .max(config.tau_min * config.tau_min);
    UserPrior {
        mean: weighted_mean,
        sd: (between + config.tau_topic * config.tau_topic).sqrt(),
        source: "leave_one_topic_out_empirical_bayes",
        topics: relevant.iter().map(|estimate| estimate.topic_key.clone()).collect(),
        between_variance: Some(between),
        weighted_mean: Some(weighted_mean),
    }
}

fn evaluate_holdout(
    target: &Topic,
    pairs: &[Pair],
    fits: &[RateFit; 3],
    user_priors: &[UserPrior; 3],
    iterations: usize,
    seed: i64,
) -> Result<HoldoutReport, ModelError> {
    let mut ordered = pairs.to_vec();
    ordered.sort_by_key(|pair| pair.next_at_ms);
    if ordered.len() < 8 {
        return Ok(HoldoutReport {
            pairs: ordered.len(),
            train_pairs: 0,
            candidate_loss: None,
            baseline_loss: None,
            improvement: None,
            interval: None,
            improves_baseline: false,
        });
    }
    let holdout_count = ((ordered.len() as f64) * 0.3).round().max(4.0) as usize;
    if holdout_count >= ordered.len() {
        return Ok(HoldoutReport {
            pairs: ordered.len(),
            train_pairs: 0,
            candidate_loss: None,
            baseline_loss: None,
            improvement: None,
            interval: None,
            improves_baseline: false,
        });
    }
    let split = ordered.len() - holdout_count;
    let train = &ordered[..split];
    let holdout = &ordered[split..];
    let mut candidate_losses = Vec::new();
    let mut baseline_losses = Vec::new();
    for (index, key) in RATE_KEYS.iter().enumerate() {
        if fits[index].status != "OK" {
            continue;
        }
        let Some(transition) = transition_for(key) else {
            continue;
        };
        let train_events = count_events(train, transition);
        if train_events < 2 {
            continue;
        }
        let function = |z: f64| {
            rate_log_posterior(
                train,
                key,
                z,
                &target.parameters,
                user_priors[index].mean,
                user_priors[index].sd,
            )
        };
        let (map_z, map_value) = maximize_1d(function, -8.0, 8.0);
        if !map_value.is_finite() || map_z <= -6.0 || map_z >= 6.0 {
            continue;
        }
        let Some((_, _)) = laplace_sd(&function, map_z) else {
            continue;
        };
        let candidate_rate = rate_from_z(map_z);
        let baseline_rate = target.incumbent[index];
        for pair in holdout.iter().filter(|pair| pair.transition == transition) {
            candidate_losses.push(pair_log_likelihood(pair, candidate_rate, &target.parameters));
            baseline_losses.push(pair_log_likelihood(pair, baseline_rate, &target.parameters));
        }
    }
    if candidate_losses.len() < 4 {
        return Ok(HoldoutReport {
            pairs: holdout.len(),
            train_pairs: train.len(),
            candidate_loss: None,
            baseline_loss: None,
            improvement: None,
            interval: None,
            improves_baseline: false,
        });
    }
    let candidate_loss = -mean(&candidate_losses);
    let baseline_loss = -mean(&baseline_losses);
    let improvements: Vec<f64> = baseline_losses
        .iter()
        .zip(candidate_losses.iter())
        .map(|(baseline, candidate)| candidate - baseline)
        .collect();
    let block = (improvements.len() / 4).clamp(2, 7);
    let interval = if improvements.len() >= block * 4 && iterations >= 200 {
        block_bootstrap(&improvements, block, iterations.min(1000), seed)
    } else {
        None
    };
    let improvement = mean(&improvements);
    let improves = improvement > 0.0 && interval.is_some_and(|(low, _)| low > 0.0);
    Ok(HoldoutReport {
        pairs: holdout.len(),
        train_pairs: train.len(),
        candidate_loss: Some(candidate_loss),
        baseline_loss: Some(baseline_loss),
        improvement: Some(improvement),
        interval,
        improves_baseline: improves,
    })
}

fn validate_target_scale(target: &crate::models::common::PredictionTarget) -> Result<(), ModelError> {
    if target.scale != "ordinal_0_4" {
        return Err(invalid(
            "SCALE_MISMATCH",
            "hierarchical habit target scale must be ordinal_0_4",
        ));
    }
    Ok(())
}

fn select(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "targetTopicKey",
            "topics",
            "priorConfig",
            "groupLayerEnabled",
            "userLayerEnabled",
            "minObservations",
            "minDistinctDates",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let target_topic_key = require_string(map, "targetTopicKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let config = parse_prior_config(map).map_err(|message| invalid("INVALID_INPUT", message))?;
    let group_enabled = optional_bool(map, "groupLayerEnabled", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(true);
    let user_enabled = optional_bool(map, "userLayerEnabled", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(true);
    let min_observations = optional_f64(map, "minObservations", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_TARGET_OBSERVATIONS)
        .max(MIN_TARGET_OBSERVATIONS);
    let min_dates = optional_f64(map, "minDistinctDates", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_TARGET_DATES)
        .max(MIN_TARGET_DATES);
    let topics_raw = require_array(
        map.get("topics")
            .ok_or_else(|| invalid("INVALID_INPUT", "topics is required"))?,
        "topics",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if topics_raw.len() > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "topics exceed maxObservations",
        ));
    }
    let mut topics = Vec::with_capacity(topics_raw.len());
    let mut seen = BTreeSet::new();
    for (index, raw) in topics_raw.iter().enumerate() {
        let topic = parse_topic(raw, index).map_err(|message| invalid("INVALID_INPUT", message))?;
        if !seen.insert(topic.topic_key.clone()) {
            return Err(invalid(
                "DUPLICATE_TOPIC",
                format!("topicKey {} appears more than once", topic.topic_key),
            ));
        }
        topics.push(topic);
    }
    let total_ratings: usize = topics.iter().map(|topic| topic.ratings.len()).sum();
    if total_ratings > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "ratings exceed maxObservations",
        ));
    }
    let target_index = topics
        .iter()
        .position(|topic| topic.topic_key == target_topic_key)
        .ok_or_else(|| invalid("UNKNOWN_TOPIC", "targetTopicKey must name an input topic"))?;

    let mut filtered = Vec::with_capacity(topics.len());
    let mut diagnostics = Map::new();
    for topic in &topics {
        let (ratings, diag) = filter_ratings(topic, payload.as_of_ms)?;
        let pairs = build_pairs(&ratings);
        diagnostics.insert(topic.topic_key.clone(), diag);
        filtered.push((topic.clone(), ratings, pairs));
    }
    let (target_topic, target_ratings, target_pairs) = &filtered[target_index];
    let target_dates: BTreeSet<String> = target_ratings
        .iter()
        .map(|rating| date_key(&rating.evidence))
        .collect();
    let transition_counts = json!({
        "reinforcement": count_events(target_pairs, Transition::Reinforcement),
        "decline": count_events(target_pairs, Transition::Decline),
        "recovery": count_events(target_pairs, Transition::Recovery)
    });
    let target_summary = json!({
        "observations": target_ratings.len(),
        "evidenceDays": target_dates.len(),
        "transitionPairs": target_pairs.len(),
        "transitions": transition_counts,
        "cutoffMs": payload.as_of_ms,
        "scaleVersion": target_topic.scale_version,
        "calibrationVersion": target_topic.calibration_version
    });

    if target_ratings.len() < min_observations || target_dates.len() < min_dates {
        let output = json!({
            "participantKey": participant_key,
            "targetTopicKey": target_topic_key,
            "dimension": target_topic.dimension,
            "status": "INSUFFICIENT",
            "reason": "INSUFFICIENT_TARGET_EVIDENCE",
            "minimumObservations": min_observations,
            "minimumDistinctDates": min_dates,
            "target": target_summary,
            "locked": Value::Null,
            "configHash": Value::Null,
            "modelVersion": MODEL_VERSION,
            "limitations": [
                "single-person select requires at least the pre-registered evidence floor",
                "no parameters are filled from defaults when the floor is not met"
            ]
        });
        return Ok(Outcome::new(
            Status::Insufficient,
            output,
            json!({"observations": target_ratings.len()}),
            Value::Object(diagnostics),
        )
        .with_reasons(vec!["INSUFFICIENT_TARGET_EVIDENCE".to_string()]));
    }

    // Leave-one-topic-out empirical Bayes: only other compatible topics with the
    // same construct and measurement version contribute to the user layer.
    let mut estimates: Vec<(String, TopicEstimate)> = Vec::new();
    let mut transfer_topics = Vec::new();
    for (topic, _, pairs) in &filtered {
        if topic.topic_key == target_topic_key {
            continue;
        }
        if !topic.compatible
            || topic.dimension != target_topic.dimension
            || topic.construct_key != target_topic.construct_key
            || topic.measurement_version != target_topic.measurement_version
            || !topic.parameters.matches(&target_topic.parameters)
        {
            continue;
        }
        transfer_topics.push(topic.topic_key.clone());
        for key in RATE_KEYS {
            if let Some(estimate) = estimate_transfer_topic(
                topic,
                pairs,
                key,
                payload.as_of_ms,
                (config.mu_global, config.tau_group),
            )? {
                estimates.push((key.to_string(), estimate));
            }
        }
    }

    let mut user_priors = Vec::with_capacity(3);
    for key in RATE_KEYS {
        user_priors.push(user_prior(
            &target_topic_key,
            &estimates,
            &config,
            group_enabled,
            user_enabled,
            key,
        ));
    }

    let mut fits = Vec::with_capacity(3);
    for (index, key) in RATE_KEYS.iter().enumerate() {
        fits.push(fit_rate(
            target_pairs,
            key,
            &target_topic.parameters,
            user_priors[index].mean,
            user_priors[index].sd.max(config.tau_min),
        ));
    }
    let fits_array: [RateFit; 3] = [fits[0].clone(), fits[1].clone(), fits[2].clone()];
    let priors_array: [UserPrior; 3] = [
        user_priors[0].clone(),
        user_priors[1].clone(),
        user_priors[2].clone(),
    ];
    let iterations = payload.budget.max_iterations.max(200);
    let holdout = evaluate_holdout(
        target_topic,
        target_pairs,
        &fits_array,
        &priors_array,
        iterations,
        payload.seed,
    )?;
    let rates_source = if holdout.improves_baseline {
        "transfer"
    } else {
        "incumbent_fallback"
    };

    let mut rates_output = Map::new();
    let mut locked_rates = Map::new();
    for (index, key) in RATE_KEYS.iter().enumerate() {
        let fit = &fits[index];
        let locked_rate = if rates_source == "transfer" {
            fit.map_rate.unwrap_or(target_topic.incumbent[index])
        } else {
            target_topic.incumbent[index]
        };
        locked_rates.insert(key.to_string(), json!(locked_rate));
        rates_output.insert(
            key.to_string(),
            json!({
                "status": fit.status,
                "events": fit.events,
                "distinctDates": fit.distinct_dates,
                "identifiable": fit.status == "OK",
                "fixedReason": fit.fixed_reason,
                "mapZ": fit.map_z.map(finite_or_null),
                "mapRate": fit.map_rate.map(finite_or_null),
                "lockedRate": finite_or_null(locked_rate),
                "laplaceSdZ": fit.posterior_sd.map(finite_or_null),
                "interval95Rate": fit.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
                "hessian": fit.hessian.map(finite_or_null),
                "priorMeanZ": finite_or_null(user_priors[index].mean),
                "priorSdZ": finite_or_null(user_priors[index].sd),
                "sensitivity": fit.sensitivity.iter().map(|variant| json!({
                    "priorSd": finite_or_null(variant.prior_sd),
                    "mapZ": variant.map_z.map(finite_or_null),
                    "mapRate": variant.map_rate.map(finite_or_null),
                    "interval95Rate": variant.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)]))
                })).collect::<Vec<_>>()
            }),
        );
    }

    let user_output: Vec<Value> = RATE_KEYS
        .iter()
        .zip(user_priors.iter())
        .map(|(key, prior)| {
            json!({
                "rateKey": key,
                "enabled": user_enabled,
                "source": prior.source,
                "meanZ": finite_or_null(prior.mean),
                "sdZ": finite_or_null(prior.sd),
                "topics": prior.topics,
                "betweenVariance": prior.between_variance.map(finite_or_null),
                "weightedMeanZ": prior.weighted_mean.map(finite_or_null)
            })
        })
        .collect();

    let prior_predictive: Vec<Value> = RATE_KEYS
        .iter()
        .enumerate()
        .map(|(index, key)| {
            let rate = rate_from_z(user_priors[index].mean);
            let distribution: Vec<f64> = (0..5)
                .map(|level| {
                    ordinal_probability(
                        level,
                        transition_mean(
                            2,
                            transition_for(key).unwrap_or(Transition::None),
                            rate,
                            &target_topic.parameters,
                        ),
                        &target_topic.parameters,
                    )
                })
                .collect();
            json!({
                "rateKey": key,
                "anchorLevel": 2,
                "priorMeanRate": finite_or_null(rate),
                "nextLevelDistribution": distribution
            })
        })
        .collect();

    let any_identifiable = fits.iter().any(|fit| fit.status == "OK");
    let locked_core = json!({
        "model": "habit-hier-map-v1",
        "dimension": target_topic.dimension,
        "hMin": target_topic.parameters.h_min,
        "hMax": target_topic.parameters.h_max,
        "q": target_topic.parameters.q,
        "discrimination": target_topic.parameters.discrimination,
        "thresholds": target_topic.parameters.thresholds,
        "calibrated": target_topic.parameters.calibrated,
        "rates": locked_rates,
        "incumbentRates": {
            "alpha": target_topic.incumbent[0],
            "beta": target_topic.incumbent[1],
            "rho": target_topic.incumbent[2]
        },
        "priorMeanZ": {
            "alpha": user_priors[0].mean,
            "beta": user_priors[1].mean,
            "rho": user_priors[2].mean
        },
        "priorSdZ": {
            "alpha": user_priors[0].sd,
            "beta": user_priors[1].sd,
            "rho": user_priors[2].sd
        },
        "mapZ": {
            "alpha": fits[0].map_z,
            "beta": fits[1].map_z,
            "rho": fits[2].map_z
        },
        "laplaceSdZ": {
            "alpha": fits[0].posterior_sd,
            "beta": fits[1].posterior_sd,
            "rho": fits[2].posterior_sd
        },
        "ratesSource": rates_source,
        "scaleVersion": target_topic.scale_version,
        "calibrationVersion": target_topic.calibration_version,
        "trainingCutoffMs": payload.as_of_ms
    });
    let config_hash = canonical_hash(&locked_core);
    let mut locked = locked_core;
    locked["configHash"] = json!(config_hash);
    locked["configHashAlgorithm"] = json!("sha256");

    let output = json!({
        "participantKey": participant_key,
        "targetTopicKey": target_topic_key,
        "dimension": target_topic.dimension,
        "status": if any_identifiable { "OK" } else { "INSUFFICIENT" },
        "reason": if any_identifiable {
            "hierarchical_rates_fitted"
        } else {
            "NO_IDENTIFIABLE_RATE"
        },
        "target": target_summary,
        "rates": rates_output,
        "userPrior": user_output,
        "groupPrior": {
            "enabled": group_enabled,
            "source": "configured_weak_prior",
            "meanZ": finite_or_null(config.mu_global),
            "sdZ": finite_or_null(config.tau_group)
        },
        "transferTopics": transfer_topics,
        "transferEvaluation": {
            "holdoutPairs": holdout.pairs,
            "trainPairs": holdout.train_pairs,
            "candidateLoss": holdout.candidate_loss.map(finite_or_null),
            "baselineLoss": holdout.baseline_loss.map(finite_or_null),
            "improvement": holdout.improvement.map(finite_or_null),
            "improvementInterval95": holdout.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
            "improvesBaseline": holdout.improves_baseline,
            "ratesSource": rates_source
        },
        "priorPredictive": prior_predictive,
        "locked": locked,
        "configHash": config_hash,
        "modelVersion": MODEL_VERSION,
        "limitations": [
            "MAP plus a local Laplace approximation is not a full MCMC or SBC certification",
            "rates are fitted on transition-labeled self-reports; an unlabeled day is not a transition",
            "a missing or unsupported rate stays at the incumbent value and is never imputed",
            "transfer is used only when the held-out pair loss improves with a bootstrap interval above zero"
        ]
    });
    let status = if any_identifiable {
        Status::Ok
    } else {
        Status::Insufficient
    };
    Ok(Outcome::new(
        status,
        output,
        json!({
            "observations": target_ratings.len(),
            "evidenceDays": target_dates.len(),
            "identifiableRates": fits.iter().filter(|fit| fit.status == "OK").count(),
            "holdoutPairs": holdout.pairs
        }),
        Value::Object(diagnostics),
    )
    .with_reasons(if any_identifiable {
        vec!["HIERARCHICAL_RATES_FITTED".to_string()]
    } else {
        vec!["NO_IDENTIFIABLE_RATE".to_string()]
    }))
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
            "dimension",
            "hMin",
            "hMax",
            "q",
            "discrimination",
            "thresholds",
            "calibrated",
            "rates",
            "incumbentRates",
            "priorMeanZ",
            "priorSdZ",
            "mapZ",
            "laplaceSdZ",
            "ratesSource",
            "scaleVersion",
            "calibrationVersion",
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

fn predict(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "participantKey",
            "seriesKey",
            "topicKey",
            "dimension",
            "ratings",
            "target",
            "locked",
            "plannedTransition",
        ],
    )?;
    let participant_key = require_string(map, "participantKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let series_key = require_string(map, "seriesKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let topic_key = require_string(map, "topicKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let dimension = require_string(map, "dimension", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let target = parse_target(
        map.get("target")
            .ok_or_else(|| invalid("INVALID_INPUT", "target is required"))?,
        "target",
    )
    .map_err(|message| invalid("INVALID_TARGET", message))?;
    validate_target_scale(&target)?;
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
    let (locked, config_hash) = parse_locked(map)?;
    let locked_dimension = require_string(&locked, "dimension", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    if locked_dimension != dimension {
        return Err(invalid(
            "DIMENSION_MISMATCH",
            "locked config was fitted for a different habit dimension",
        ));
    }
    let parameters = HabitParameters {
        h_min: require_f64(&locked, "hMin", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        h_max: require_f64(&locked, "hMax", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        q: require_f64(&locked, "q", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        discrimination: require_f64(&locked, "discrimination", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        thresholds: {
            let array = require_array(
                locked
                    .get("thresholds")
                    .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.thresholds is required"))?,
                "locked.thresholds",
            )
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
            if array.len() != 4 {
                return Err(invalid(
                    "INVALID_LOCKED_CONFIG",
                    "locked.thresholds must have 4 entries",
                ));
            }
            let mut thresholds = [0.0_f64; 4];
            for (index, item) in array.iter().enumerate() {
                thresholds[index] = item
                    .as_f64()
                    .filter(|value| value.is_finite())
                    .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "thresholds must be finite"))?;
            }
            thresholds
        },
        calibrated: require_bool(&locked, "calibrated", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
    };
    parameters
        .validate("locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    if !parameters.calibrated {
        return Err(insufficient(
            "CALIBRATION_INACTIVE",
            "locked habit parameters are not calibrated",
        ));
    }
    let rates = require_object(
        locked
            .get("rates")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.rates is required"))?,
        "locked.rates",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let incumbent = require_object(
        locked
            .get("incumbentRates")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.incumbentRates is required"))?,
        "locked.incumbentRates",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let mut locked_rates = [0.0_f64; 3];
    let mut incumbent_rates = [0.0_f64; 3];
    for (index, key) in RATE_KEYS.iter().enumerate() {
        locked_rates[index] = require_f64(rates, key, "locked.rates")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
        incumbent_rates[index] = require_f64(incumbent, key, "locked.incumbentRates")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    }
    let planned = match map.get("plannedTransition") {
        None | Some(Value::Null) => Transition::None,
        Some(value) => parse_transition(value, "plannedTransition")
            .map_err(|message| invalid("INVALID_INPUT", message))?,
    };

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
    let mut parsed = Vec::with_capacity(ratings_raw.len());
    for (index, raw) in ratings_raw.iter().enumerate() {
        parsed.push(
            parse_habit_rating(raw, &format!("ratings[{index}]"))
                .map_err(|message| invalid("INVALID_INPUT", message))?,
        );
    }
    let topic = Topic {
        topic_key: topic_key.clone(),
        series_key,
        dimension: dimension.clone(),
        construct_key: String::new(),
        measurement_version: String::new(),
        compatible: false,
        parameters,
        scale_version: String::new(),
        calibration_version: String::new(),
        ratings: parsed,
        incumbent: incumbent_rates,
        prior: None,
    };
    let (ratings, filter_diagnostics) = filter_ratings(&topic, target.predict_at_ms)?;
    let Some(latest) = ratings.last() else {
        return Ok(Outcome::new(
            Status::Insufficient,
            json!({
                "status": "INSUFFICIENT",
                "reason": "NO_AVAILABLE_HISTORY",
                "prediction": Value::Null,
                "configHash": config_hash,
                "diagnostics": filter_diagnostics
            }),
            json!({}),
            json!({"reason": "NO_AVAILABLE_HISTORY"}),
        )
        .with_reasons(vec!["NO_AVAILABLE_HISTORY".to_string()]));
    };
    let latest_level = latest.evidence.value.unwrap_or(0.0) as usize;
    let latest_at_ms = latest.evidence.occurred_at_ms;
    if latest_at_ms > target.predict_at_ms {
        return Err(invalid(
            "FUTURE_HISTORY",
            "latest rating is after predictAtMs",
        ));
    }
    let rate_index = match planned {
        Transition::Reinforcement => 0,
        Transition::Decline => 1,
        Transition::Recovery => 2,
        Transition::None => 0,
    };
    let candidate_rate = locked_rates[rate_index];
    let candidate_mean = transition_mean(latest_level, planned, candidate_rate, &topic.parameters);
    let baseline_mean = transition_mean(
        latest_level,
        planned,
        incumbent_rates[rate_index],
        &topic.parameters,
    );
    let probabilities: Vec<f64> = (0..5)
        .map(|level| ordinal_probability(level, candidate_mean, &topic.parameters))
        .collect();
    let baseline_probabilities: Vec<f64> = (0..5)
        .map(|level| ordinal_probability(level, baseline_mean, &topic.parameters))
        .collect();
    let elapsed_days = ((target.predict_at_ms - latest_at_ms) as f64 / DAY_MS as f64).max(0.0);
    let prediction = json!({
        "targetKey": target.target_key,
        "predictAtMs": target.predict_at_ms,
        "targetFromMs": target.target_from_ms,
        "targetThroughMs": target.target_through_ms,
        "scale": target.scale,
        "dimension": dimension,
        "probabilities": probabilities,
        "baselineProbabilities": baseline_probabilities
    });
    let output = json!({
        "status": "OK",
        "prediction": prediction,
        "details": {
            "topicKey": topic_key,
            "latestLevel": latest_level,
            "latestAtMs": latest_at_ms,
            "elapsedDays": finite_or_null(elapsed_days),
            "plannedTransition": match planned {
                Transition::None => "none",
                Transition::Reinforcement => "reinforcement",
                Transition::Decline => "decline",
                Transition::Recovery => "recovery"
            },
            "candidateMeanLevel": finite_or_null(candidate_mean),
            "baselineMeanLevel": finite_or_null(baseline_mean),
            "lockedRate": finite_or_null(candidate_rate),
            "incumbentRate": finite_or_null(incumbent_rates[rate_index]),
            "ratesSource": locked.get("ratesSource").cloned().unwrap_or(Value::Null),
            "processVarianceAfterGap": finite_or_null(topic.parameters.q * elapsed_days)
        },
        "configHash": config_hash,
        "diagnostics": filter_diagnostics
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({"latestLevel": latest_level}),
        json!({"historyRows": ratings.len()}),
    ))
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
        "improvementDefinition": "baseline loss minus candidate loss; positive favours transfer"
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
    use serde_json::json;

    const DAY: i64 = 86_400_000;

    fn payload(stage: &str, as_of: i64, input: Value) -> CommonPayload {
        CommonPayload::parse(&json!({
            "schemaVersion": 2,
            "jobKey": "hier-test",
            "modelCode": "habit-hier-map-v1",
            "mode": "hierarchical",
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

    fn rating(id: &str, day: i64, level: u8, transition: &str) -> Value {
        json!({
            "participantKey": "p1",
            "seriesKey": "habit.reading",
            "evidenceId": id,
            "revision": 1,
            "occurredAtMs": day * DAY,
            "availableAtMs": day * DAY,
            "source": "self_report",
            "target": "initiation",
            "scale": "ordinal_0_4",
            "value": level,
            "confidence": 1.0,
            "transition": transition
        })
    }

    fn parameters() -> Value {
        json!({
            "hMin": 0.0,
            "hMax": 4.0,
            "q": 0.02,
            "discrimination": 1.2,
            "thresholds": [-1.5, -0.5, 0.5, 1.5],
            "calibrated": true
        })
    }

    fn topic(topic_key: &str, compatible: bool, ratings: Vec<Value>, incumbent: [f64; 3]) -> Value {
        json!({
            "topicKey": topic_key,
            "seriesKey": if topic_key == "reading" { "habit.reading" } else { "habit.exercise" },
            "dimension": "initiation",
            "constructKey": "habit-automaticity",
            "measurementVersion": "habit-0-4",
            "compatible": compatible,
            "parameters": parameters(),
            "calibration": {
                "scaleVersion": "habit-0-4",
                "calibrationVersion": "cal-2026-12",
                "effectiveFromMs": 0,
                "status": "active"
            },
            "ratings": ratings,
            "incumbent": {"alpha": incumbent[0], "beta": incumbent[1], "rho": incumbent[2]}
        })
    }

    fn synthetic_ratings(alpha: f64, beta: f64, rho: f64, days: i64) -> Vec<Value> {
        let mut ratings = Vec::new();
        let mut level = 2.0_f64;
        let transitions = ["reinforcement", "decline", "recovery", "reinforcement", "reinforcement"];
        for day in 0..days {
            let transition = transitions[(day as usize) % transitions.len()];
            let rate = match transition {
                "reinforcement" => alpha,
                "decline" => beta,
                _ => rho,
            };
            let next = match transition {
                "reinforcement" => level + rate * (4.0 - level),
                "decline" => level - rate * level,
                _ => level + rate * (4.0 - level),
            };
            ratings.push(rating(
                &format!("r{day:02}"),
                day + 1,
                level.round().clamp(0.0, 4.0) as u8,
                transition,
            ));
            level = next.clamp(0.0, 4.0);
        }
        ratings
    }

    fn base_input(topics: Vec<Value>) -> Value {
        json!({
            "participantKey": "p1",
            "targetTopicKey": "reading",
            "topics": topics,
            "priorConfig": {
                "muGlobalMean": 0.0,
                "tauGroupSd": 1.0,
                "tauUserDefaultSd": 1.0,
                "tauTopicSd": 0.5,
                "tauMinSd": 0.05
            }
        })
    }

    #[test]
    fn recovers_known_rates_without_transfer_topics() {
        let input = base_input(vec![topic(
            "reading",
            true,
            synthetic_ratings(0.25, 0.15, 0.2, 40),
            [0.05, 0.05, 0.05],
        )]);
        let outcome = select(&payload("select", 60 * DAY, input)).unwrap();
        assert_eq!(outcome.status, Status::Ok);
        let alpha = outcome.output["rates"]["alpha"]["mapRate"].as_f64().unwrap();
        let beta = outcome.output["rates"]["beta"]["mapRate"].as_f64().unwrap();
        let rho = outcome.output["rates"]["rho"]["mapRate"].as_f64().unwrap();
        assert!((alpha - 0.25).abs() < 0.08, "alpha={alpha}");
        assert!((beta - 0.15).abs() < 0.08, "beta={beta}");
        assert!((rho - 0.2).abs() < 0.08, "rho={rho}");
        assert!(outcome.output["locked"]["configHash"].is_string());
    }

    #[test]
    fn negative_transfer_falls_back_to_incumbent_rates() {
        let mut transfer = synthetic_ratings(0.34, 0.02, 0.02, 40);
        for row in &mut transfer {
            row["seriesKey"] = json!("habit.exercise");
            row["evidenceId"] = json!(format!("x-{}", row["evidenceId"].as_str().unwrap()));
        }
        let input = base_input(vec![
            topic("reading", true, synthetic_ratings(0.1, 0.3, 0.3, 40), [0.05, 0.05, 0.05]),
            topic("exercise", true, transfer, [0.35, 0.02, 0.02]),
        ]);
        let outcome = select(&payload("select", 60 * DAY, input)).unwrap();
        assert_eq!(
            outcome.output["transferEvaluation"]["ratesSource"],
            "incumbent_fallback"
        );
        assert_eq!(outcome.output["rates"]["alpha"]["lockedRate"], 0.05);
    }

    #[test]
    fn missing_transition_never_consumes_the_rate() {
        let mut ratings = synthetic_ratings(0.25, 0.15, 0.2, 40);
        for row in &mut ratings {
            if row["transition"] == "recovery" {
                row["transition"] = json!("none");
            }
        }
        let input = base_input(vec![topic("reading", true, ratings, [0.05, 0.05, 0.05])]);
        let outcome = select(&payload("select", 60 * DAY, input)).unwrap();
        assert_eq!(outcome.output["rates"]["rho"]["status"], "FIXED");
        assert_eq!(
            outcome.output["rates"]["rho"]["fixedReason"],
            "INSUFFICIENT_TRANSITION_EVIDENCE"
        );
        assert_eq!(outcome.output["rates"]["rho"]["lockedRate"], 0.05);
    }

    #[test]
    fn future_rating_is_excluded_from_the_locked_config() {
        let mut ratings = synthetic_ratings(0.25, 0.15, 0.2, 40);
        ratings.push(rating("future", 80, 4, "reinforcement"));
        let input = base_input(vec![topic("reading", true, ratings.clone(), [0.05, 0.05, 0.05])]);
        let outcome = select(&payload("select", 60 * DAY, input)).unwrap();
        assert_eq!(outcome.output["target"]["observations"], 40);
        assert_eq!(outcome.diagnostics["reading"]["rowsFutureExcluded"], 1);

        let input_all = base_input(vec![topic("reading", true, ratings, [0.05, 0.05, 0.05])]);
        let outcome_all = select(&payload("select", 90 * DAY, input_all)).unwrap();
        assert_eq!(outcome_all.output["target"]["observations"], 41);
        assert_ne!(
            outcome.output["locked"]["configHash"],
            outcome_all.output["locked"]["configHash"]
        );
    }

    #[test]
    fn predict_and_score_consume_only_frozen_predictions() {
        let input = base_input(vec![topic(
            "reading",
            true,
            synthetic_ratings(0.25, 0.15, 0.2, 40),
            [0.05, 0.05, 0.05],
        )]);
        let selected = select(&payload("select", 60 * DAY, input.clone())).unwrap();
        let locked = selected.output["locked"].clone();
        let ratings = synthetic_ratings(0.25, 0.15, 0.2, 40);
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "habit.reading",
            "topicKey": "reading",
            "dimension": "initiation",
            "ratings": ratings,
            "target": {
                "targetKey": "next",
                "participantKey": "p1",
                "seriesKey": "habit.reading",
                "predictAtMs": 41 * DAY - 1,
                "targetFromMs": 41 * DAY,
                "targetThroughMs": 41 * DAY,
                "scale": "ordinal_0_4"
            },
            "plannedTransition": "reinforcement",
            "locked": locked
        });
        let predicted = predict(&payload("predict", 60 * DAY, predict_input)).unwrap();
        assert_eq!(predicted.status, Status::Ok);
        let prediction = predicted.output["prediction"].clone();
        assert_eq!(prediction["probabilities"].as_array().unwrap().len(), 5);
        let score_input = json!({
            "predictions": [prediction],
            "labels": [{
                "targetKey": "next",
                "actual": 3,
                "labelAvailableAtMs": 41 * DAY + 1
            }]
        });
        let scored = score(&payload("score", 60 * DAY, score_input)).unwrap();
        assert_eq!(scored.status, Status::Ok);
        assert_eq!(scored.output["metrics"]["targetsScored"], 1);
    }

    #[test]
    fn tampered_config_hash_and_stale_dimension_fail_closed() {
        let input = base_input(vec![topic(
            "reading",
            true,
            synthetic_ratings(0.25, 0.15, 0.2, 40),
            [0.05, 0.05, 0.05],
        )]);
        let selected = select(&payload("select", 60 * DAY, input)).unwrap();
        let mut locked = selected.output["locked"].clone();
        locked["rates"]["alpha"] = json!(0.3);
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "habit.reading",
            "topicKey": "reading",
            "dimension": "initiation",
            "ratings": synthetic_ratings(0.25, 0.15, 0.2, 40),
            "target": {
                "targetKey": "next",
                "predictAtMs": 41 * DAY - 1,
                "targetFromMs": 41 * DAY,
                "targetThroughMs": 41 * DAY,
                "scale": "ordinal_0_4"
            },
            "locked": locked
        });
        let error = predict(&payload("predict", 60 * DAY, predict_input)).unwrap_err();
        assert_eq!(error.reason_codes[0], "CONFIG_HASH_MISMATCH");
    }

    #[test]
    fn insufficient_target_evidence_returns_no_lock() {
        let input = base_input(vec![topic(
            "reading",
            true,
            synthetic_ratings(0.25, 0.15, 0.2, 6),
            [0.05, 0.05, 0.05],
        )]);
        let outcome = select(&payload("select", 60 * DAY, input)).unwrap();
        assert_eq!(outcome.status, Status::Insufficient);
        assert_eq!(outcome.output["reason"], "INSUFFICIENT_TARGET_EVIDENCE");
        assert!(outcome.output["locked"].is_null());
    }
}