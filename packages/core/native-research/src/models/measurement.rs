use std::collections::{BTreeMap, HashMap};

use serde_json::{json, Map, Value};

use crate::models::common::{
    finite_or_null, insufficient, invalid, parse_evidence_array, require_input_fields, EvidenceRow,
    DAY_MS,
};
use crate::protocol::{
    optional_i64, reject_unknown_fields, require_array, require_object, require_string,
    CommonPayload, ModelError, Status,
};
use crate::result::Outcome;
use crate::rng::XorShift32;
use crate::stats::{median, quantile};

pub const ABILITY_CODES: [&str; 4] = ["thinking", "expression", "observation", "prediction"];

struct AbilityResult {
    ability_code: String,
    title: String,
    series_key: String,
    level: Option<f64>,
    median: Option<f64>,
    trend: String,
    status: String,
    evidence_count: usize,
    provisional_count: usize,
    assisted_count: usize,
    mixed_version_count: usize,
    dominant_rubric_version: Option<String>,
    comparison: Option<Value>,
    independent_task_count: usize,
    stale: bool,
    interval: Option<(f64, f64)>,
    reasons: Vec<String>,
    double_rated_tasks: usize,
    agreement_rate: Option<f64>,
    mean_abs_rating_difference: Option<f64>,
    diagnostics: Value,
}

