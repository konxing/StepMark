use serde_json::{json, Map, Value};

use crate::models::common::{finite_or_null, insufficient, invalid, DAY_MS};
use crate::protocol::{
    canonical_hash, optional_bool, optional_f64, reject_unknown_fields, require_array,
    require_bool, require_f64, require_i64, require_object, require_string, CommonPayload,
    ModelError, Status,
};
use crate::result::Outcome;
use crate::stats::{block_bootstrap, mean};

const MODEL_VERSION: &str = "intervention-rule-0.1.0";
const POLICY_VERSION: &str = "intervention-policy-2026-12";
const DEFAULT_WINDOW_DAYS: i64 = 7;

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "decide" => decide(payload),
        "score" => score(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "intervention rule supports decide and score",
        )),
    }
}

#[derive(Debug, Clone, Copy)]
struct CandidateSpec {
    id: &'static str,
    progress: f64,
    burden: f64,
    risk: f64,
    required: &'static [&'static str],
    duration_days: i64,
    evidence_keys: &'static [&'static str],
}

const CATALOG: [CandidateSpec; 7] = [
    CandidateSpec {
        id: "task_decomposition",
        progress: 0.55,
        burden: 25.0,
        risk: 5.0,
        required: &["task_size"],
        duration_days: 7,
        evidence_keys: &["goal", "obstacle.task_size"],
    },
    CandidateSpec {
        id: "difficulty_adjustment",
        progress: 0.5,
        burden: 15.0,
        risk: 8.0,
        required: &["difficulty", "energy"],
        duration_days: 5,
        evidence_keys: &["goal", "obstacle.difficulty"],
    },
    CandidateSpec {
        id: "cue",
        progress: 0.45,
        burden: 10.0,
        risk: 3.0,
        required: &["cue", "time"],
        duration_days: 7,
        evidence_keys: &["goal", "obstacle.cue"],
    },
    CandidateSpec {
        id: "feedback",
        progress: 0.4,
        burden: 8.0,
        risk: 4.0,
        required: &["feedback"],
        duration_days: 5,
        evidence_keys: &["goal", "obstacle.feedback"],
    },
    CandidateSpec {
        id: "rest",
        progress: 0.35,
        burden: 3.0,
        risk: 2.0,
        required: &["energy", "sensitive"],
        duration_days: 3,
        evidence_keys: &["goal", "obstacle.energy"],
    },
    CandidateSpec {
        id: "replanning",
        progress: 0.5,
        burden: 20.0,
        risk: 10.0,
        required: &["schedule"],
        duration_days: 7,
        evidence_keys: &["goal", "obstacle.schedule"],
    },
    CandidateSpec {
        id: "no_action",
        progress: 0.0,
        burden: 0.0,
        risk: 0.0,
        required: &[],
        duration_days: 0,
        evidence_keys: &[],
    },
];

#[derive(Debug, Clone)]
struct Obstacle {
    key: String,
    kind: String,
    source: String,
    evidence_refs: Vec<String>,
    severity: f64,
}

#[derive(Debug, Clone)]
struct HistoryFeedback {
    feedback_id: String,
    candidate_id: String,
    value: f64,
    available_at_ms: i64,
}

#[derive(Debug, Clone)]
struct UtilityConfig {
    progress_weight: f64,
    burden_weight: f64,
    risk_weight: f64,
    history_prior_strength: f64,
    prior_progress_sd: f64,
    minimum_net: f64,
}

impl Default for UtilityConfig {
    fn default() -> Self {
        Self {
            progress_weight: 100.0,
            burden_weight: 1.0,
            risk_weight: 1.0,
            history_prior_strength: 2.0,
            prior_progress_sd: 0.25,
            minimum_net: 0.0,
        }
    }
}

#[derive(Debug, Clone)]
struct CandidateStats {
    n: usize,
    observed_mean: Option<f64>,
    expected: f64,
    sd: f64,
    basis: &'static str,
}

fn spec(candidate_id: &str) -> Option<&'static CandidateSpec> {
    CATALOG.iter().find(|candidate| candidate.id == candidate_id)
}

fn parse_obstacle(value: &Value, context: &str) -> Result<Obstacle, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &["obstacleKey", "kind", "source", "evidenceRefs", "severity"],
        context,
    )?;
    let key = require_string(map, "obstacleKey", context)?;
    let kind = require_string(map, "kind", context)?;
    if !matches!(
        kind.as_str(),
        "time" | "energy" | "cue" | "task_size" | "difficulty" | "feedback" | "schedule" | "sensitive"
    ) {
        return Err(format!("{context}.kind is not a supported obstacle kind"));
    }
    let source = require_string(map, "source", context)?;
    if !matches!(source.as_str(), "self_report" | "task_verified" | "observer_rating") {
        return Err(format!("{context}.source is not supported"));
    }
    let refs_raw = require_array(
        map.get("evidenceRefs")
            .ok_or_else(|| format!("{context}.evidenceRefs is required"))?,
        &format!("{context}.evidenceRefs"),
    )?;
    let mut evidence_refs = Vec::new();
    for item in refs_raw {
        let reference = item
            .as_str()
            .ok_or_else(|| format!("{context}.evidenceRefs must be strings"))?;
        if reference.is_empty() {
            return Err(format!("{context}.evidenceRefs must not be empty"));
        }
        evidence_refs.push(reference.to_string());
    }
    if evidence_refs.is_empty() {
        return Err(format!("{context}.evidenceRefs must not be empty"));
    }
    let severity = optional_f64(map, "severity", context)?.unwrap_or(0.5);
    if !(0.0..=1.0).contains(&severity) {
        return Err(format!("{context}.severity must be within 0-1"));
    }
    Ok(Obstacle {
        key,
        kind,
        source,
        evidence_refs,
        severity,
    })
}

