use std::collections::BTreeSet;

use serde_json::{json, Map, Value};

use crate::models::common::{
    finite_or_null, invalid, parse_label, parse_prediction, parse_target,
    score_predictions, score_report_json, DAY_MS,
};
use crate::protocol::{
    canonical_hash, locked_config_core, optional_bool, optional_f64, reject_unknown_fields,
    require_array, require_f64, require_i64, require_object, require_string,
    verify_config_hash, CommonPayload, ModelError, Status,
};
use crate::result::Outcome;
use crate::rng::XorShift32;
use crate::stats::{block_bootstrap, ordered_log_loss, sigmoid};

const MODEL_VERSION: &str = "learning-dual-0.1.0";
const LAMBDA_MIN: f64 = 1e-4;
const LAMBDA_MAX: f64 = 2.0;
const MIN_TESTS: usize = 8;
const MIN_TEST_DATES: usize = 4;
const MIN_PRACTICES: usize = 3;
const MC_DRAWS: usize = 200;

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "select" => select(payload),
        "predict" => predict(payload),
        "score" => score(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "learning dual supports select, predict and score",
        )),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Practice,
    Test,
}

#[derive(Debug, Clone)]
struct LearningEvent {
    id: String,
    revision: i64,
    kind: Kind,
    at_ms: i64,
    available_at_ms: i64,
    dose: Option<f64>,
    result: Option<u8>,
    transfer: bool,
    task_id: Option<String>,
    task_version: Option<String>,
    consent: bool,
    source: String,
}

#[derive(Debug, Clone, Copy)]
struct Params {
    lambda_fast: f64,
    lambda_slow: f64,
    k_fast: f64,
    k_slow: f64,
    w: f64,
    guess: f64,
    lapse: f64,
}

#[derive(Debug, Clone, Copy)]
struct SingleParams {
    lambda: f64,
    k: f64,
    guess: f64,
    lapse: f64,
}

#[derive(Debug, Clone)]
struct FitOutcome {
    params: Vec<f64>,
    objective: f64,
    iterations: usize,
    converged: bool,
}

#[derive(Debug, Clone)]
struct HessianReport {
    condition: f64,
    covariance: Option<Vec<Vec<f64>>>,
}

fn parse_kind(value: &Value, context: &str) -> Result<Kind, String> {
    match value.as_str() {
        Some("practice") => Ok(Kind::Practice),
        Some("test") => Ok(Kind::Test),
        _ => Err(format!("{context}.kind must be practice or test")),
    }
}

fn parse_event(value: &Value, context: &str) -> Result<LearningEvent, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &[
            "eventId",
            "revision",
            "kind",
            "atMs",
            "availableAtMs",
            "dose",
            "result",
            "transfer",
            "taskId",
            "taskVersion",
            "consent",
            "source",
        ],
        context,
    )?;
    let id = require_string(map, "eventId", context)?;
    let revision = require_i64(map, "revision", context)?;
    if revision < 1 {
        return Err(format!("{context}.revision must be at least 1"));
    }
    let kind = parse_kind(
        map.get("kind")
            .ok_or_else(|| format!("{context}.kind is required"))?,
        context,
    )?;
    let at_ms = require_i64(map, "atMs", context)?;
    let available_at_ms = require_i64(map, "availableAtMs", context)?;
    if at_ms < 0 || available_at_ms < at_ms {
        return Err(format!(
            "{context} must satisfy 0 <= atMs <= availableAtMs"
        ));
    }
    let source = require_string(map, "source", context)?;
    if !matches!(
        source.as_str(),
        "self_report" | "task_verified" | "task_user_confirmed" | "observer_rating" | "system"
    ) {
        return Err(format!("{context}.source is not supported"));
    }
    let dose = optional_f64(map, "dose", context)?;
    let result = crate::protocol::optional_i64(map, "result", context)?;
    let transfer = optional_bool(map, "transfer", context)?.unwrap_or(false);
    let task_id = crate::protocol::optional_string(map, "taskId", context)?;
    let task_version = crate::protocol::optional_string(map, "taskVersion", context)?;
    let consent = optional_bool(map, "consent", context)?.unwrap_or(true);
    match kind {
        Kind::Practice => {
            let Some(dose) = dose else {
                return Err(format!("{context}.dose is required for a practice event"));
            };
            if !(0.0..=1.0).contains(&dose) {
                return Err(format!("{context}.dose must be within 0-1"));
            }
            if result.is_some() {
                return Err(format!(
                    "{context}.result is not allowed on a practice event"
                ));
            }
        }
        Kind::Test => {
            let Some(result) = result else {
                return Err(format!("{context}.result is required for a test event"));
            };
            if !matches!(result, 0 | 1) {
                return Err(format!("{context}.result must be 0 or 1"));
            }
            if dose.is_some() {
                return Err(format!("{context}.dose is not allowed on a test event"));
            }
            if transfer && task_id.is_none() {
                return Err(format!(
                    "{context}.taskId is required for a transfer test event"
                ));
            }
        }
    }
    Ok(LearningEvent {
        id,
        revision,
        kind,
        at_ms,
        available_at_ms,
        dose,
        result: result.map(|value| value as u8),
        transfer,
        task_id,
        task_version,
        consent,
        source,
    })
}

fn filter_events(
    events: &[LearningEvent],
    task_id: &str,
    task_version: &str,
    as_of_ms: i64,
) -> Result<(Vec<LearningEvent>, Vec<LearningEvent>, Value), ModelError> {
    let mut latest: std::collections::HashMap<String, LearningEvent> = std::collections::HashMap::new();
    for event in events {
        match latest.get(&event.id) {
            None => {
                latest.insert(event.id.clone(), event.clone());
            }
            Some(existing) => {
                if event.revision > existing.revision {
                    latest.insert(event.id.clone(), event.clone());
                } else if event.revision == existing.revision {
                    return Err(invalid(
                        "DUPLICATE_EVENT_REVISION",
                        format!(
                            "event {} has more than one record at revision {}",
                            event.id, event.revision
                        ),
                    ));
                }
            }
        }
    }
    let mut usable = Vec::new();
    let mut counters = [0_usize; 5];
    for event in latest.into_values() {
        if event.available_at_ms > as_of_ms {
            counters[0] += 1;
            continue;
        }
        if !event.consent {
            counters[1] += 1;
            continue;
        }
        if let Some(event_task) = &event.task_id {
            if event_task != task_id && !event.transfer {
                counters[2] += 1;
                continue;
            }
        }
        if let Some(version) = &event.task_version {
            if version != task_version && !event.transfer {
                counters[3] += 1;
                continue;
            }
        }
        if event.kind == Kind::Test && event.source == "system" {
            counters[4] += 1;
            continue;
        }
        usable.push(event);
    }
    usable.sort_by(|a, b| {
        a.at_ms
            .cmp(&b.at_ms)
            .then_with(|| {
                let a_rank = if a.kind == Kind::Practice { 0 } else { 1 };
                let b_rank = if b.kind == Kind::Practice { 0 } else { 1 };
                a_rank.cmp(&b_rank)
            })
            .then_with(|| a.id.cmp(&b.id))
    });
    let trained: Vec<LearningEvent> = usable
        .iter()
        .filter(|event| !event.transfer)
        .cloned()
        .collect();
    let transfer: Vec<LearningEvent> = usable
        .iter()
        .filter(|event| event.transfer)
        .cloned()
        .collect();
    let diagnostics = json!({
        "rowsFutureExcluded": counters[0],
        "rowsNoConsent": counters[1],
        "rowsTaskMismatch": counters[2],
        "rowsVersionMismatch": counters[3],
        "rowsSystemTestExcluded": counters[4]
    });
    Ok((trained, transfer, diagnostics))
}