struct FilterCounts {
    deleted: usize,
    future: usize,
    non_ordinal: usize,
    kept_rows: Vec<EvidenceRow>,
}

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    if payload.stage != "select" {
        return Err(invalid(
            "UNSUPPORTED_STAGE",
            "measurement is a descriptive select-stage model",
        ));
    }
    let map = payload.input_map()?;
    require_input_fields(map, &["abilities", "minimumIndependentTasks"])?;
    let abilities_value = map
        .get("abilities")
        .ok_or_else(|| invalid("INVALID_INPUT", "abilities is required"))?;
    let abilities_array = require_array(abilities_value, "abilities")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if abilities_array.is_empty() {
        return Err(invalid("INVALID_INPUT", "abilities must not be empty"));
    }
    let minimum_tasks = optional_i64(map, "minimumIndependentTasks", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(3);
    if !(1..=50).contains(&minimum_tasks) {
        return Err(invalid(
            "INVALID_INPUT",
            "minimumIndependentTasks must be 1-50",
        ));
    }
    let mut seen_codes = std::collections::HashSet::new();
    let mut results = Vec::new();
    let mut total_rows = 0_usize;
    for (index, entry) in abilities_array.iter().enumerate() {
        let context = format!("abilities[{index}]");
        let entry_map = require_object(entry, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(
            entry_map,
            &["abilityCode", "seriesKey", "evidence"],
            &context,
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        let ability_code = require_string(entry_map, "abilityCode", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !ABILITY_CODES.contains(&ability_code.as_str()) {
            return Err(invalid(
                "UNKNOWN_ABILITY",
                format!("unknown abilityCode {ability_code}"),
            ));
        }
        if !seen_codes.insert(ability_code.clone()) {
            return Err(invalid(
                "DUPLICATE_ABILITY",
                format!("abilityCode {ability_code} appears more than once"),
            ));
        }
        let series_key = require_string(entry_map, "seriesKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let evidence_value = entry_map
            .get("evidence")
            .ok_or_else(|| invalid("INVALID_INPUT", format!("{context}.evidence is required")))?;
        let rows = parse_evidence_array(evidence_value, &format!("{context}.evidence"))
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        total_rows += rows.len();
        results.push(analyze_ability(
            &ability_code,
            &series_key,
            rows,
            payload.as_of_ms,
            minimum_tasks as usize,
            payload.budget.max_iterations,
            payload.seed,
        )?);
    }
    if total_rows > payload.budget.max_observations {
        return Err(crate::models::common::budget_exceeded(
            "OBSERVATION_BUDGET_EXCEEDED",
            format!(
                "{total_rows} evidence rows exceed maxObservations {}",
                payload.budget.max_observations
            ),
        ));
    }
    let any_evidence = results.iter().any(|row| row.evidence_count > 0);
    let abilities_json: Vec<Value> = results.iter().map(ability_json).collect();
    let output = json!({
        "policyVersion": "measurement-evidence-research-v1",
        "abilities": abilities_json,
        "minimumIndependentTasks": minimum_tasks,
        "asOfMs": payload.as_of_ms,
        "scale": {
            "scaleVersion": "behavior_ordinal_0_4",
            "calibrationStatus": "uncalibrated",
            "thetaAvailable": false,
            "populationPercentileAvailable": false
        },
        "sourcePolicy": {
            "uncalibratedObjectiveTasks": "descriptive_only",
            "practiceTasks": "excluded_from_ability",
            "habitCheckins": "excluded_from_ability",
            "aiChatJudgements": "excluded_from_ability",
            "subjectiveState": "context_only",
            "assistedAnswers": "excluded_from_independent_performance"
        },
        "adoptionAllowed": false
    });
    let metrics = json!({
        "abilities": results.len(),
        "abilitiesWithEvidence": results.iter().filter(|row| row.evidence_count > 0).count(),
        "totalEvidenceRows": total_rows,
        "totalComparableEvidence": results.iter().map(|row| row.evidence_count).sum::<usize>()
    });
    let diagnostics = json!({
        "evidenceAsOfMs": payload.as_of_ms,
        "assistedExcluded": true,
        "revisionsDeduplicated": true,
        "deletedRevisionsExcluded": true
    });
    Ok(Outcome::new(
        if any_evidence {
            Status::Ok
        } else {
            Status::Insufficient
        },
        output,
        metrics,
        diagnostics,
    ))
}

fn analyze_ability(
    ability_code: &str,
    series_key: &str,
    rows: Vec<EvidenceRow>,
    as_of_ms: i64,
    minimum_tasks: usize,
    bootstrap_iterations: usize,
    seed: i64,
) -> Result<AbilityResult, ModelError> {
    for row in &rows {
        if row.target != ability_code {
            return Err(invalid(
                "TARGET_MISMATCH",
                format!(
                    "evidence target {} does not match abilityCode {ability_code}",
                    row.target
                ),
            ));
        }
    }
    if rows.iter().any(|row| row.scale != "ordinal_0_4") {
        return Err(invalid(
            "SCALE_MISMATCH",
            "measurement evidence must use ordinal_0_4 behavior levels",
        ));
    }
    let counts = dedupe_and_filter(rows, as_of_ms);
    let kept = counts.kept_rows;

    let verified: Vec<&EvidenceRow> = kept.iter().filter(|row| is_verified(row)).collect();
    let comparable: Vec<&EvidenceRow> = verified
        .iter()
        .copied()
        .filter(|row| {
            row.value.is_some()
                && row.task_id.as_deref().is_some_and(|id| !id.is_empty())
                && row.subdimension.as_deref() != Some("unclassified")
                && row.difficulty.as_deref() != Some("unknown")
        })
        .collect();

    let mut groups: BTreeMap<String, BTreeMap<String, &EvidenceRow>> = BTreeMap::new();
    for row in &comparable {
        let key = format!(
            "{}\u{1f}{}\u{1f}{}\u{1f}{}",
            row.rubric_version.as_deref().unwrap_or(""),
            row.subdimension.as_deref().unwrap_or(""),
            row.difficulty.as_deref().unwrap_or(""),
            row.assistance.as_deref().unwrap_or("")
        );
        let tasks = groups.entry(key).or_default();
        let task_id = row.task_id.clone().unwrap_or_default();
        let replace = match tasks.get(&task_id) {
            None => true,
            Some(previous) => {
                row.occurred_at_ms > previous.occurred_at_ms
                    || (row.occurred_at_ms == previous.occurred_at_ms
                        && row.evidence_id < previous.evidence_id)
            }
        };
        if replace {
            tasks.insert(task_id, row);
        }
    }
    let mut selected_group: Vec<&EvidenceRow> = Vec::new();
    for tasks in groups.values() {
        let candidate: Vec<&EvidenceRow> = tasks.values().copied().collect();
        let candidate_latest = candidate
            .iter()
            .map(|row| row.occurred_at_ms)
            .max()
            .unwrap_or(i64::MIN);
        let selected_latest = selected_group
            .iter()
            .map(|row| row.occurred_at_ms)
            .max()
            .unwrap_or(i64::MIN);
        if candidate.len() > selected_group.len()
            || (candidate.len() == selected_group.len() && candidate_latest > selected_latest)
        {
            selected_group = candidate;
        }
    }
    let dominant_rubric = selected_group
        .first()
        .and_then(|row| row.rubric_version.clone());
    let values: Vec<f64> = selected_group.iter().filter_map(|row| row.value).collect();
    let level = median(&values);
    let latest_at = selected_group
        .iter()
        .map(|row| row.occurred_at_ms)
        .max()
        .unwrap_or(as_of_ms);
    let stale = if selected_group.is_empty() {
        false
    } else {
        as_of_ms - latest_at > 90 * DAY_MS
    };
    let trend = trend_of(&daily_medians(&selected_group));
    let evidence_count = selected_group.len();
    let status = if evidence_count == 0 {
        "insufficient_evidence"
    } else if trend == "declining" {
        "observed_decline"
    } else if evidence_count < minimum_tasks {
        "limited_evidence"
    } else {
        "behavior_evidence"
    };
    let mixed_version_count = comparable
        .iter()
        .filter(|row| {
            dominant_rubric
                .as_ref()
                .is_some_and(|dominant| row.rubric_version.as_deref() != Some(dominant.as_str()))
        })
        .count();
    let independent_task_count = selected_group
        .iter()
        .filter_map(|row| row.task_id.clone())
        .collect::<std::collections::BTreeSet<_>>()
        .len();
    let comparison = selected_group.first().map(|row| {
        json!({
            "subdimension": row.subdimension,
            "difficulty": row.difficulty,
            "assistance": row.assistance
        })
    });
    let interval = median_bootstrap(
        &values,
        bootstrap_iterations.clamp(200, 2000),
        seed,
    );
    let (double_rated_tasks, agreement_rate, mean_abs_rating_difference) =
        double_rating_summary(&verified);
    let mut reasons = Vec::new();
    if evidence_count == 0 {
        if counts.deleted > 0 {
            reasons.push("DELETED_REVISIONS_EXCLUDED".to_string());
        }
        if counts.future > 0 {
            reasons.push("FUTURE_EVIDENCE_EXCLUDED".to_string());
        }
        let assisted = kept
            .iter()
            .filter(|row| {
                matches!(
                    row.assistance.as_deref(),
                    Some("ai_assisted") | Some("delegated")
                )
            })
            .count();
        if !kept.is_empty() && assisted + counts.deleted + counts.future >= kept.len() {
            reasons.push("ONLY_ASSISTED_EVIDENCE".to_string());
        } else if !kept.is_empty()
            && kept
                .iter()
                .all(|row| !matches!(row.review_status.as_deref(), Some("system_verified") | Some("user_confirmed")))
        {
            reasons.push("UNCONFIRMED_EVIDENCE_ONLY".to_string());
        } else if !verified.is_empty() {
            reasons.push("NO_COMPARABLE_INDEPENDENT_TASKS".to_string());
        } else {
            reasons.push("NO_EVIDENCE".to_string());
        }
    } else if evidence_count < minimum_tasks {
        reasons.push("LIMITED_EVIDENCE".to_string());
    }
    if mixed_version_count > 0 {
        reasons.push("MIXED_RUBRIC_VERSIONS".to_string());
    }
    if stale {
        reasons.push("STALE_EVIDENCE".to_string());
    }
    if trend == "declining" {
        reasons.push("OBSERVED_DECLINE".to_string());
    }
    let title = match ability_code {
        "thinking" => "思维",
        "expression" => "语言表达",
        "observation" => "观察",
        _ => "预测",
    };
    Ok(AbilityResult {
        ability_code: ability_code.to_string(),
        title: title.to_string(),
        series_key: series_key.to_string(),
        level,
        median: level,
        trend: trend.to_string(),
        status: status.to_string(),
        evidence_count,
        provisional_count: kept
            .iter()
            .filter(|row| row.review_status.as_deref() == Some("provisional"))
            .count(),
        assisted_count: kept
            .iter()
            .filter(|row| {
                matches!(
                    row.assistance.as_deref(),
                    Some("ai_assisted") | Some("delegated")
                )
            })
            .count(),
        mixed_version_count,
        dominant_rubric_version: dominant_rubric,
        comparison,
        independent_task_count,
        stale,
        interval,
        reasons,
        double_rated_tasks,
        agreement_rate,
        mean_abs_rating_difference,
        diagnostics: json!({
            "rowsDeleted": counts.deleted,
            "rowsFutureExcluded": counts.future,
            "rowsNonOrdinal": counts.non_ordinal,
            "rowsKept": kept.len(),
            "rowsVerified": verified.len(),
            "rowsComparable": comparable.len(),
            "groupCount": groups.len(),
            "selectedGroupTasks": evidence_count
        }),
    })
}

fn is_verified(row: &EvidenceRow) -> bool {
    matches!(
        row.review_status.as_deref(),
        Some("system_verified") | Some("user_confirmed")
    ) && row.independent_contribution == Some(true)
        && matches!(
            row.assistance.as_deref(),
            Some("independent") | Some("tool_assisted")
        )
}

fn dedupe_and_filter(rows: Vec<EvidenceRow>, as_of_ms: i64) -> FilterCounts {
    let mut latest: HashMap<String, EvidenceRow> = HashMap::new();
    let mut deleted = 0;
    let mut future = 0;
    let mut non_ordinal = 0;
    for row in rows {
        if row.scale != "ordinal_0_4" {
            non_ordinal += 1;
            continue;
        }
        if row.available_at_ms > as_of_ms || row.occurred_at_ms > as_of_ms {
            future += 1;
            continue;
        }
        let replace = match latest.get(&row.evidence_id) {
            None => true,
            Some(previous) => row.revision >= previous.revision,
        };
        if replace {
            latest.insert(row.evidence_id.clone(), row);
        }
    }
    let mut kept_rows = Vec::new();
    for row in latest.into_values() {
        if row.deleted == Some(true) {
            deleted += 1;
        } else {
            kept_rows.push(row);
        }
    }
    FilterCounts {
        deleted,
        future,
        non_ordinal,
        kept_rows,
    }
}

fn daily_medians(rows: &[&EvidenceRow]) -> Vec<f64> {
    let mut daily: BTreeMap<i64, Vec<f64>> = BTreeMap::new();
    for row in rows {
        if let Some(value) = row.value {
            daily
                .entry(row.occurred_at_ms.div_euclid(DAY_MS))
                .or_default()
                .push(value);
        }
    }
    daily
        .values()
        .filter_map(|values| median(values))
        .collect()
}

fn trend_of(values: &[f64]) -> &'static str {
    if values.len() < 3 {
        return "unknown";
    }
    let recent = &values[values.len() - 3..];
    if recent[0] > recent[1] && recent[1] > recent[2] && recent[0] - recent[2] >= 2.0 {
        return "declining";
    }
    if recent[0] < recent[1] && recent[1] < recent[2] && recent[2] - recent[0] >= 1.0 {
        return "improving";
    }
    if recent[0] == recent[1] && recent[1] == recent[2] {
        return "stable";
    }
    "unknown"
}

fn median_bootstrap(values: &[f64], iterations: usize, seed: i64) -> Option<(f64, f64)> {
    if values.len() < 2 {
        return None;
    }
    let mut rng = XorShift32::new(seed);
    let mut samples = Vec::with_capacity(iterations);
    for _ in 0..iterations {
        let draw: Vec<f64> = (0..values.len())
            .map(|_| values[rng.next_index(values.len())])
            .collect();
        if let Some(value) = median(&draw) {
            samples.push(value);
        }
    }
    if samples.len() < iterations / 2 {
        return None;
    }
    samples.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    Some((quantile(&samples, 0.025), quantile(&samples, 0.975)))
}

fn double_rating_summary(verified: &[&EvidenceRow]) -> (usize, Option<f64>, Option<f64>) {
    let mut by_task: BTreeMap<String, Vec<&EvidenceRow>> = BTreeMap::new();
    for row in verified {
        if let (Some(task_id), Some(_value)) = (row.task_id.as_deref(), row.value) {
            by_task.entry(task_id.to_string()).or_default().push(row);
        }
    }
    let mut tasks = 0_usize;
    let mut agreements = 0_usize;
    let mut differences = Vec::new();
    for rows in by_task.values() {
        if rows.len() < 2 {
            continue;
        }
        let distinct_facts = rows
            .iter()
            .map(|row| {
                row.fact_key
                    .clone()
                    .unwrap_or_else(|| format!("{}:{}", row.source, row.evidence_id))
            })
            .collect::<std::collections::BTreeSet<_>>();
        if distinct_facts.len() < 2 {
            continue;
        }
        let a = rows[0].value.unwrap_or_default();
        let b = rows[1].value.unwrap_or_default();
        tasks += 1;
        if (a - b).abs() < f64::EPSILON {
            agreements += 1;
        }
        differences.push((a - b).abs());
    }
    if tasks == 0 {
        return (0, None, None);
    }
    Some((
        tasks,
        Some(agreements as f64 / tasks as f64),
        Some(differences.iter().sum::<f64>() / differences.len() as f64),
    ))
    .map(|value| (value.0, value.1, value.2))
    .unwrap()
}

fn ability_json(result: &AbilityResult) -> Value {
    json!({
        "abilityCode": result.ability_code,
        "title": result.title,
        "seriesKey": result.series_key,
        "level": result.level.map(finite_or_null),
        "median": result.median.map(finite_or_null),
        "trend": result.trend,
        "status": result.status,
        "evidenceCount": result.evidence_count,
        "provisionalCount": result.provisional_count,
        "assistedCount": result.assisted_count,
        "mixedVersionCount": result.mixed_version_count,
        "dominantRubricVersion": result.dominant_rubric_version,
        "comparison": result.comparison,
        "independentTaskCount": result.independent_task_count,
        "stale": result.stale,
        "calibrated": false,
        "theta": Value::Null,
        "populationPercentile": Value::Null,
        "note": "有审核状态的行为证据，不是潜在能力分；缺失证据不等于 0 级；AI 辅助贡献与独立表现分开记录。",
        "scale": {
            "scaleVersion": "behavior_ordinal_0_4",
            "calibrationStatus": "uncalibrated",
            "interval95": result.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)]))
        },
        "researchEstimate": {
            "theta": Value::Null,
            "standardError": Value::Null,
            "populationPercentile": Value::Null,
            "calibrationStatus": "uncalibrated",
            "interval95": result.interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
            "reason": "NO_CALIBRATED_ITEMS"
        },
        "ratingConsistency": {
            "doubleRatedTasks": result.double_rated_tasks,
            "exactAgreementRate": result.agreement_rate.map(finite_or_null),
            "meanAbsoluteDifference": result.mean_abs_rating_difference.map(finite_or_null)
        },
        "reasons": result.reasons,
        "diagnostics": result.diagnostics
    })
}

#[allow(dead_code)]
fn map_optional<T>(value: Option<T>) -> Value
where
    T: Into<Value>,
{
    value.map_or(Value::Null, Into::into)
}

#[allow(dead_code)]
fn object_or_invalid(value: &Value, context: &str) -> Result<Map<String, Value>, ModelError> {
    require_object(value, context)
        .cloned()
        .map_err(|message| invalid("INVALID_INPUT", message))
}

#[allow(dead_code)]
fn insufficient_measurement(reason: &str) -> ModelError {
    insufficient("NO_COMPARABLE_EVIDENCE", reason)
}