fn parse_history(value: &Value, context: &str) -> Result<HistoryFeedback, String> {
    let map = require_object(value, context)?;
    reject_unknown_fields(
        map,
        &[
            "feedbackId",
            "candidateId",
            "ownerKey",
            "goalVersion",
            "closed",
            "independent",
            "availableAtMs",
            "value",
            "burden",
            "source",
        ],
        context,
    )?;
    let feedback_id = require_string(map, "feedbackId", context)?;
    let candidate_id = require_string(map, "candidateId", context)?;
    if spec(&candidate_id).is_none() {
        return Err(format!("{context}.candidateId is not a known candidate"));
    }
    let _owner = require_string(map, "ownerKey", context)?;
    let _goal_version = require_string(map, "goalVersion", context)?;
    if !require_bool(map, "closed", context)? || !require_bool(map, "independent", context)? {
        return Err(format!(
            "{context} must be a closed independent feedback record"
        ));
    }
    let available_at_ms = require_i64(map, "availableAtMs", context)?;
    if available_at_ms < 0 {
        return Err(format!("{context}.availableAtMs must be non-negative"));
    }
    let value = require_f64(map, "value", context)?;
    if !(-1.0..=1.0).contains(&value) {
        return Err(format!("{context}.value must be within -1-1"));
    }
    let _burden = optional_f64(map, "burden", context)?;
    let source = require_string(map, "source", context)?;
    if !matches!(source.as_str(), "self_report" | "objective_task") {
        return Err(format!("{context}.source is not supported"));
    }
    Ok(HistoryFeedback {
        feedback_id,
        candidate_id,
        value,
        available_at_ms,
    })
}

fn parse_utility(map: &Map<String, Value>) -> Result<UtilityConfig, String> {
    let Some(raw) = map.get("utility") else {
        return Ok(UtilityConfig::default());
    };
    if raw.is_null() {
        return Ok(UtilityConfig::default());
    }
    let utility = require_object(raw, "utility")?;
    reject_unknown_fields(
        utility,
        &[
            "progressWeight",
            "burdenWeight",
            "riskWeight",
            "historyPriorStrength",
            "priorProgressSd",
            "minimumNetUtility",
        ],
        "utility",
    )?;
    let mut config = UtilityConfig::default();
    if let Some(value) = optional_f64(utility, "progressWeight", "utility")? {
        if !(0.0..=100.0).contains(&value) {
            return Err("utility.progressWeight must be within 0-100".to_string());
        }
        config.progress_weight = value;
    }
    if let Some(value) = optional_f64(utility, "burdenWeight", "utility")? {
        if !(0.0..=100.0).contains(&value) {
            return Err("utility.burdenWeight must be within 0-100".to_string());
        }
        config.burden_weight = value;
    }
    if let Some(value) = optional_f64(utility, "riskWeight", "utility")? {
        if !(0.0..=100.0).contains(&value) {
            return Err("utility.riskWeight must be within 0-100".to_string());
        }
        config.risk_weight = value;
    }
    if let Some(value) = optional_f64(utility, "historyPriorStrength", "utility")? {
        if !(0.0..=20.0).contains(&value) {
            return Err("utility.historyPriorStrength must be within 0-20".to_string());
        }
        config.history_prior_strength = value;
    }
    if let Some(value) = optional_f64(utility, "priorProgressSd", "utility")? {
        if !(0.01..=1.0).contains(&value) {
            return Err("utility.priorProgressSd must be within 0.01-1".to_string());
        }
        config.prior_progress_sd = value;
    }
    if let Some(value) = optional_f64(utility, "minimumNetUtility", "utility")? {
        if !(-100.0..=100.0).contains(&value) {
            return Err("utility.minimumNetUtility must be within -100-100".to_string());
        }
        config.minimum_net = value;
    }
    Ok(config)
}

fn candidate_stats(
    candidate: &CandidateSpec,
    history: &[HistoryFeedback],
    config: &UtilityConfig,
) -> CandidateStats {
    let values: Vec<f64> = history
        .iter()
        .filter(|row| row.candidate_id == candidate.id)
        .map(|row| row.value)
        .collect();
    let n = values.len();
    let observed_mean = if n == 0 { None } else { Some(mean(&values)) };
    let n0 = config.history_prior_strength;
    let prior = candidate.progress;
    let expected = (n0 * prior + values.iter().sum::<f64>()) / (n0 + n as f64);
    let prior_var = config.prior_progress_sd * config.prior_progress_sd;
    let residual: f64 = if n == 0 {
        0.0
    } else {
        values
            .iter()
            .map(|value| (value - expected).powi(2))
            .sum::<f64>()
    };
    let sd = ((n0 * prior_var + residual) / (n0 + n as f64)).sqrt();
    CandidateStats {
        n,
        observed_mean,
        expected,
        sd,
        basis: if n == 0 { "rule_prior" } else { "history_shrunk" },
    }
}

fn utility(
    candidate: &CandidateSpec,
    stats: &CandidateStats,
    config: &UtilityConfig,
) -> f64 {
    config.progress_weight * stats.expected - config.burden_weight * candidate.burden
        - config.risk_weight * candidate.risk
}

fn no_action(reason: &str, extra: Value) -> Value {
    let mut output = json!({
        "decision": "no_action",
        "reasonCode": reason,
        "selectedCandidateId": Value::Null,
        "candidates": [],
        "adoptionAllowed": false,
        "modelVersion": MODEL_VERSION
    });
    if let (Some(target), Some(extra)) = (output.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            target.insert(key.clone(), value.clone());
        }
    }
    output
}