fn lambda_fast(a: f64) -> f64 {
    LAMBDA_MIN + (LAMBDA_MAX - LAMBDA_MIN) * sigmoid(a)
}

fn lambda_slow(b: f64, fast: f64) -> f64 {
    LAMBDA_MIN + (fast - LAMBDA_MIN) * sigmoid(b)
}

fn params_from_transformed(values: &[f64], guess: f64, lapse: f64) -> Params {
    let fast = lambda_fast(values[0]);
    let slow = lambda_slow(values[1], fast);
    Params {
        lambda_fast: fast,
        lambda_slow: slow,
        k_fast: sigmoid(values[2]),
        k_slow: sigmoid(values[3]),
        w: sigmoid(values[4]),
        guess,
        lapse,
    }
}

fn single_from_transformed(values: &[f64], guess: f64, lapse: f64) -> SingleParams {
    SingleParams {
        lambda: lambda_fast(values[0]),
        k: sigmoid(values[1]),
        guess,
        lapse,
    }
}

fn recall_probability(f: f64, s: f64, params: &Params) -> f64 {
    let base = params.w * f + (1.0 - params.w) * s;
    (params.guess + (1.0 - params.guess - params.lapse) * base).clamp(1e-12, 1.0 - 1e-12)
}

fn single_probability(f: f64, params: &SingleParams) -> f64 {
    (params.guess + (1.0 - params.guess - params.lapse) * f).clamp(1e-12, 1.0 - 1e-12)
}

fn replay_dual(
    events: &[LearningEvent],
    params: &Params,
    initial: (f64, f64),
    record_from_ms: i64,
    mut record_into: Option<&mut Vec<(i64, f64, u8)>>,
) -> (f64, f64, f64) {
    let mut f = initial.0.clamp(0.0, 1.0);
    let mut s = initial.1.clamp(0.0, 1.0);
    let mut last_at = None;
    let mut nll = 0.0;
    for event in events {
        let dt_days = match last_at {
            None => 0.0,
            Some(previous) => ((event.at_ms - previous) as f64 / DAY_MS as f64).max(0.0),
        };
        f *= (-params.lambda_fast * dt_days).exp();
        s *= (-params.lambda_slow * dt_days).exp();
        match event.kind {
            Kind::Practice => {
                let dose = event.dose.unwrap_or(0.0);
                f += params.k_fast * dose * (1.0 - f);
                s += params.k_slow * dose * (1.0 - s);
                f = f.clamp(0.0, 1.0);
                s = s.clamp(0.0, 1.0);
            }
            Kind::Test => {
                let result = event.result.unwrap_or(0);
                let probability = recall_probability(f, s, params);
                if event.at_ms >= record_from_ms {
                    nll -= if result == 1 {
                        probability.ln()
                    } else {
                        (1.0 - probability).ln()
                    };
                }
                if let Some(records) = record_into.as_deref_mut() {
                    if event.at_ms >= record_from_ms {
                        records.push((event.at_ms, probability, result));
                    }
                }
            }
        }
        last_at = Some(event.at_ms);
    }
    (nll, f, s)
}

fn replay_single(
    events: &[LearningEvent],
    params: &SingleParams,
    initial: f64,
    record_from_ms: i64,
    mut record_into: Option<&mut Vec<(i64, f64, u8)>>,
) -> (f64, f64) {
    let mut f = initial.clamp(0.0, 1.0);
    let mut last_at = None;
    let mut nll = 0.0;
    for event in events {
        let dt_days = match last_at {
            None => 0.0,
            Some(previous) => ((event.at_ms - previous) as f64 / DAY_MS as f64).max(0.0),
        };
        f *= (-params.lambda * dt_days).exp();
        match event.kind {
            Kind::Practice => {
                let dose = event.dose.unwrap_or(0.0);
                f += params.k * dose * (1.0 - f);
                f = f.clamp(0.0, 1.0);
            }
            Kind::Test => {
                let result = event.result.unwrap_or(0);
                let probability = single_probability(f, params);
                if event.at_ms >= record_from_ms {
                    nll -= if result == 1 {
                        probability.ln()
                    } else {
                        (1.0 - probability).ln()
                    };
                }
                if let Some(records) = record_into.as_deref_mut() {
                    if event.at_ms >= record_from_ms {
                        records.push((event.at_ms, probability, result));
                    }
                }
            }
        }
        last_at = Some(event.at_ms);
    }
    (nll, f)
}

fn nelder_mead<F: Fn(&[f64]) -> f64>(
    function: &F,
    start: &[f64],
    max_iterations: usize,
) -> FitOutcome {
    let n = start.len();
    let mut simplex: Vec<(Vec<f64>, f64)> = Vec::with_capacity(n + 1);
    simplex.push((start.to_vec(), function(start)));
    for index in 0..n {
        let mut point = start.to_vec();
        point[index] += 0.75;
        let value = function(&point);
        simplex.push((point, value));
    }
    let mut iterations = 0;
    for iteration in 0..max_iterations {
        iterations = iteration + 1;
        simplex.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
        if !simplex[0].1.is_finite() {
            break;
        }
        let spread = (simplex[n].1 - simplex[0].1).abs();
        let size = simplex
            .iter()
            .map(|(point, _)| {
                point
                    .iter()
                    .zip(simplex[0].0.iter())
                    .map(|(a, b)| (a - b).abs())
                    .fold(0.0_f64, f64::max)
            })
            .fold(0.0_f64, f64::max);
        if spread < 1e-10 && size < 1e-7 {
            break;
        }
        let mut centroid = vec![0.0_f64; n];
        for point in simplex.iter().take(n) {
            for index in 0..n {
                centroid[index] += point.0[index] / n as f64;
            }
        }
        let worst = simplex[n].0.clone();
        let reflected: Vec<f64> = centroid
            .iter()
            .zip(worst.iter())
            .map(|(center, value)| center + (center - value))
            .collect();
        let reflected_value = function(&reflected);
        if reflected_value < simplex[0].1 {
            let expanded: Vec<f64> = centroid
                .iter()
                .zip(reflected.iter())
                .map(|(center, value)| center + 2.0 * (value - center))
                .collect();
            let expanded_value = function(&expanded);
            simplex[n] = if expanded_value < reflected_value {
                (expanded, expanded_value)
            } else {
                (reflected, reflected_value)
            };
            continue;
        }
        if reflected_value < simplex[n - 1].1 {
            simplex[n] = (reflected, reflected_value);
            continue;
        }
        let contracted: Vec<f64> = centroid
            .iter()
            .zip(worst.iter())
            .map(|(center, value)| center + 0.5 * (value - center))
            .collect();
        let contracted_value = function(&contracted);
        if contracted_value < simplex[n].1 {
            simplex[n] = (contracted, contracted_value);
            continue;
        }
        let best = simplex[0].0.clone();
        for point in simplex.iter_mut().skip(1) {
            for index in 0..n {
                point.0[index] = best[index] + 0.5 * (point.0[index] - best[index]);
            }
            point.1 = function(&point.0);
        }
    }
    simplex.sort_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal));
    let (best, value) = simplex[0].clone();
    FitOutcome {
        params: best,
        objective: value,
        iterations,
        converged: value.is_finite(),
    }
}

fn fit_dual(
    events: &[LearningEvent],
    initial: (f64, f64),
    guess: f64,
    lapse: f64,
    max_iterations: usize,
) -> FitOutcome {
    let objective = |values: &[f64]| {
        let params = params_from_transformed(values, guess, lapse);
        let (nll, _, _) = replay_dual(events, &params, initial, 0, None);
        if nll.is_finite() {
            nll
        } else {
            f64::INFINITY
        }
    };
    let starts = [
        vec![0.0, -2.0, -0.5, -2.5, 0.0],
        vec![1.5, -4.0, 0.3, -2.0, 0.5],
        vec![-1.0, -1.0, -1.0, -3.0, -0.5],
        vec![-0.5, -6.0, 0.8, 0.0, 0.8],
        vec![0.0, -4.0, 0.5, -0.5, 1.0],
    ];
    let mut best: Option<FitOutcome> = None;
    for start in starts {
        let outcome = nelder_mead(&objective, &start, max_iterations);
        if best
            .as_ref()
            .map_or(true, |current| outcome.objective < current.objective)
        {
            best = Some(outcome);
        }
    }
    if let Some(current) = best.clone() {
        let refined = nelder_mead(&objective, &current.params, max_iterations);
        if refined.objective < current.objective {
            best = Some(refined);
        }
    }
    best.unwrap_or(FitOutcome {
        params: vec![0.0; 5],
        objective: f64::INFINITY,
        iterations: 0,
        converged: false,
    })
}