fn decide(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "ownerKey",
            "goal",
            "state",
            "obstacles",
            "strategyWhitelist",
            "history",
            "utility",
            "decisionWindowDays",
            "evidenceStatus",
        ],
    )?;
    let owner_key = require_string(map, "ownerKey", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let goal = require_object(
        map.get("goal")
            .ok_or_else(|| invalid("INVALID_INPUT", "goal is required"))?,
        "goal",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    reject_unknown_fields(
        goal,
        &["goalRef", "goalVersion", "approved", "revoked", "approvedAtMs", "scope"],
        "goal",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let goal_ref = require_string(goal, "goalRef", "goal")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let goal_version = require_string(goal, "goalVersion", "goal")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let approved = require_bool(goal, "approved", "goal")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let revoked = require_bool(goal, "revoked", "goal")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let approved_at_ms = require_i64(goal, "approvedAtMs", "goal")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if approved_at_ms < 0 {
        return Err(invalid("INVALID_INPUT", "goal.approvedAtMs must be non-negative"));
    }
    let scope_raw = require_array(
        goal.get("scope")
            .ok_or_else(|| invalid("INVALID_INPUT", "goal.scope is required"))?,
        "goal.scope",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let scope: Vec<String> = scope_raw
        .iter()
        .map(|item| {
            item.as_str()
                .map(|value| value.to_string())
                .ok_or_else(|| invalid("INVALID_INPUT", "goal.scope must be strings"))
        })
        .collect::<Result<_, _>>()?;
    let state = require_object(
        map.get("state")
            .ok_or_else(|| invalid("INVALID_INPUT", "state is required"))?,
        "state",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    reject_unknown_fields(
        state,
        &[
            "phase",
            "cooldownUntilMs",
            "burdenPreference",
            "maxBurden",
            "sensitiveConsent",
            "refusedCandidateIds",
        ],
        "state",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let phase = require_string(state, "phase", "state")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if !matches!(phase.as_str(), "active" | "paused" | "refused" | "cooldown") {
        return Err(invalid("INVALID_INPUT", "state.phase is not supported"));
    }
    let cooldown_until_ms = crate::protocol::optional_i64(state, "cooldownUntilMs", "state")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    let burden_preference = crate::protocol::optional_string(state, "burdenPreference", "state")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or_else(|| "medium".to_string());
    if !matches!(burden_preference.as_str(), "low" | "medium" | "high") {
        return Err(invalid(
            "INVALID_INPUT",
            "state.burdenPreference must be low, medium or high",
        ));
    }
    let default_max_burden = match burden_preference.as_str() {
        "low" => 20.0,
        "high" => 70.0,
        _ => 40.0,
    };
    let max_burden = optional_f64(state, "maxBurden", "state")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(default_max_burden);
    if !(0.0..=100.0).contains(&max_burden) {
        return Err(invalid("INVALID_INPUT", "state.maxBurden must be within 0-100"));
    }
    let sensitive_consent = optional_bool(state, "sensitiveConsent", "state")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(false);
    let refused_raw = match state.get("refusedCandidateIds") {
        None | Some(Value::Null) => Vec::new(),
        Some(value) => require_array(value, "state.refusedCandidateIds")
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .clone(),
    };
    let mut refused_candidates = Vec::new();
    for item in refused_raw {
        let candidate_id = item
            .as_str()
            .ok_or_else(|| invalid("INVALID_INPUT", "refusedCandidateIds must be strings"))?;
        if spec(candidate_id).is_none() {
            return Err(invalid(
                "UNKNOWN_CANDIDATE",
                format!("refused candidate {candidate_id} is not in the catalog"),
            ));
        }
        refused_candidates.push(candidate_id.to_string());
    }
    let obstacles_raw = require_array(
        map.get("obstacles")
            .ok_or_else(|| invalid("INVALID_INPUT", "obstacles is required"))?,
        "obstacles",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut obstacles = Vec::with_capacity(obstacles_raw.len());
    let mut obstacle_keys = std::collections::BTreeSet::new();
    for (index, raw) in obstacles_raw.iter().enumerate() {
        let obstacle = parse_obstacle(raw, &format!("obstacles[{index}]"))
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !obstacle_keys.insert(obstacle.key.clone()) {
            return Err(invalid(
                "DUPLICATE_OBSTACLE",
                format!("obstacleKey {} appears more than once", obstacle.key),
            ));
        }
        obstacles.push(obstacle);
    }
    let whitelist_raw = require_array(
        map.get("strategyWhitelist")
            .ok_or_else(|| invalid("INVALID_INPUT", "strategyWhitelist is required"))?,
        "strategyWhitelist",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut whitelist = Vec::new();
    for item in whitelist_raw {
        let candidate_id = item
            .as_str()
            .ok_or_else(|| invalid("INVALID_INPUT", "strategyWhitelist must be strings"))?;
        if spec(candidate_id).is_none() {
            return Err(invalid(
                "UNKNOWN_STRATEGY",
                format!("strategy {candidate_id} is not in the catalog"),
            ));
        }
        whitelist.push(candidate_id.to_string());
    }
    let history_raw = require_array(
        map.get("history")
            .ok_or_else(|| invalid("INVALID_INPUT", "history is required"))?,
        "history",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut history = Vec::new();
    let mut history_ids = std::collections::BTreeSet::new();
    let mut history_counters = [0_usize; 3];
    for (index, raw) in history_raw.iter().enumerate() {
        let row = parse_history(raw, &format!("history[{index}]"))
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !history_ids.insert(row.feedback_id.clone()) {
            return Err(invalid(
                "DUPLICATE_FEEDBACK",
                format!("feedbackId {} appears more than once", row.feedback_id),
            ));
        }
        let record_map = raw.as_object().expect("parsed above");
        if record_map
            .get("ownerKey")
            .and_then(Value::as_str)
            .is_some_and(|value| value != owner_key)
        {
            history_counters[0] += 1;
            continue;
        }
        if record_map
            .get("goalVersion")
            .and_then(Value::as_str)
            .is_some_and(|value| value != goal_version)
        {
            history_counters[1] += 1;
            continue;
        }
        if row.available_at_ms > payload.as_of_ms {
            history_counters[2] += 1;
            continue;
        }
        history.push(row);
    }
    let config = parse_utility(map).map_err(|message| invalid("INVALID_INPUT", message))?;
    let window_days = match map.get("decisionWindowDays") {
        None | Some(Value::Null) => DEFAULT_WINDOW_DAYS,
        Some(_) => require_i64(map, "decisionWindowDays", "input")
            .map_err(|message| invalid("INVALID_INPUT", message))?,
    }
    .clamp(1, 30);
    let evidence_status = crate::protocol::optional_string(map, "evidenceStatus", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or_else(|| "sufficient".to_string());
    if !matches!(
        evidence_status.as_str(),
        "sufficient" | "insufficient" | "conflicting"
    ) {
        return Err(invalid("INVALID_INPUT", "evidenceStatus is not supported"));
    }
    let history_present = !history.is_empty();
    let policy = json!({
        "model": "intervention-rule-v1",
        "catalog": CATALOG.iter().map(|candidate| json!({
            "candidateId": candidate.id,
            "rulePriorProgress": candidate.progress,
            "burden": candidate.burden,
            "risk": candidate.risk,
            "requiredObstacleKinds": candidate.required,
            "durationDays": candidate.duration_days,
            "evidenceKeys": candidate.evidence_keys
        })).collect::<Vec<_>>(),
        "utility": {
            "progressWeight": config.progress_weight,
            "burdenWeight": config.burden_weight,
            "riskWeight": config.risk_weight,
            "historyPriorStrength": config.history_prior_strength,
            "priorProgressSd": config.prior_progress_sd,
            "minimumNetUtility": config.minimum_net
        },
        "windowDays": window_days,
        "policyVersion": POLICY_VERSION
    });
    let policy_hash = canonical_hash(&policy);

    let mut gate = None;
    if !approved || revoked {
        gate = Some("GOAL_NOT_APPROVED");
    } else if scope.iter().all(|entry| entry != "habit") {
        gate = Some("GOAL_SCOPE_MISMATCH");
    } else if phase == "paused" {
        gate = Some("USER_PAUSED");
    } else if phase == "refused" {
        gate = Some("USER_REFUSED");
    } else if phase == "cooldown"
        || cooldown_until_ms.is_some_and(|until| until > payload.as_of_ms)
    {
        gate = Some("COOLDOWN_ACTIVE");
    } else if evidence_status == "insufficient" {
        gate = Some("INSUFFICIENT_EVIDENCE");
    } else if evidence_status == "conflicting" {
        gate = Some("CONFLICTING_EVIDENCE");
    } else if obstacles
        .iter()
        .any(|obstacle| obstacle.kind == "sensitive")
        && !sensitive_consent
    {
        gate = Some("SENSITIVE_NOT_CONSENTED");
    }
    if let Some(reason) = gate {
        let output = no_action(
            reason,
            json!({
                "policy": policy,
                "policyHash": policy_hash,
                "modelVersion": MODEL_VERSION,
                "historyCounters": {
                    "rowsOtherOwner": history_counters[0],
                    "rowsOtherGoal": history_counters[1],
                    "rowsFutureExcluded": history_counters[2]
                }
            }),
        );
        return Ok(Outcome::new(
            Status::Ok,
            output,
            json!({"decision": "no_action"}),
            json!({"gate": reason}),
        )
        .with_reasons(vec![reason.to_string()]));
    }

    let mut evaluations = Vec::new();
    let mut eligible: Vec<(&'static CandidateSpec, f64)> = Vec::new();
    for candidate in CATALOG.iter() {
        if candidate.id == "no_action" {
            evaluations.push(json!({
                "candidateId": candidate.id,
                "status": "AVAILABLE",
                "reasonCode": "NO_ACTION_ALWAYS_AVAILABLE",
                "rulePriorProgress": candidate.progress,
                "observedMeanProgress": Value::Null,
                "expectedProgress": Value::Null,
                "uncertaintySd": Value::Null,
                "utilityBasis": "rule_prior",
                "burden": candidate.burden,
                "risk": candidate.risk,
                "netUtility": Value::Null,
                "matchedObstacles": [],
                "requiredObstacleKinds": candidate.required,
                "preconditions": [],
                "evidenceKeys": candidate.evidence_keys,
                "durationDays": candidate.duration_days
            }));
            continue;
        }
        let matched: Vec<&Obstacle> = obstacles
            .iter()
            .filter(|obstacle| candidate.required.contains(&obstacle.kind.as_str()))
            .collect();
        let stats = candidate_stats(candidate, &history, &config);
        let net = utility(candidate, &stats, &config);
        let mut status = "ELIGIBLE";
        let mut reason = "OK";
        if !whitelist.iter().any(|entry| entry == candidate.id) {
            status = "REJECTED";
            reason = "NOT_IN_STRATEGY_WHITELIST";
        } else if matched.is_empty() {
            status = "REJECTED";
            reason = "NO_MATCHING_OBSTACLE";
        } else if refused_candidates.iter().any(|entry| entry == candidate.id) {
            status = "REJECTED";
            reason = "USER_REFUSED_CANDIDATE";
        } else if candidate.burden > max_burden {
            status = "REJECTED";
            reason = "BURDEN_TOO_HIGH";
        } else if candidate.required.contains(&"sensitive") && !sensitive_consent {
            status = "REJECTED";
            reason = "SENSITIVE_NOT_CONSENTED";
        }
        if status == "ELIGIBLE" {
            eligible.push((candidate, net));
        }
        evaluations.push(json!({
            "candidateId": candidate.id,
            "status": status,
            "reasonCode": reason,
            "rulePriorProgress": candidate.progress,
            "observedMeanProgress": stats.observed_mean.map(finite_or_null),
            "expectedProgress": if history_present { Some(finite_or_null(stats.expected)) } else { None },
            "uncertaintySd": if history_present { Some(finite_or_null(stats.sd)) } else { None },
            "utilityBasis": if history_present { stats.basis } else { "rule_prior" },
            "burden": candidate.burden,
            "risk": candidate.risk,
            "netUtility": if history_present { Some(finite_or_null(net)) } else { None },
            "matchedObstacles": matched.iter().map(|obstacle| json!({
                "obstacleKey": obstacle.key,
                "kind": obstacle.kind,
                "source": obstacle.source,
                "severity": obstacle.severity,
                "evidenceRefs": obstacle.evidence_refs
            })).collect::<Vec<_>>(),
            "requiredObstacleKinds": candidate.required,
            "preconditions": ["goal approved", "strategy whitelisted", "burden within preference"],
            "evidenceKeys": candidate.evidence_keys,
            "durationDays": candidate.duration_days
        }));
    }
    let selected = if history_present {
        eligible
            .iter()
            .filter(|(_, net)| *net > config.minimum_net)
            .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
            .map(|(candidate, _)| *candidate)
    } else {
        eligible.first().map(|(candidate, _)| *candidate)
    };
    let window_start_ms = payload.as_of_ms;
    let window_end_ms = payload.as_of_ms + window_days * DAY_MS;
    let Some(selected_spec) = selected else {
        let reason = if history_present {
            "NO_POSITIVE_NET_UTILITY"
        } else {
            "NO_ELIGIBLE_RULE_CANDIDATE"
        };
        let output = no_action(
            reason,
            json!({
                "policy": policy,
                "policyHash": policy_hash,
                "candidates": evaluations,
                "selectionBasis": if history_present { "history_shrunk" } else { "rule_only" },
                "windowStartMs": window_start_ms,
                "windowEndMs": window_end_ms,
                "modelVersion": MODEL_VERSION,
                "historyCounters": {
                    "rowsOtherOwner": history_counters[0],
                    "rowsOtherGoal": history_counters[1],
                    "rowsFutureExcluded": history_counters[2]
                },
                "limitations": [
                    "this is a rule-candidate layer, not a learned policy",
                    "no external message is sent and no goal or task is changed",
                    "refusal or missing feedback is not negative capability evidence"
                ]
            }),
        );
        return Ok(Outcome::new(
            Status::Ok,
            output,
            json!({"decision": "no_action"}),
            json!({"eligibleCandidates": eligible.len()}),
        )
        .with_reasons(vec![reason.to_string()]));
    };
    let selected_stats = candidate_stats(selected_spec, &history, &config);
    let selected_net = utility(selected_spec, &selected_stats, &config);
    let selection_basis = if !history_present {
        "rule_only"
    } else if selected_stats.n > 0 {
        "history_shrunk"
    } else {
        "rule_prior"
    };
    let decision_core = json!({
        "ownerKey": owner_key,
        "goalRef": goal_ref,
        "goalVersion": goal_version,
        "selectedCandidateId": selected_spec.id,
        "windowStartMs": window_start_ms,
        "windowEndMs": window_end_ms,
        "policyHash": policy_hash,
        "policyVersion": POLICY_VERSION
    });
    let decision_id = canonical_hash(&decision_core);
    let decision = json!({
        "decisionId": decision_id,
        "ownerKey": decision_core["ownerKey"],
        "goalRef": decision_core["goalRef"],
        "goalVersion": decision_core["goalVersion"],
        "selectedCandidateId": selected_spec.id,
        "windowStartMs": window_start_ms,
        "windowEndMs": window_end_ms,
        "policyHash": policy_hash,
        "policyVersion": POLICY_VERSION,
        "policy": policy,
        "expectedProgress": if history_present {
            finite_or_null(selected_stats.expected)
        } else {
            Value::Null
        },
        "expectedUtility": if history_present {
            finite_or_null(selected_net)
        } else {
            Value::Null
        },
        "selectionBasis": selection_basis,
        "rulePriorProgress": selected_spec.progress,
        "burden": selected_spec.burden,
        "risk": selected_spec.risk
    });
    let output = json!({
        "decision": "recommend",
        "selectedCandidateId": selected_spec.id,
        "reasonCode": if history_present {
            "POSITIVE_SHRUNK_UTILITY"
        } else {
            "RULE_ONLY_MATCH"
        },
        "selectionBasis": selection_basis,
        "decisionIdentity": decision,
        "candidates": evaluations,
        "stoppingRule": "stop when the user refuses, the goal changes, the window closes, or observed burden exceeds the preference",
        "windowStartMs": window_start_ms,
        "windowEndMs": window_end_ms,
        "adoptionAllowed": false,
        "modelVersion": MODEL_VERSION,
        "historyCounters": {
            "rowsOtherOwner": history_counters[0],
            "rowsOtherGoal": history_counters[1],
            "rowsFutureExcluded": history_counters[2]
        },
        "limitations": [
            "this is a rule-candidate layer, not a learned policy",
            "no external message is sent and no goal or task is changed",
            "the model never diagnoses and never treats engagement as the only reward",
            "observational feedback does not establish a causal effect"
        ]
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({
            "eligibleCandidates": eligible.len(),
            "historyPresent": history_present,
            "selectedUtility": if history_present { finite_or_null(selected_net) } else { Value::Null }
        }),
        json!({"policyHash": policy_hash, "selectionBasis": selection_basis}),
    ))
}

fn parse_decision(value: &Value) -> Result<(Map<String, Value>, String), ModelError> {
    let decision = require_object(value, "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    reject_unknown_fields(
        decision,
        &[
            "decisionId",
            "ownerKey",
            "goalRef",
            "goalVersion",
            "selectedCandidateId",
            "windowStartMs",
            "windowEndMs",
            "policyHash",
            "policyVersion",
            "policy",
            "expectedProgress",
            "expectedUtility",
            "selectionBasis",
            "rulePriorProgress",
            "burden",
            "risk",
        ],
        "decision",
    )
    .map_err(|message| invalid("INVALID_DECISION", message))?;
    let policy = require_object(
        decision
            .get("policy")
            .ok_or_else(|| invalid("INVALID_DECISION", "decision.policy is required"))?,
        "decision.policy",
    )
    .map_err(|message| invalid("INVALID_DECISION", message))?;
    if policy.get("model").and_then(Value::as_str) != Some("intervention-rule-v1") {
        return Err(invalid("INVALID_DECISION", "decision.policy.model is not supported"));
    }
    let policy_hash = canonical_hash(&Value::Object(policy.clone()));
    let supplied_hash = require_string(decision, "policyHash", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    if supplied_hash != policy_hash {
        return Err(invalid(
            "DECISION_HASH_MISMATCH",
            "decision.policyHash does not match the canonical policy",
        ));
    }
    let selected = require_string(decision, "selectedCandidateId", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    if spec(&selected).is_none() || selected == "no_action" {
        return Err(invalid(
            "INVALID_DECISION",
            "decision.selectedCandidateId is not an actionable catalog candidate",
        ));
    }
    let core = json!({
        "ownerKey": require_string(decision, "ownerKey", "decision").map_err(|message| invalid("INVALID_DECISION", message))?,
        "goalRef": require_string(decision, "goalRef", "decision").map_err(|message| invalid("INVALID_DECISION", message))?,
        "goalVersion": require_string(decision, "goalVersion", "decision").map_err(|message| invalid("INVALID_DECISION", message))?,
        "selectedCandidateId": selected,
        "windowStartMs": require_i64(decision, "windowStartMs", "decision").map_err(|message| invalid("INVALID_DECISION", message))?,
        "windowEndMs": require_i64(decision, "windowEndMs", "decision").map_err(|message| invalid("INVALID_DECISION", message))?,
        "policyHash": policy_hash,
        "policyVersion": require_string(decision, "policyVersion", "decision").map_err(|message| invalid("INVALID_DECISION", message))?
    });
    let recomputed = canonical_hash(&core);
    let supplied_id = require_string(decision, "decisionId", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    if supplied_id != recomputed {
        return Err(invalid(
            "DECISION_HASH_MISMATCH",
            "decision.decisionId does not match the canonical decision core",
        ));
    }
    Ok((decision.clone(), supplied_id))
}

fn score(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(map, &["decision", "feedback"])?;
    let (decision, decision_id) = parse_decision(
        map.get("decision")
            .ok_or_else(|| invalid("INVALID_INPUT", "decision is required"))?,
    )?;
    let owner_key = require_string(&decision, "ownerKey", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let goal_ref = require_string(&decision, "goalRef", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let selected_id = require_string(&decision, "selectedCandidateId", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let window_start = require_i64(&decision, "windowStartMs", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let window_end = require_i64(&decision, "windowEndMs", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let selected_spec = spec(&selected_id)
        .ok_or_else(|| invalid("INVALID_DECISION", "selected candidate is not in the catalog"))?;
    let expected_progress = optional_f64(&decision, "expectedProgress", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let policy = require_object(
        decision
            .get("policy")
            .ok_or_else(|| invalid("INVALID_DECISION", "decision.policy is required"))?,
        "decision.policy",
    )
    .map_err(|message| invalid("INVALID_DECISION", message))?;
    let utility = require_object(
        policy
            .get("utility")
            .ok_or_else(|| invalid("INVALID_DECISION", "policy.utility is required"))?,
        "policy.utility",
    )
    .map_err(|message| invalid("INVALID_DECISION", message))?;
    let progress_weight = require_f64(utility, "progressWeight", "policy.utility")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let burden_weight = require_f64(utility, "burdenWeight", "policy.utility")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let risk_weight = require_f64(utility, "riskWeight", "policy.utility")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let feedback_raw = require_array(
        map.get("feedback")
            .ok_or_else(|| invalid("INVALID_INPUT", "feedback is required"))?,
        "feedback",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut feedback_ids = std::collections::BTreeSet::new();
    let mut progress_values = Vec::new();
    let mut burden_values = Vec::new();
    let mut refusals = 0_usize;
    let mut closed_ids = Vec::new();
    for (index, raw) in feedback_raw.iter().enumerate() {
        let context = format!("feedback[{index}]");
        let row = require_object(raw, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(
            row,
            &[
                "feedbackId",
                "decisionId",
                "ownerKey",
                "candidateId",
                "kind",
                "value",
                "burden",
                "availableAtMs",
                "closed",
                "independent",
                "source",
                "refusal",
            ],
            &context,
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        let feedback_id = require_string(row, "feedbackId", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !feedback_ids.insert(feedback_id.clone()) {
            return Err(invalid(
                "DUPLICATE_FEEDBACK",
                format!("feedbackId {feedback_id} appears more than once"),
            ));
        }
        let row_decision = require_string(row, "decisionId", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if row_decision != decision_id {
            return Err(invalid(
                "DECISION_MISMATCH",
                "feedback refers to a different decision",
            ));
        }
        if require_string(row, "ownerKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            != owner_key
        {
            return Err(invalid("OWNER_MISMATCH", "feedback owner does not match the decision"));
        }
        if require_string(row, "candidateId", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            != selected_id
        {
            return Err(invalid(
                "CANDIDATE_MISMATCH",
                "feedback is only scored for the frozen selected candidate",
            ));
        }
        let available_at_ms = require_i64(row, "availableAtMs", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if available_at_ms < window_start || available_at_ms > window_end {
            return Err(invalid(
                "FEEDBACK_OUTSIDE_WINDOW",
                "feedback is outside the frozen evaluation window",
            ));
        }
        if available_at_ms > payload.as_of_ms {
            return Err(invalid(
                "FUTURE_FEEDBACK",
                "feedback was not available at asOfMs",
            ));
        }
        if !require_bool(row, "closed", &context).map_err(|message| invalid("INVALID_INPUT", message))?
            || !require_bool(row, "independent", &context)
                .map_err(|message| invalid("INVALID_INPUT", message))?
        {
            return Err(invalid(
                "UNCLOSED_FEEDBACK",
                "feedback must be closed and independent",
            ));
        }
        let source = require_string(row, "source", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !matches!(source.as_str(), "self_report" | "objective_task") {
            return Err(invalid("INVALID_FEEDBACK", "feedback source is not supported"));
        }
        let kind = crate::protocol::optional_string(row, "kind", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .unwrap_or_else(|| "progress".to_string());
        match kind.as_str() {
            "progress" => {
                let value = require_f64(row, "value", &context)
                    .map_err(|message| invalid("INVALID_FEEDBACK", message))?;
                if !(-1.0..=1.0).contains(&value) {
                    return Err(invalid(
                        "INVALID_FEEDBACK",
                        "progress value must be within -1-1",
                    ));
                }
                progress_values.push(value);
            }
            "burden" => {
                let value = require_f64(row, "burden", &context)
                    .map_err(|message| invalid("INVALID_FEEDBACK", message))?;
                if !(0.0..=100.0).contains(&value) {
                    return Err(invalid(
                        "INVALID_FEEDBACK",
                        "burden feedback must be within 0-100",
                    ));
                }
                burden_values.push(value);
            }
            "refusal" => {
                if !optional_bool(row, "refusal", &context)
                    .map_err(|message| invalid("INVALID_INPUT", message))?
                    .unwrap_or(true)
                {
                    return Err(invalid(
                        "INVALID_FEEDBACK",
                        "refusal feedback must be marked as a refusal",
                    ));
                }
                refusals += 1;
            }
            _ => {
                return Err(invalid(
                    "INVALID_FEEDBACK",
                    "feedback kind must be progress, burden or refusal",
                ))
            }
        }
        closed_ids.push(feedback_id);
    }
    if progress_values.is_empty() {
        return Err(insufficient(
            "NO_CLOSED_PROGRESS_FEEDBACK",
            "no closed independent progress feedback is available",
        ));
    }
    let n = progress_values.len();
    let progress_mean = mean(&progress_values);
    let burden_mean = if burden_values.is_empty() {
        None
    } else {
        Some(mean(&burden_values))
    };
    let observed_burden = burden_mean.unwrap_or(selected_spec.burden);
    let realized_utility = progress_weight * progress_mean
        - burden_weight * observed_burden
        - risk_weight * selected_spec.risk;
    let expected_utility = optional_f64(&decision, "expectedUtility", "decision")
        .map_err(|message| invalid("INVALID_DECISION", message))?;
    let interval = if progress_values.len() >= 8 {
        let utilities: Vec<f64> = progress_values
            .iter()
            .map(|value| {
                progress_weight * value
                    - burden_weight * observed_burden
                    - risk_weight * selected_spec.risk
            })
            .collect();
        block_bootstrap(
            &utilities,
            2,
            payload.budget.max_iterations.clamp(200, 1000),
            payload.seed,
        )
    } else {
        None
    };
    let mae = expected_progress
        .map(|expected| (progress_values.iter().map(|value| (value - expected).abs()).sum::<f64>()) / n as f64);
    let output = json!({
        "decisionId": decision_id,
        "goalRef": goal_ref,
        "candidateId": selected_id,
        "windowStartMs": window_start,
        "windowEndMs": window_end,
        "feedbackCount": n,
        "refusals": refusals,
        "meanProgress": finite_or_null(progress_mean),
        "expectedProgress": expected_progress.map(finite_or_null),
        "meanAbsoluteError": mae.map(finite_or_null),
        "meanBurden": burden_mean.map(finite_or_null),
        "realizedUtility": finite_or_null(realized_utility),
        "expectedUtility": expected_utility.map(finite_or_null),
        "utilityInterval95": interval.map(|(low, high)| json!([finite_or_null(low), finite_or_null(high)])),
        "causalClaim": false,
        "observationalNote": "closed feedback describes this candidate window; it does not identify a causal effect",
        "refusalPolicy": "a refusal is not counted as negative capability evidence",
        "feedbackIds": closed_ids
    });
    Ok(Outcome::new(
        Status::Ok,
        output,
        json!({
            "feedbackCount": n,
            "realizedUtility": finite_or_null(realized_utility)
        }),
        json!({"refusalsExcluded": refusals}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 86_400_000;

    fn payload(stage: &str, as_of: i64, input: Value) -> CommonPayload {
        CommonPayload::parse(&json!({
            "schemaVersion": 2,
            "jobKey": "intervention-test",
            "modelCode": "intervention-rule-v1",
            "mode": "intervention",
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

    fn obstacle(key: &str, kind: &str, severity: f64) -> Value {
        json!({
            "obstacleKey": key,
            "kind": kind,
            "source": "self_report",
            "evidenceRefs": [format!("evidence-{key}")],
            "severity": severity
        })
    }

    fn feedback(id: &str, candidate: &str, value: f64, available: i64) -> Value {
        json!({
            "feedbackId": id,
            "candidateId": candidate,
            "ownerKey": "owner-1",
            "goalVersion": "goal-v1",
            "closed": true,
            "independent": true,
            "availableAtMs": available,
            "value": value,
            "burden": 10,
            "source": "self_report"
        })
    }

    fn base_input(obstacles: Vec<Value>, history: Vec<Value>) -> Value {
        json!({
            "ownerKey": "owner-1",
            "goal": {
                "goalRef": "goal-reading",
                "goalVersion": "goal-v1",
                "approved": true,
                "revoked": false,
                "approvedAtMs": 0,
                "scope": ["habit"]
            },
            "state": {
                "phase": "active",
                "burdenPreference": "medium",
                "maxBurden": 40,
                "sensitiveConsent": false
            },
            "obstacles": obstacles,
            "strategyWhitelist": [
                "task_decomposition",
                "difficulty_adjustment",
                "cue",
                "feedback",
                "rest",
                "replanning"
            ],
            "history": history,
            "utility": {
                "progressWeight": 100,
                "burdenWeight": 1,
                "riskWeight": 1,
                "historyPriorStrength": 2,
                "priorProgressSd": 0.25,
                "minimumNetUtility": 0
            },
            "decisionWindowDays": 7,
            "evidenceStatus": "sufficient"
        })
    }

    #[test]
    fn rule_only_layer_returns_a_rule_candidate_without_learned_utility() {
        let input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
        let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
        assert_eq!(outcome.status, Status::Ok);
        assert_eq!(outcome.output["decision"], "recommend");
        assert_eq!(outcome.output["selectedCandidateId"], "task_decomposition");
        assert_eq!(outcome.output["selectionBasis"], "rule_only");
        let selected = outcome.output["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .find(|row| row["candidateId"] == "task_decomposition")
            .unwrap();
        assert!(selected["netUtility"].is_null());
        assert!(selected["expectedProgress"].is_null());
        assert_eq!(selected["utilityBasis"], "rule_prior");
    }

    #[test]
    fn paused_refused_and_cooldown_states_return_no_action() {
        for (phase, reason) in [
            ("paused", "USER_PAUSED"),
            ("refused", "USER_REFUSED"),
            ("cooldown", "COOLDOWN_ACTIVE"),
        ] {
            let mut input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
            input["state"]["phase"] = json!(phase);
            let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
            assert_eq!(outcome.output["decision"], "no_action");
            assert_eq!(outcome.output["reasonCode"], reason);
        }
        let mut input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
        input["state"]["cooldownUntilMs"] = json!(20 * DAY);
        let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
        assert_eq!(outcome.output["reasonCode"], "COOLDOWN_ACTIVE");
    }

    #[test]
    fn sensitive_obstacle_without_consent_returns_no_action() {
        let input = base_input(vec![obstacle("mood", "sensitive", 0.9)], Vec::new());
        let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
        assert_eq!(outcome.output["decision"], "no_action");
        assert_eq!(outcome.output["reasonCode"], "SENSITIVE_NOT_CONSENTED");
    }

    #[test]
    fn history_changes_the_selected_candidate_with_closed_feedback() {
        let history = vec![
            feedback("f1", "task_decomposition", 0.9, DAY),
            feedback("f2", "task_decomposition", 0.8, 2 * DAY),
            feedback("f3", "cue", 0.05, 3 * DAY),
        ];
        let input = base_input(
            vec![
                obstacle("size", "task_size", 0.8),
                obstacle("trigger", "cue", 0.5),
            ],
            history,
        );
        let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
        assert_eq!(outcome.output["decision"], "recommend");
        assert_eq!(outcome.output["selectedCandidateId"], "task_decomposition");
        assert_eq!(outcome.output["selectionBasis"], "history_shrunk");
        let utility = outcome.output["decisionIdentity"]["expectedUtility"]
            .as_f64()
            .unwrap();
        assert!(utility > 0.0);
    }

    #[test]
    fn burden_gate_rejects_expensive_candidates() {
        let mut input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
        input["state"]["maxBurden"] = json!(5);
        let outcome = decide(&payload("decide", 10 * DAY, input)).unwrap();
        assert_eq!(outcome.output["decision"], "no_action");
        assert_eq!(outcome.output["reasonCode"], "NO_ELIGIBLE_RULE_CANDIDATE");
    }

    #[test]
    fn score_uses_only_closed_feedback_inside_the_frozen_window() {
        let input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
        let decided = decide(&payload("decide", 10 * DAY, input)).unwrap();
        let decision = decided.output["decisionIdentity"].clone();
        let decision_id = decision["decisionId"].as_str().unwrap().to_string();
        let feedback = json!([
            {
                "feedbackId": "s1",
                "decisionId": decision_id,
                "ownerKey": "owner-1",
                "candidateId": "task_decomposition",
                "kind": "progress",
                "value": 0.5,
                "availableAtMs": 11 * DAY,
                "closed": true,
                "independent": true,
                "source": "self_report"
            },
            {
                "feedbackId": "s2",
                "decisionId": decision_id,
                "ownerKey": "owner-1",
                "candidateId": "task_decomposition",
                "kind": "progress",
                "value": 0.7,
                "availableAtMs": 12 * DAY,
                "closed": true,
                "independent": true,
                "source": "self_report"
            },
            {
                "feedbackId": "s3",
                "decisionId": decision_id,
                "ownerKey": "owner-1",
                "candidateId": "task_decomposition",
                "kind": "refusal",
                "availableAtMs": 12 * DAY,
                "closed": true,
                "independent": true,
                "source": "self_report",
                "refusal": true
            }
        ]);
        let outcome = score(&payload(
            "score",
            20 * DAY,
            json!({"decision": decision, "feedback": feedback}),
        ))
        .unwrap();
        assert_eq!(outcome.status, Status::Ok);
        assert_eq!(outcome.output["feedbackCount"], 2);
        assert_eq!(outcome.output["refusals"], 1);
        assert!((outcome.output["meanProgress"].as_f64().unwrap() - 0.6).abs() < 1e-12);
        assert_eq!(outcome.output["causalClaim"], false);
    }

    #[test]
    fn tampered_decision_or_future_feedback_fails_closed() {
        let input = base_input(vec![obstacle("size", "task_size", 0.8)], Vec::new());
        let decided = decide(&payload("decide", 10 * DAY, input)).unwrap();
        let mut decision = decided.output["decisionIdentity"].clone();
        decision["selectedCandidateId"] = json!("cue");
        let feedback = json!([{
            "feedbackId": "s1",
            "decisionId": decision["decisionId"],
            "ownerKey": "owner-1",
            "candidateId": "cue",
            "kind": "progress",
            "value": 0.5,
            "availableAtMs": 11 * DAY,
            "closed": true,
            "independent": true,
            "source": "self_report"
        }]);
        let error = score(&payload(
            "score",
            20 * DAY,
            json!({"decision": decision, "feedback": feedback}),
        ))
        .unwrap_err();
        assert_eq!(error.reason_codes[0], "DECISION_HASH_MISMATCH");

        let decision = decided.output["decisionIdentity"].clone();
        let decision_id = decision["decisionId"].as_str().unwrap().to_string();
        let feedback = json!([{
            "feedbackId": "s1",
            "decisionId": decision_id,
            "ownerKey": "owner-1",
            "candidateId": "task_decomposition",
            "kind": "progress",
            "value": 0.5,
            "availableAtMs": 25 * DAY,
            "closed": true,
            "independent": true,
            "source": "self_report"
        }]);
        let error = score(&payload(
            "score",
            20 * DAY,
            json!({"decision": decision, "feedback": feedback}),
        ))
        .unwrap_err();
        assert_eq!(error.reason_codes[0], "FEEDBACK_OUTSIDE_WINDOW");
    }
}