fn fit_single(
    events: &[LearningEvent],
    initial: f64,
    guess: f64,
    lapse: f64,
    max_iterations: usize,
) -> FitOutcome {
    let objective = |values: &[f64]| {
        let params = single_from_transformed(values, guess, lapse);
        let (nll, _) = replay_single(events, &params, initial, 0, None);
        if nll.is_finite() {
            nll
        } else {
            f64::INFINITY
        }
    };
    let starts = [vec![0.0, -1.0], vec![1.5, -2.5], vec![-1.0, 0.0]];
    let mut best: Option<FitOutcome> = None;
    for start in starts {
        let outcome = nelder_mead(&objective, &start, max_iterations);
        if best
            .as_ref()
            .map_or(true, |current| outcome.objective < current.objective)
        {
            best = Some(outcome);
        }
    }
    if let Some(current) = best.clone() {
        let refined = nelder_mead(&objective, &current.params, max_iterations);
        if refined.objective < current.objective {
            best = Some(refined);
        }
    }
    best.unwrap_or(FitOutcome {
        params: vec![0.0; 2],
        objective: f64::INFINITY,
        iterations: 0,
        converged: false,
    })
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

fn numerical_hessian<F: Fn(&[f64]) -> f64>(function: &F, point: &[f64]) -> Option<Vec<Vec<f64>>> {
    let n = point.len();
    let mut hessian = vec![vec![0.0_f64; n]; n];
    for i in 0..n {
        for j in i..n {
            let mut plus_plus = point.to_vec();
            let mut plus_minus = point.to_vec();
            let mut minus_plus = point.to_vec();
            let mut minus_minus = point.to_vec();
            let hi = 1e-3 * (1.0 + point[i].abs());
            let hj = 1e-3 * (1.0 + point[j].abs());
            plus_plus[i] += hi;
            plus_plus[j] += hj;
            plus_minus[i] += hi;
            plus_minus[j] -= hj;
            minus_plus[i] -= hi;
            minus_plus[j] += hj;
            minus_minus[i] -= hi;
            minus_minus[j] -= hj;
            let value = (function(&plus_plus) - function(&plus_minus)
                - function(&minus_plus)
                + function(&minus_minus))
                / (4.0 * hi * hj);
            if !value.is_finite() {
                return None;
            }
            hessian[i][j] = value;
            hessian[j][i] = value;
        }
    }
    Some(hessian)
}

fn hessian_report<F: Fn(&[f64]) -> f64>(function: &F, point: &[f64]) -> HessianReport {
    let Some(hessian) = numerical_hessian(function, point) else {
        return HessianReport {
            condition: f64::INFINITY,
            covariance: None,
        };
    };
    let Some((lower, condition)) = cholesky(&hessian) else {
        return HessianReport {
            condition: f64::INFINITY,
            covariance: None,
        };
    };
    if condition > 1e10 {
        return HessianReport {
            condition,
            covariance: None,
        };
    }
    let n = point.len();
    let mut inverse = vec![vec![0.0_f64; n]; n];
    for index in 0..n {
        let mut unit = vec![0.0_f64; n];
        unit[index] = 1.0;
        let column = cholesky_solve(&lower, &unit);
        for row in 0..n {
            inverse[row][index] = column[row];
        }
    }
    HessianReport {
        condition,
        covariance: Some(inverse),
    }
}

fn half_life_probability(
    last_result: Option<u8>,
    dt_days: f64,
    half_life_days: f64,
    guess: f64,
    lapse: f64,
) -> f64 {
    let Some(result) = last_result else {
        return (guess + (1.0 - guess - lapse) * 0.5).clamp(1e-12, 1.0 - 1e-12);
    };
    let retention = 2.0_f64.powf(-dt_days.max(0.0) / half_life_days.max(1e-6));
    let base = if result == 1 { retention } else { 0.0 };
    (guess + (1.0 - guess - lapse) * base).clamp(1e-12, 1.0 - 1e-12)
}

fn half_life_nll(
    events: &[LearningEvent],
    half_life_days: f64,
    guess: f64,
    lapse: f64,
    record_from_ms: i64,
) -> (f64, usize) {
    let mut last_test_at = None;
    let mut last_result = None;
    let mut nll = 0.0;
    let mut count = 0;
    for event in events {
        if event.kind != Kind::Test {
            continue;
        }
        let dt = last_test_at
            .map(|previous: i64| ((event.at_ms - previous) as f64 / DAY_MS as f64).max(0.0))
            .unwrap_or(0.0);
        let probability = half_life_probability(last_result, dt, half_life_days, guess, lapse);
        if event.at_ms >= record_from_ms {
            let result = event.result.unwrap_or(0);
            nll -= if result == 1 {
                probability.ln()
            } else {
                (1.0 - probability).ln()
            };
            count += 1;
        }
        last_test_at = Some(event.at_ms);
        last_result = event.result;
    }
    (nll, count)
}

fn select_best_half_life(
    events: &[LearningEvent],
    guess: f64,
    lapse: f64,
    record_from_ms: i64,
) -> f64 {
    let candidates = [1.0_f64, 2.0, 3.0, 5.0, 7.0, 10.0, 14.0, 21.0, 30.0, 45.0, 60.0, 90.0, 120.0];
    let mut best = 1.0;
    let mut best_nll = f64::INFINITY;
    for candidate in candidates {
        let (nll, _) = half_life_nll(events, candidate, guess, lapse, record_from_ms);
        if nll < best_nll {
            best_nll = nll;
            best = candidate;
        }
    }
    best
}

fn quantile(values: &mut [f64], probability: f64) -> f64 {
    if values.is_empty() {
        return f64::NAN;
    }
    values.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    let position = (values.len() - 1) as f64 * probability;
    let lower = position.floor() as usize;
    let fraction = position - lower as f64;
    values[lower] * (1.0 - fraction)
        + values[(lower + 1).min(values.len() - 1)] * fraction
}

fn normal_pair(rng: &mut XorShift32) -> (f64, f64) {
    let u1 = rng.next_f64().max(1e-12);
    let u2 = rng.next_f64();
    let radius = (-2.0 * u1.ln()).sqrt();
    let angle = 2.0 * std::f64::consts::PI * u2;
    (radius * angle.cos(), radius * angle.sin())
}

fn parse_fixed(map: &Map<String, Value>) -> Result<(f64, f64), String> {
    let Some(raw) = map.get("fixed") else {
        return Ok((0.1, 0.1));
    };
    if raw.is_null() {
        return Ok((0.1, 0.1));
    }
    let fixed = require_object(raw, "fixed")?;
    reject_unknown_fields(fixed, &["guess", "lapse"], "fixed")?;
    let guess = optional_f64(fixed, "guess", "fixed")?.unwrap_or(0.1);
    let lapse = optional_f64(fixed, "lapse", "fixed")?.unwrap_or(0.1);
    if !(0.0..=0.5).contains(&guess) || !(0.0..=0.5).contains(&lapse) {
        return Err("fixed.guess/lapse must be within 0-0.5".to_string());
    }
    if guess + lapse > 0.95 {
        return Err("fixed.guess + fixed.lapse must not exceed 0.95".to_string());
    }
    Ok((guess, lapse))
}

fn parse_initial(map: &Map<String, Value>) -> Result<(f64, f64), String> {
    let Some(raw) = map.get("initial") else {
        return Ok((0.0, 0.0));
    };
    if raw.is_null() {
        return Ok((0.0, 0.0));
    }
    let initial = require_object(raw, "initial")?;
    reject_unknown_fields(initial, &["f", "s"], "initial")?;
    let f = optional_f64(initial, "f", "initial")?.unwrap_or(0.0);
    let s = optional_f64(initial, "s", "initial")?.unwrap_or(0.0);
    if !(0.0..=1.0).contains(&f) || !(0.0..=1.0).contains(&s) {
        return Err("initial.f/s must be within 0-1".to_string());
    }
    Ok((f, s))
}

fn test_dates(events: &[LearningEvent]) -> usize {
    events
        .iter()
        .filter(|event| event.kind == Kind::Test && !event.transfer)
        .map(|event| event.at_ms.div_euclid(DAY_MS))
        .collect::<BTreeSet<_>>()
        .len()
}

fn interval_ratio(events: &[LearningEvent]) -> f64 {
    let mut times: Vec<i64> = events
        .iter()
        .filter(|event| event.kind == Kind::Test && !event.transfer)
        .map(|event| event.at_ms)
        .collect();
    times.sort_unstable();
    let gaps: Vec<i64> = times.windows(2).map(|pair| pair[1] - pair[0]).filter(|gap| *gap > 0).collect();
    if gaps.len() < 2 {
        return 0.0;
    }
    let min = *gaps.iter().min().unwrap() as f64;
    let max = *gaps.iter().max().unwrap() as f64;
    max / min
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
            "events",
            "initial",
            "fixed",
            "minTests",
            "minTestDates",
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
    let (guess, lapse) = parse_fixed(map).map_err(|message| invalid("INVALID_INPUT", message))?;
    let initial = parse_initial(map).map_err(|message| invalid("INVALID_INPUT", message))?;
    let min_tests = optional_f64(map, "minTests", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_TESTS)
        .max(MIN_TESTS);
    let min_test_dates = optional_f64(map, "minTestDates", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .map(|value| value as usize)
        .unwrap_or(MIN_TEST_DATES)
        .max(MIN_TEST_DATES);
    let events_raw = require_array(
        map.get("events")
            .ok_or_else(|| invalid("INVALID_INPUT", "events is required"))?,
        "events",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if events_raw.len() > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "events exceed maxObservations",
        ));
    }
    let mut events = Vec::with_capacity(events_raw.len());
    for (index, raw) in events_raw.iter().enumerate() {
        events.push(
            parse_event(raw, &format!("events[{index}]"))
                .map_err(|message| invalid("INVALID_INPUT", message))?,
        );
    }
    let (trained, transfer, diagnostics) =
        filter_events(&events, &task_id, &task_version, payload.as_of_ms)?;
    let trained_tests: Vec<&LearningEvent> = trained
        .iter()
        .filter(|event| event.kind == Kind::Test)
        .collect();
    let practices: Vec<&LearningEvent> = trained
        .iter()
        .filter(|event| event.kind == Kind::Practice)
        .collect();
    let dates = test_dates(&trained);
    let ratio = interval_ratio(&trained);
    let target_summary = json!({
        "events": trained.len(),
        "tests": trained_tests.len(),
        "practiceEvents": practices.len(),
        "distinctTestDates": dates,
        "intervalRatio": finite_or_null(ratio),
        "transferTests": transfer.len(),
        "cutoffMs": payload.as_of_ms,
        "taskId": task_id,
        "taskVersion": task_version
    });
    if trained_tests.len() < min_tests || dates < min_test_dates || practices.len() < MIN_PRACTICES {
        let output = json!({
            "participantKey": participant_key,
            "seriesKey": series_key,
            "status": "INSUFFICIENT",
            "reason": "INSUFFICIENT_INDEPENDENT_TESTS",
            "minimumTests": min_tests,
            "minimumTestDates": min_test_dates,
            "minimumPracticeEvents": MIN_PRACTICES,
            "target": target_summary,
            "locked": Value::Null,
            "configHash": Value::Null,
            "modelVersion": MODEL_VERSION,
            "limitations": ["practice counts are not used to claim general ability"]
        });
        return Ok(Outcome::new(
            Status::Insufficient,
            output,
            json!({"tests": trained_tests.len()}),
            diagnostics,
        )
        .with_reasons(vec!["INSUFFICIENT_INDEPENDENT_TESTS".to_string()]));
    }
    let max_iterations = payload.budget.max_iterations.clamp(200, 2000);
    if payload.budget.max_iterations < 200 {
        return Err(crate::models::common::budget_exceeded(
            "ITERATION_BUDGET_TOO_SMALL",
            "maxIterations must be at least 200 for Nelder-Mead",
        ));
    }
    let holdout_count = ((trained_tests.len() as f64) * 0.3).round().max(4.0) as usize;
    let holdout_start = if holdout_count < trained_tests.len() {
        trained_tests[trained_tests.len() - holdout_count].at_ms
    } else {
        payload.as_of_ms + 1
    };
    let dual_fit = fit_dual(&trained, initial, guess, lapse, max_iterations);
    let single_fit = fit_single(&trained, initial.0, guess, lapse, max_iterations);
    let dual_params = params_from_transformed(&dual_fit.params, guess, lapse);
    let single_params = single_from_transformed(&single_fit.params, guess, lapse);
    let half_life = select_best_half_life(&trained, guess, lapse, 0);
    let (train_dual, _, _) = replay_dual(&trained, &dual_params, initial, 0, None);
    let (train_single, _) = replay_single(&trained, &single_params, initial.0, 0, None);
    let (train_half, _) = half_life_nll(&trained, half_life, guess, lapse, 0);
    let mut dual_records = Vec::new();
    let mut single_records = Vec::new();
    let (hold_dual, _, _) = replay_dual(
        &trained,
        &dual_params,
        initial,
        holdout_start,
        Some(&mut dual_records),
    );
    let (hold_single, _) = replay_single(
        &trained,
        &single_params,
        initial.0,
        holdout_start,
        Some(&mut single_records),
    );
    let (hold_half, hold_count) = half_life_nll(&trained, half_life, guess, lapse, holdout_start);
    let mut improvements = Vec::new();
    for (dual, single) in dual_records.iter().zip(single_records.iter()) {
        let dual_loss = ordered_log_loss(
            dual.2 as usize,
            &[1.0 - dual.1, dual.1],
        )
        .unwrap_or(f64::NAN);
        let single_loss = ordered_log_loss(
            single.2 as usize,
            &[1.0 - single.1, single.1],
        )
        .unwrap_or(f64::NAN);
        if dual_loss.is_finite() && single_loss.is_finite() {
            improvements.push(single_loss - dual_loss);
        }
    }
    let block = (improvements.len() / 4).clamp(2, 7);
    let interval = if improvements.len() >= block * 4 && payload.budget.max_iterations >= 200 {
        block_bootstrap(
            &improvements,
            block,
            payload.budget.max_iterations.min(1000),
            payload.seed,
        )
    } else {
        None
    };
    let dual_identifiable = ratio >= 4.0
        && hold_count >= 4
        && dual_fit.converged
        && dual_params.lambda_fast > dual_params.lambda_slow * 1.05
        && dual_params.k_fast.is_finite()
        && dual_params.k_slow.is_finite();
    let (dual_hessian, single_hessian) = {
        let dual_objective = |values: &[f64]| {
            replay_dual(
                &trained,
                &params_from_transformed(values, guess, lapse),
                initial,
                0,
                None,
            )
            .0
        };
        let single_objective = |values: &[f64]| {
            replay_single(
                &trained,
                &single_from_transformed(values, guess, lapse),
                initial.0,
                0,
                None,
            )
            .0
        };
        (
            hessian_report(&dual_objective, &dual_fit.params),
            hessian_report(&single_objective, &single_fit.params),
        )
    };
    let dual_identifiable = dual_identifiable && dual_hessian.covariance.is_some();
    let holdout_improvement = (hold_single - hold_dual) / hold_count.max(1) as f64;
    let dual_better = dual_identifiable
        && holdout_improvement > 1e-6
        && (interval.map_or(true, |(low, _)| low > 0.0));
    let chosen_model = if dual_better { "dual" } else { "single" };
    let chosen_params = if dual_better {
        Some(dual_params)
    } else {
        None
    };
    let status = if dual_better {
        Status::Ok
    } else {
        Status::Insufficient
    };
    let reason = if dual_better {
        "dual_scale_beats_single_on_holdout"
    } else if !dual_identifiable {
        "DUAL_SCALE_NOT_IDENTIFIABLE"
    } else {
        "DUAL_NOT_BETTER_THAN_SINGLE"
    };
    let (locked_lambda_fast, locked_lambda_slow, locked_k_fast, locked_k_slow, locked_w) =
        if let Some(params) = chosen_params {
            (
                params.lambda_fast,
                params.lambda_slow,
                params.k_fast,
                params.k_slow,
                params.w,
            )
        } else {
            (
                single_params.lambda,
                single_params.lambda,
                single_params.k,
                single_params.k,
                0.5,
            )
        };
    let covariance = if dual_better {
        dual_hessian.covariance.clone()
    } else {
        single_hessian.covariance.clone()
    };
    let hessian_condition = if dual_better {
        dual_hessian.condition
    } else {
        single_hessian.condition
    };
    let locked_core = json!({
        "model": "learning-dual-v1",
        "stateModel": chosen_model,
        "lambdaFast": locked_lambda_fast,
        "lambdaSlow": locked_lambda_slow,
        "kFast": locked_k_fast,
        "kSlow": locked_k_slow,
        "w": locked_w,
        "guess": guess,
        "lapse": lapse,
        "initial": {"f": initial.0, "s": initial.1},
        "taskId": task_id,
        "taskVersion": task_version,
        "trainingCutoffMs": payload.as_of_ms,
        "covariance": covariance,
        "uncertaintyAvailable": covariance.is_some(),
        "baselineHalfLifeDays": half_life
    });
    let config_hash = canonical_hash(&locked_core);
    let mut locked = locked_core;
    locked["configHash"] = json!(config_hash);
    locked["configHashAlgorithm"] = json!("sha256");
    let output = json!({
        "participantKey": participant_key,
        "seriesKey": series_key,
        "status": if dual_better { "OK" } else { "INSUFFICIENT" },
        "reason": reason,
        "target": target_summary,
        "chosenModel": chosen_model,
        "dualIdentifiable": dual_identifiable,
        "parameters": {
            "lambdaFast": finite_or_null(locked_lambda_fast),
            "lambdaSlow": finite_or_null(locked_lambda_slow),
            "kFast": finite_or_null(locked_k_fast),
            "kSlow": finite_or_null(locked_k_slow),
            "w": finite_or_null(locked_w),
            "guess": finite_or_null(guess),
            "lapse": finite_or_null(lapse),
            "lambdaOrderValid": locked_lambda_fast >= locked_lambda_slow
        },
        "comparison": {
            "train": {
                "dualNll": finite_or_null(train_dual),
                "singleNll": finite_or_null(train_single),
                "halfLifeNll": finite_or_null(train_half)
            },
            "holdout": {
                "tests": hold_count,
                "dualNll": finite_or_null(hold_dual),
                "singleNll": finite_or_null(hold_single),
                "halfLifeNll": finite_or_null(hold_half),
                "meanImprovementOverSingle": finite_or_null(holdout_improvement),
                "improvementInterval95": interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)]))
            },
            "halfLifeDays": finite_or_null(half_life)
        },
        "fit": {
            "dualIterations": dual_fit.iterations,
            "dualConverged": dual_fit.converged && dual_fit.objective.is_finite(),
            "singleIterations": single_fit.iterations,
            "singleConverged": single_fit.converged && single_fit.objective.is_finite(),
            "hessianConditionEstimate": finite_or_null(hessian_condition),
            "uncertaintyAvailable": covariance.is_some()
        },
        "locked": locked,
        "configHash": config_hash,
        "modelVersion": MODEL_VERSION,
        "limitations": [
            "the two-state model is a candidate, not a settled law of learning",
            "practice dose must come from an explicit source and is not inferred from raw counts",
            "transfer is unknown unless an independent untrained task was measured",
            "holding a lock and predicting does not promote the model"
        ]
    });
    Ok(Outcome::new(
        status,
        output,
        json!({
            "tests": trained_tests.len(),
            "dualIdentifiable": dual_identifiable,
            "chosenModel": chosen_model
        }),
        diagnostics,
    )
    .with_reasons(if dual_better {
        vec!["DUAL_SCALE_SELECTED".to_string()]
    } else {
        vec![reason.to_string()]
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
            "stateModel",
            "lambdaFast",
            "lambdaSlow",
            "kFast",
            "kSlow",
            "w",
            "guess",
            "lapse",
            "initial",
            "taskId",
            "taskVersion",
            "trainingCutoffMs",
            "covariance",
            "uncertaintyAvailable",
            "baselineHalfLifeDays",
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

struct ExtendedTarget {
    target: crate::models::common::PredictionTarget,
    task_id: Option<String>,
    task_version: Option<String>,
    transfer: bool,
}

fn parse_extended_target(value: &Value) -> Result<ExtendedTarget, ModelError> {
    let map = require_object(value, "target").map_err(|message| invalid("INVALID_TARGET", message))?;
    let task_id = crate::protocol::optional_string(map, "taskId", "target")
        .map_err(|message| invalid("INVALID_TARGET", message))?;
    let task_version = crate::protocol::optional_string(map, "taskVersion", "target")
        .map_err(|message| invalid("INVALID_TARGET", message))?;
    let transfer = optional_bool(map, "transfer", "target")
        .map_err(|message| invalid("INVALID_TARGET", message))?
        .unwrap_or(false);
    let mut base = map.clone();
    base.remove("taskId");
    base.remove("taskVersion");
    base.remove("transfer");
    let target = parse_target(&Value::Object(base), "target")
        .map_err(|message| invalid("INVALID_TARGET", message))?;
    Ok(ExtendedTarget {
        target,
        task_id,
        task_version,
        transfer,
    })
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
            "events",
            "target",
            "locked",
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
    let extended = parse_extended_target(
        map.get("target")
            .ok_or_else(|| invalid("INVALID_INPUT", "target is required"))?,
    )?;
    let target = &extended.target;
    if target.scale != "binary" {
        return Err(invalid(
            "SCALE_MISMATCH",
            "learning target scale must be binary",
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
    let state_model = require_string(&locked, "stateModel", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let params = Params {
        lambda_fast: require_f64(&locked, "lambdaFast", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        lambda_slow: require_f64(&locked, "lambdaSlow", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        k_fast: require_f64(&locked, "kFast", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        k_slow: require_f64(&locked, "kSlow", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        w: require_f64(&locked, "w", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        guess: require_f64(&locked, "guess", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        lapse: require_f64(&locked, "lapse", "locked")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
    };
    let initial_raw = require_object(
        locked
            .get("initial")
            .ok_or_else(|| invalid("INVALID_LOCKED_CONFIG", "locked.initial is required"))?,
        "locked.initial",
    )
    .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?;
    let initial = (
        require_f64(initial_raw, "f", "locked.initial")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
        require_f64(initial_raw, "s", "locked.initial")
            .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?,
    );
    let events_raw = require_array(
        map.get("events")
            .ok_or_else(|| invalid("INVALID_INPUT", "events is required"))?,
        "events",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    if events_raw.len() > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            "events exceed maxObservations",
        ));
    }
    let mut events = Vec::with_capacity(events_raw.len());
    for (index, raw) in events_raw.iter().enumerate() {
        events.push(
            parse_event(raw, &format!("events[{index}]"))
                .map_err(|message| invalid("INVALID_INPUT", message))?,
        );
    }
    let cutoff = target.predict_at_ms;
    let (trained_all, _, filter_diagnostics) =
        filter_events(&events, &task_id, &task_version, cutoff)?;
    let mut practice_only: Vec<LearningEvent> = trained_all
        .iter()
        .filter(|event| event.kind == Kind::Practice && event.at_ms < cutoff)
        .cloned()
        .collect();
    practice_only.sort_by(|a, b| a.at_ms.cmp(&b.at_ms).then_with(|| a.id.cmp(&b.id)));
    let (_, mut f, mut s) = replay_dual(&practice_only, &params, initial, 0, None);
    if state_model == "single" {
        let single = SingleParams {
            lambda: params.lambda_fast,
            k: params.k_fast,
            guess: params.guess,
            lapse: params.lapse,
        };
        let (_, single_f) = replay_single(&practice_only, &single, initial.0, 0, None);
        f = single_f;
        s = single_f;
    }
    if extended.transfer {
        let output = json!({
            "status": "INSUFFICIENT",
            "prediction": Value::Null,
            "details": {
                "transfer": "unknown",
                "reason": "NO_INDEPENDENT_TRANSFER_EVIDENCE",
                "trainedStateFast": finite_or_null(f),
                "trainedStateSlow": finite_or_null(s),
                "configHash": config_hash
            },
            "configHash": config_hash,
            "diagnostics": filter_diagnostics
        });
        return Ok(Outcome::new(
            Status::Insufficient,
            output,
            json!({}),
            json!({"transferSupported": false}),
        )
        .with_reasons(vec!["NO_INDEPENDENT_TRANSFER_EVIDENCE".to_string()]));
    }
    if let Some(target_task) = &extended.task_id {
        if target_task != &task_id {
            return Err(invalid(
                "TASK_VERSION_MISMATCH",
                "a trained-task prediction must target the locked task",
            ));
        }
    }
    if let Some(target_version) = &extended.task_version {
        if target_version != &task_version {
            return Err(invalid(
                "TASK_VERSION_MISMATCH",
                "a trained-task prediction must target the locked task version",
            ));
        }
    }
    let probability = if state_model == "single" {
        single_probability(f, &SingleParams {
            lambda: params.lambda_fast,
            k: params.k_fast,
            guess: params.guess,
            lapse: params.lapse,
        })
    } else {
        recall_probability(f, s, &params)
    };
    let half_life_days = optional_f64(&locked, "baselineHalfLifeDays", "locked")
        .map_err(|message| invalid("INVALID_LOCKED_CONFIG", message))?
        .unwrap_or(30.0);
    let last_test = trained_test_before(&trained_all, &task_id, &task_version, cutoff);
    let last_result = last_test.and_then(|event| event.result);
    let last_test_at = last_test.map(|event| event.at_ms);
    let baseline_probability = half_life_probability(
        last_result,
        last_test_at
            .map(|at| ((cutoff - at) as f64 / DAY_MS as f64).max(0.0))
            .unwrap_or(0.0),
        half_life_days,
        params.guess,
        params.lapse,
    );
    let interval = uncertainty_interval(&locked, &practice_only, initial, &params, &state_model, payload.seed, probability);
    let prediction = json!({
        "targetKey": target.target_key,
        "predictAtMs": target.predict_at_ms,
        "targetFromMs": target.target_from_ms,
        "targetThroughMs": target.target_through_ms,
        "scale": target.scale,
        "probabilities": [1.0 - probability, probability],
        "baselineProbabilities": [1.0 - baseline_probability, baseline_probability]
    });
    let output = json!({
        "status": "OK",
        "prediction": prediction,
        "details": {
            "stateModel": state_model,
            "fastState": finite_or_null(f),
            "slowState": finite_or_null(s),
            "recallProbability": finite_or_null(probability),
            "baselineRecallProbability": finite_or_null(baseline_probability),
            "probabilityInterval95": interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
            "transfer": "trained_task_only",
            "configHash": config_hash
        },
        "configHash": config_hash,
        "diagnostics": filter_diagnostics
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({"recallProbability": finite_or_null(probability)}),
        json!({"stateModel": state_model}),
    ))
}

fn trained_test_before<'a>(
    events: &'a [LearningEvent],
    task_id: &str,
    task_version: &str,
    cutoff: i64,
) -> Option<&'a LearningEvent> {
    let mut latest = None;
    for event in events {
        if event.kind != Kind::Test
            || event.transfer
            || event.at_ms >= cutoff
            || event.available_at_ms > cutoff
        {
            continue;
        }
        if event
            .task_id
            .as_deref()
            .is_some_and(|value| value != task_id)
            || event
                .task_version
                .as_deref()
                .is_some_and(|value| value != task_version)
        {
            continue;
        }
        latest = Some(event);
    }
    latest
}

fn uncertainty_interval(
    locked: &Map<String, Value>,
    practice: &[LearningEvent],
    initial: (f64, f64),
    params: &Params,
    state_model: &str,
    seed: i64,
    probability: f64,
) -> Option<(f64, f64)> {
    let covariance_raw = locked.get("covariance")?;
    if covariance_raw.is_null() {
        return None;
    }
    let rows = covariance_raw.as_array()?;
    let mut covariance = Vec::with_capacity(rows.len());
    for row in rows {
        let values = row.as_array()?;
        covariance.push(
            values
                .iter()
                .map(|value| value.as_f64())
                .collect::<Option<Vec<f64>>>()?,
        );
    }
    let (lower, _) = cholesky(&covariance)?;
    let logit = |value: f64| {
        let probability = value.clamp(1e-9, 1.0 - 1e-9);
        (probability / (1.0 - probability)).ln()
    };
    let center: Vec<f64> = if state_model == "dual" {
        vec![
            logit((params.lambda_fast - LAMBDA_MIN) / (LAMBDA_MAX - LAMBDA_MIN)),
            logit((params.lambda_slow - LAMBDA_MIN) / (params.lambda_fast - LAMBDA_MIN).max(1e-9)),
            logit(params.k_fast),
            logit(params.k_slow),
            logit(params.w),
        ]
    } else {
        vec![
            logit((params.lambda_fast - LAMBDA_MIN) / (LAMBDA_MAX - LAMBDA_MIN)),
            logit(params.k_fast),
        ]
    };
    let mut rng = XorShift32::new(seed);
    let mut draws = Vec::with_capacity(MC_DRAWS);
    for _ in 0..MC_DRAWS {
        let mut z = Vec::with_capacity(center.len());
        while z.len() < center.len() {
            let (a, b) = normal_pair(&mut rng);
            z.push(a);
            if z.len() < center.len() {
                z.push(b);
            }
        }
        let mut perturbed = center.clone();
        for i in 0..center.len() {
            let mut offset = 0.0;
            for k in 0..=i {
                offset += lower[i][k] * z[k];
            }
            perturbed[i] += offset;
        }
        let value = if state_model == "dual" {
            let fast = lambda_fast(perturbed[0]);
            let slow = lambda_slow(perturbed[1], fast);
            let p = Params {
                lambda_fast: fast,
                lambda_slow: slow,
                k_fast: sigmoid(perturbed[2]),
                k_slow: sigmoid(perturbed[3]),
                w: sigmoid(perturbed[4]),
                guess: params.guess,
                lapse: params.lapse,
            };
            let (_, f, s) = replay_dual(practice, &p, initial, 0, None);
            recall_probability(f, s, &p)
        } else {
            let single = SingleParams {
                lambda: lambda_fast(perturbed[0]),
                k: sigmoid(perturbed[1]),
                guess: params.guess,
                lapse: params.lapse,
            };
            let (_, f) = replay_single(practice, &single, initial.0, 0, None);
            single_probability(f, &single)
        };
        if value.is_finite() {
            draws.push(value);
        }
    }
    if draws.len() < 20 {
        return None;
    }
    let mut low_draws = draws.clone();
    let low = quantile(&mut low_draws, 0.025);
    let high = quantile(&mut draws, 0.975);
    if probability.is_finite() && low.is_finite() && high.is_finite() && low <= high {
        Some((low, high))
    } else {
        None
    }
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "predictions",
            "labels",
            "taskId",
            "taskVersion",
            "probabilityTolerance",
        ],
    )?;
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
        let prediction = parse_prediction(value, tolerance, &format!("predictions[{index}]"))
            .map_err(|message| invalid("INVALID_PREDICTION", message))?;
        if prediction.scale != "binary" {
            return Err(invalid(
                "SCALE_MISMATCH",
                "learning score accepts binary frozen predictions only",
            ));
        }
        predictions.push(prediction);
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
        "improvementDefinition": "baseline loss minus candidate loss; positive favours the learning model",
        "taskId": map.get("taskId").cloned().unwrap_or(Value::Null),
        "taskVersion": map.get("taskVersion").cloned().unwrap_or(Value::Null)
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
            "jobKey": "learning-test",
            "modelCode": "learning-dual-v1",
            "mode": "learning",
            "stage": stage,
            "inputRevision": "rev-1",
            "asOfMs": as_of,
            "seed": 20261202,
            "budget": {"maxObservations": 5000, "maxCandidates": 64, "maxIterations": 2000, "maxThreads": 1},
            "dataOrigin": "synthetic",
            "input": input
        }))
        .unwrap()
    }

    fn practice(id: &str, at_ms: i64, dose: f64) -> Value {
        json!({
            "eventId": id,
            "revision": 1,
            "kind": "practice",
            "atMs": at_ms,
            "availableAtMs": at_ms,
            "dose": dose,
            "source": "self_report",
            "consent": true
        })
    }

    fn test_event(id: &str, at_ms: i64, result: u8) -> Value {
        json!({
            "eventId": id,
            "revision": 1,
            "kind": "test",
            "atMs": at_ms,
            "availableAtMs": at_ms,
            "result": result,
            "source": "task_verified",
            "consent": true
        })
    }

    fn simulate(seed: i64, _days: usize) -> Vec<Value> {
        let true_params = Params {
            lambda_fast: 0.3,
            lambda_slow: 0.002,
            k_fast: 0.8,
            k_slow: 0.5,
            w: 0.7,
            guess: 0.1,
            lapse: 0.1,
        };
        let practice_days = [1_i64, 2, 10, 30, 60];
        let test_days = [3_i64, 5, 15, 20, 35, 45, 65, 80, 100, 130];
        let mut schedule: Vec<(i64, Kind)> = practice_days
            .iter()
            .map(|day| (*day, Kind::Practice))
            .chain(test_days.iter().map(|day| (*day, Kind::Test)))
            .collect();
        schedule.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| {
            let a_rank = if a.1 == Kind::Practice { 0 } else { 1 };
            let b_rank = if b.1 == Kind::Practice { 0 } else { 1 };
            a_rank.cmp(&b_rank)
        }));
        let mut events = Vec::new();
        let mut f = 0.0_f64;
        let mut s = 0.0_f64;
        let mut last_at = None;
        let mut rng = XorShift32::new(seed);
        for (index, (day, kind)) in schedule.iter().enumerate() {
            let at = *day * DAY;
            let dt = last_at
                .map(|previous: i64| ((at - previous) as f64 / DAY as f64).max(0.0))
                .unwrap_or(0.0);
            f *= (-true_params.lambda_fast * dt).exp();
            s *= (-true_params.lambda_slow * dt).exp();
            match kind {
                Kind::Practice => {
                    events.push(practice(&format!("p{index:02}"), at, 1.0));
                    f += true_params.k_fast * 1.0 * (1.0 - f);
                    s += true_params.k_slow * 1.0 * (1.0 - s);
                }
                Kind::Test => {
                    let p = recall_probability(f, s, &true_params);
                    let result = if rng.next_f64() < p { 1 } else { 0 };
                    events.push(test_event(&format!("t{index:02}"), at, result));
                }
            }
            last_at = Some(at);
        }
        events
    }

    fn base_input(events: Vec<Value>) -> Value {
        json!({
            "participantKey": "p1",
            "seriesKey": "learning.nback",
            "taskId": "nback-2",
            "taskVersion": "v1",
            "events": events,
            "initial": {"f": 0.0, "s": 0.0},
            "fixed": {"guess": 0.1, "lapse": 0.1}
        })
    }

    #[test]
    fn dual_model_beats_single_when_intervals_span_fast_and_slow_time() {
        let events = simulate(2, 120);
        let outcome = select(&payload("select", 130 * DAY, base_input(events))).unwrap();
        assert_eq!(outcome.output["dualIdentifiable"], true);
        assert_eq!(outcome.output["chosenModel"], "dual");
        assert!(outcome.output["parameters"]["lambdaFast"].as_f64().unwrap() > 0.1);
        assert!(
            outcome.output["parameters"]["lambdaFast"].as_f64().unwrap()
                > outcome.output["parameters"]["lambdaSlow"].as_f64().unwrap()
        );
        assert!(outcome.output["locked"]["configHash"].is_string());
    }

    #[test]
    fn no_practice_keeps_recall_at_the_guessing_floor() {
        let events: Vec<Value> = (0..20)
            .map(|day| test_event(&format!("t{day:02}"), (day as i64 + 1) * DAY, 0))
            .collect();
        let outcome = select(&payload("select", 30 * DAY, base_input(events))).unwrap();
        assert_eq!(outcome.status, Status::Insufficient);
        assert_eq!(outcome.output["reason"], "INSUFFICIENT_INDEPENDENT_TESTS");
    }

    #[test]
    fn narrow_intervals_cannot_identify_two_time_scales() {
        let mut events = Vec::new();
        for day in 0..30 {
            let at = (day as i64 + 1) * DAY;
            if day % 2 == 0 {
                events.push(practice(&format!("p{day:02}"), at, 0.8));
            } else {
                events.push(test_event(&format!("t{day:02}"), at, (day as u8) % 2));
            }
        }
        let outcome = select(&payload("select", 40 * DAY, base_input(events))).unwrap();
        assert_eq!(outcome.status, Status::Insufficient);
        assert_eq!(outcome.output["reason"], "DUAL_SCALE_NOT_IDENTIFIABLE");
        assert_eq!(outcome.output["locked"]["stateModel"], "single");
    }

    #[test]
    fn predict_is_frozen_and_transfer_stays_unknown() {
        let events = simulate(2, 120);
        let selected = select(&payload("select", 130 * DAY, base_input(events.clone()))).unwrap();
        let locked = selected.output["locked"].clone();
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "learning.nback",
            "taskId": "nback-2",
            "taskVersion": "v1",
            "events": events,
            "target": {
                "targetKey": "next",
                "predictAtMs": 121 * DAY - 1,
                "targetFromMs": 121 * DAY,
                "targetThroughMs": 121 * DAY,
                "scale": "binary"
            },
            "locked": locked.clone()
        });
        let predicted = predict(&payload("predict", 130 * DAY, predict_input)).unwrap();
        assert_eq!(predicted.status, Status::Ok);
        assert_eq!(
            predicted.output["prediction"]["probabilities"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        let transfer_target = locked;
        let transfer_input = json!({
            "participantKey": "p1",
            "seriesKey": "learning.nback",
            "taskId": "nback-2",
            "taskVersion": "v1",
            "events": events,
            "target": {
                "targetKey": "transfer",
                "predictAtMs": 121 * DAY - 1,
                "targetFromMs": 121 * DAY,
                "targetThroughMs": 121 * DAY,
                "scale": "binary",
                "transfer": true,
                "taskId": "nback-3",
                "taskVersion": "v1"
            },
            "locked": transfer_target
        });
        let transfer = predict(&payload("predict", 130 * DAY, transfer_input)).unwrap();
        assert_eq!(transfer.status, Status::Insufficient);
        assert_eq!(transfer.output["details"]["transfer"], "unknown");
        assert!(transfer.output["prediction"].is_null());
    }

    #[test]
    fn zero_dose_does_not_change_state_and_long_gap_decays() {
        let params = Params {
            lambda_fast: 0.5,
            lambda_slow: 0.02,
            k_fast: 0.6,
            k_slow: 0.1,
            w: 0.7,
            guess: 0.1,
            lapse: 0.1,
        };
        let events = vec![
            LearningEvent {
                id: "p1".to_string(),
                revision: 1,
                kind: Kind::Practice,
                at_ms: DAY,
                available_at_ms: DAY,
                dose: Some(0.0),
                result: None,
                transfer: false,
                task_id: None,
                task_version: None,
                consent: true,
                source: "task_verified".to_string(),
            },
            LearningEvent {
                id: "t1".to_string(),
                revision: 1,
                kind: Kind::Test,
                at_ms: 2 * DAY,
                available_at_ms: 2 * DAY,
                dose: None,
                result: Some(1),
                transfer: false,
                task_id: None,
                task_version: None,
                consent: true,
                source: "task_verified".to_string(),
            },
        ];
        let (_, f, s) = replay_dual(&events, &params, (0.0, 0.0), 0, None);
        assert!(f < 1e-9 && s < 1e-9);
        assert!((recall_probability(f, s, &params) - 0.1).abs() < 1e-9);

        let practice_event = LearningEvent {
            id: "p2".to_string(),
            revision: 1,
            kind: Kind::Practice,
            at_ms: DAY,
            available_at_ms: DAY,
            dose: Some(1.0),
            result: None,
            transfer: false,
            task_id: None,
            task_version: None,
            consent: true,
            source: "self_report".to_string(),
        };
        let test_event = LearningEvent {
            id: "t2".to_string(),
            revision: 1,
            kind: Kind::Test,
            at_ms: 2 * DAY,
            available_at_ms: 2 * DAY,
            dose: None,
            result: Some(1),
            transfer: false,
            task_id: None,
            task_version: None,
            consent: true,
            source: "task_verified".to_string(),
        };
        let (_, short_f, short_s) = replay_dual(
            &[practice_event.clone(), test_event.clone()],
            &params,
            (0.0, 0.0),
            0,
            None,
        );
        let mut far_test = test_event;
        far_test.at_ms = 200 * DAY;
        let (_, long_f, long_s) = replay_dual(
            &[practice_event, far_test],
            &params,
            (0.0, 0.0),
            0,
            None,
        );
        assert!(long_f < short_f && long_s < short_s);
    }

    #[test]
    fn config_hash_tamper_fails_closed() {
        let events = simulate(2, 120);
        let selected = select(&payload("select", 130 * DAY, base_input(events.clone()))).unwrap();
        let mut locked = selected.output["locked"].clone();
        locked["lambdaFast"] = json!(0.001);
        let predict_input = json!({
            "participantKey": "p1",
            "seriesKey": "learning.nback",
            "taskId": "nback-2",
            "taskVersion": "v1",
            "events": events,
            "target": {
                "targetKey": "next",
                "predictAtMs": 121 * DAY - 1,
                "targetFromMs": 121 * DAY,
                "targetThroughMs": 121 * DAY,
                "scale": "binary"
            },
            "locked": locked
        });
        let error = predict(&payload("predict", 130 * DAY, predict_input)).unwrap_err();
        assert_eq!(error.reason_codes[0], "CONFIG_HASH_MISMATCH");
    }

    #[test]
    fn score_reports_frozen_binary_loss() {
        let predictions = json!([
            {
                "targetKey": "a",
                "predictAtMs": 100,
                "targetFromMs": 101,
                "targetThroughMs": 200,
                "scale": "binary",
                "probabilities": [0.2, 0.8],
                "baselineProbabilities": [0.5, 0.5]
            }
        ]);
        let labels = json!([{"targetKey": "a", "actual": 1, "labelAvailableAtMs": 150}]);
        let outcome = score(&payload(
            "score",
            1000,
            json!({"predictions": predictions, "labels": labels}),
        ))
        .unwrap();
        assert_eq!(outcome.status, Status::Ok);
        assert_eq!(outcome.output["metrics"]["targetsScored"], 1);
        assert!(outcome.output["metrics"]["meanBrier"].as_f64().unwrap() > 0.0);
    }
}