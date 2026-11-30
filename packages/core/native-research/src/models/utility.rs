use std::collections::{BTreeSet, HashMap};

use serde_json::{json, Value};

use crate::models::common::{finite_or_null, insufficient, invalid};
use crate::protocol::{
    optional_bool, optional_f64, reject_unknown_fields, require_array,
    require_f64, require_object, require_string, CommonPayload, ModelError, Status,
};
use crate::result::Outcome;

const DEFAULT_TOLERANCE: f64 = 1e-6;

pub fn run(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    match payload.stage.as_str() {
        "decide" => decide(payload),
        "score" => score_extraction(payload),
        _ => Err(invalid(
            "UNSUPPORTED_STAGE",
            "utility supports decide and score",
        )),
    }
}

#[derive(Debug, Clone)]
struct StateProbability {
    state_key: String,
    posterior: f64,
}

#[derive(Debug, Clone)]
struct Question {
    question_key: String,
    answer_keys: Vec<String>,
    probabilities: HashMap<String, Vec<f64>>,
    burden: f64,
    privacy_cost: f64,
    consent: bool,
    cooldown_active: bool,
}

fn entropy(probabilities: &[f64]) -> f64 {
    -probabilities
        .iter()
        .filter(|value| **value > 0.0)
        .map(|value| value * value.ln())
        .sum::<f64>()
}

fn parse_states(value: &Value, tolerance: f64) -> Result<Vec<StateProbability>, ModelError> {
    let array = require_array(value, "states")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if array.len() < 2 {
        return Err(invalid("INVALID_POSTERIOR", "at least two states are required"));
    }
    let mut states = Vec::with_capacity(array.len());
    let mut seen = BTreeSet::new();
    for (index, item) in array.iter().enumerate() {
        let context = format!("states[{index}]");
        let map = require_object(item, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(map, &["stateKey", "posterior"], &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let state_key = require_string(map, "stateKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !seen.insert(state_key.clone()) {
            return Err(invalid(
                "DUPLICATE_STATE",
                format!("stateKey {state_key} appears more than once"),
            ));
        }
        let posterior = require_f64(map, "posterior", &context)
            .map_err(|message| invalid("INVALID_POSTERIOR", message))?;
        if !(0.0..=1.0).contains(&posterior) {
            return Err(invalid("INVALID_POSTERIOR", "posterior must be within 0-1"));
        }
        states.push(StateProbability {
            state_key,
            posterior,
        });
    }
    let total: f64 = states.iter().map(|state| state.posterior).sum();
    if (total - 1.0).abs() > tolerance {
        return Err(invalid(
            "INVALID_POSTERIOR",
            "state posteriors must sum to 1",
        ));
    }
    Ok(states)
}

fn parse_questions(
    value: &Value,
    states: &[StateProbability],
    tolerance: f64,
) -> Result<Vec<Question>, ModelError> {
    let array = require_array(value, "questions")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    if array.is_empty() {
        return Err(invalid("INVALID_INPUT", "questions must not be empty"));
    }
    let state_keys: BTreeSet<&str> = states.iter().map(|state| state.state_key.as_str()).collect();
    let mut questions = Vec::with_capacity(array.len());
    let mut seen = BTreeSet::new();
    for (index, item) in array.iter().enumerate() {
        let context = format!("questions[{index}]");
        let map = require_object(item, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(
            map,
            &[
                "questionKey",
                "answerKeys",
                "answerProbabilities",
                "burden",
                "privacyCost",
                "consent",
                "cooldownActive",
            ],
            &context,
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        let question_key = require_string(map, "questionKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !seen.insert(question_key.clone()) {
            return Err(invalid(
                "DUPLICATE_QUESTION",
                format!("questionKey {question_key} appears more than once"),
            ));
        }
        let answer_keys_raw = require_array(
            map.get("answerKeys")
                .ok_or_else(|| invalid("INVALID_INPUT", "answerKeys is required"))?,
            "answerKeys",
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        if answer_keys_raw.len() < 2 || answer_keys_raw.len() > 8 {
            return Err(invalid(
                "INVALID_QUESTION",
                "each question needs 2-8 answer categories",
            ));
        }
        let mut answer_keys = Vec::new();
        for raw in answer_keys_raw {
            answer_keys.push(
                raw.as_str()
                    .ok_or_else(|| invalid("INVALID_QUESTION", "answerKeys must be strings"))?
                    .to_string(),
            );
        }
        let distinct_answers: BTreeSet<&str> =
            answer_keys.iter().map(String::as_str).collect();
        if distinct_answers.len() != answer_keys.len() {
            return Err(invalid("INVALID_QUESTION", "answerKeys must be unique"));
        }
        let rows_raw = require_array(
            map.get("answerProbabilities")
                .ok_or_else(|| invalid("INVALID_INPUT", "answerProbabilities is required"))?,
            "answerProbabilities",
        )
        .map_err(|message| invalid("INVALID_INPUT", message))?;
        let mut probabilities = HashMap::new();
        for (row_index, raw) in rows_raw.iter().enumerate() {
            let row_context = format!("{context}.answerProbabilities[{row_index}]");
            let row = require_object(raw, &row_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            reject_unknown_fields(row, &["stateKey", "probabilities"], &row_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            let state_key = require_string(row, "stateKey", &row_context)
                .map_err(|message| invalid("INVALID_INPUT", message))?;
            if !state_keys.contains(state_key.as_str()) {
                return Err(invalid(
                    "UNKNOWN_STATE",
                    format!("answer probability row references unknown state {state_key}"),
                ));
            }
            if probabilities.contains_key(&state_key) {
                return Err(invalid(
                    "DUPLICATE_STATE_ROW",
                    format!("state {state_key} has more than one answer row"),
                ));
            }
            let values_raw = require_array(
                row.get("probabilities")
                    .ok_or_else(|| invalid("INVALID_INPUT", "probabilities is required"))?,
                "probabilities",
            )
            .map_err(|message| invalid("INVALID_INPUT", message))?;
            if values_raw.len() != answer_keys.len() {
                return Err(invalid(
                    "INVALID_QUESTION",
                    "answer probabilities must align with answerKeys",
                ));
            }
            let mut values = Vec::with_capacity(values_raw.len());
            let mut total = 0.0;
            for raw_value in values_raw {
                let value = raw_value
                    .as_f64()
                    .ok_or_else(|| invalid("INVALID_QUESTION", "probabilities must be numbers"))?;
                if !value.is_finite() || value < 0.0 {
                    return Err(invalid(
                        "INVALID_QUESTION",
                        "answer probabilities must be finite and non-negative",
                    ));
                }
                total += value;
                values.push(value);
            }
            if (total - 1.0).abs() > tolerance {
                return Err(invalid(
                    "INVALID_QUESTION",
                    "each state answer distribution must sum to 1",
                ));
            }
            probabilities.insert(state_key, values);
        }
        if probabilities.len() != states.len() {
            return Err(invalid(
                "INVALID_QUESTION",
                "answerProbabilities must cover every state",
            ));
        }
        let burden = optional_f64(map, "burden", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .unwrap_or(0.0);
        let privacy_cost = optional_f64(map, "privacyCost", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .unwrap_or(0.0);
        if !(0.0..=100.0).contains(&burden) || !(0.0..=100.0).contains(&privacy_cost) {
            return Err(invalid("INVALID_QUESTION", "burden and privacyCost must be 0-100"));
        }
        let consent = optional_bool(map, "consent", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .unwrap_or(true);
        let cooldown_active = optional_bool(map, "cooldownActive", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?
            .unwrap_or(false);
        questions.push(Question {
            question_key,
            answer_keys,
            probabilities,
            burden,
            privacy_cost,
            consent,
            cooldown_active,
        });
    }
    Ok(questions)
}

fn decide(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(
        map,
        &[
            "states",
            "questions",
            "utility",
            "posteriorSupported",
            "minimumNetUtility",
            "probabilityTolerance",
        ],
    )?;
    let tolerance = optional_f64(map, "probabilityTolerance", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(DEFAULT_TOLERANCE);
    if !(0.0..=0.1).contains(&tolerance) {
        return Err(invalid(
            "INVALID_INPUT",
            "probabilityTolerance must be within 0-0.1",
        ));
    }
    let states = parse_states(
        map.get("states")
            .ok_or_else(|| invalid("INVALID_INPUT", "states is required"))?,
        tolerance,
    )?;
    let questions = parse_questions(
        map.get("questions")
            .ok_or_else(|| invalid("INVALID_INPUT", "questions is required"))?,
        &states,
        tolerance,
    )?;
    let utility_raw = map
        .get("utility")
        .ok_or_else(|| invalid("INVALID_INPUT", "utility is required"))?;
    let utility = require_object(utility_raw, "utility")
        .map_err(|message| invalid("INVALID_INPUT", message))?;
    reject_unknown_fields(
        utility,
        &["informationWeight", "burdenWeight", "privacyWeight"],
        "utility",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let information_weight = optional_f64(utility, "informationWeight", "utility")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(1.0);
    let burden_weight = optional_f64(utility, "burdenWeight", "utility")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.5);
    let privacy_weight = optional_f64(utility, "privacyWeight", "utility")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.5);
    for weight in [information_weight, burden_weight, privacy_weight] {
        if !(0.0..=100.0).contains(&weight) {
            return Err(invalid("INVALID_INPUT", "utility weights must be 0-100"));
        }
    }
    let posterior_supported = optional_bool(map, "posteriorSupported", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(true);
    let minimum_net = optional_f64(map, "minimumNetUtility", "input")
        .map_err(|message| invalid("INVALID_INPUT", message))?
        .unwrap_or(0.0);
    if !(-100.0..=100.0).contains(&minimum_net) {
        return Err(invalid("INVALID_INPUT", "minimumNetUtility must be within -100-100"));
    }
    let prior: Vec<f64> = states.iter().map(|state| state.posterior).collect();
    let prior_entropy = entropy(&prior);
    let mut evaluations = Vec::new();
    let mut best: Option<(f64, String, f64, f64)> = None;
    for question in &questions {
        if !question.consent {
            evaluations.push(json!({
                "questionKey": question.question_key,
                "status": "REJECTED",
                "reason": "NO_CONSENT",
                "informationGainNats": Value::Null,
                "netUtility": Value::Null
            }));
            continue;
        }
        if question.cooldown_active {
            evaluations.push(json!({
                "questionKey": question.question_key,
                "status": "REJECTED",
                "reason": "COOLDOWN_ACTIVE",
                "informationGainNats": Value::Null,
                "netUtility": Value::Null
            }));
            continue;
        }
        let mut expected_posterior_entropy = 0.0;
        for (answer_index, _answer) in question.answer_keys.iter().enumerate() {
            let mut answer_mass = 0.0;
            for state in &states {
                answer_mass += state.posterior * question.probabilities[&state.state_key][answer_index];
            }
            if answer_mass <= 1e-15 {
                continue;
            }
            let posterior: Vec<f64> = states
                .iter()
                .map(|state| {
                    state.posterior * question.probabilities[&state.state_key][answer_index]
                        / answer_mass
                })
                .collect();
            expected_posterior_entropy += answer_mass * entropy(&posterior);
        }
        let information_gain = (prior_entropy - expected_posterior_entropy).max(0.0);
        let net = information_weight * information_gain
            - burden_weight * question.burden
            - privacy_weight * question.privacy_cost;
        evaluations.push(json!({
            "questionKey": question.question_key,
            "status": "ELIGIBLE",
            "reason": if information_gain <= 1e-12 { "UNINFORMATIVE" } else { "INFORMATIVE" },
            "informationGainNats": finite_or_null(information_gain),
            "expectedPosteriorEntropyNats": finite_or_null(expected_posterior_entropy),
            "netUtility": finite_or_null(net)
        }));
        let beats_best = best
            .as_ref()
            .map_or(true, |(best_net, _, _, _)| net > *best_net);
        if information_gain > 1e-12 && net > minimum_net && beats_best {
            best = Some((
                net,
                question.question_key.clone(),
                information_gain,
                question.burden + question.privacy_cost,
            ));
        }
    }
    if !posterior_supported {
        let output = json!({
            "decision": "no_action",
            "reasonCode": "POSTERIOR_UNSUPPORTED",
            "priorEntropyNats": finite_or_null(prior_entropy),
            "questions": evaluations,
            "adoptionAllowed": false
        });
        return Ok(Outcome::new(
            Status::Ok,
            output,
            json!({"priorEntropyNats": finite_or_null(prior_entropy)}),
            json!({"posteriorSupported": false}),
        ));
    }
    match best {
        Some((net, question_key, gain, cost)) => {
            let output = json!({
                "decision": "ask",
                "questionKey": question_key,
                "reasonCode": "POSITIVE_NET_UTILITY",
                "priorEntropyNats": finite_or_null(prior_entropy),
                "expectedInformationGainNats": finite_or_null(gain),
                "expectedInformationGainBits": finite_or_null(gain / std::f64::consts::LN_2),
                "netUtility": finite_or_null(net),
                "combinedCost": finite_or_null(cost),
                "questions": evaluations,
                "adoptionAllowed": false
            });
            Ok(Outcome::new(
                Status::Ok,
                output,
                json!({"informationGainNats": finite_or_null(gain), "netUtility": finite_or_null(net)}),
                json!({"eligibleQuestions": evaluations.iter().filter(|row| row["status"] == "ELIGIBLE").count()}),
            ))
        }
        None => {
            let has_eligible = evaluations
                .iter()
                .any(|row| row["status"] == "ELIGIBLE");
            let reason = if has_eligible {
                "NO_POSITIVE_NET_UTILITY"
            } else {
                "NO_CONSENTED_QUESTION"
            };
            let output = json!({
                "decision": "no_action",
                "reasonCode": reason,
                "priorEntropyNats": finite_or_null(prior_entropy),
                "questions": evaluations,
                "adoptionAllowed": false
            });
            Ok(Outcome::new(
                Status::Ok,
                output,
                json!({"priorEntropyNats": finite_or_null(prior_entropy)}),
                json!({"reason": reason}),
            ))
        }
    }
}

fn score_extraction(payload: &CommonPayload) -> Result<Outcome, ModelError> {
    let map = payload.input_map()?;
    crate::models::common::require_input_fields(map, &["extractions", "labels"])?;
    let extractions_raw = require_array(
        map.get("extractions")
            .ok_or_else(|| invalid("INVALID_INPUT", "extractions is required"))?,
        "extractions",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let labels_raw = require_array(
        map.get("labels")
            .ok_or_else(|| invalid("INVALID_INPUT", "labels is required"))?,
        "labels",
    )
    .map_err(|message| invalid("INVALID_INPUT", message))?;
    let mut labels = HashMap::new();
    for (index, raw) in labels_raw.iter().enumerate() {
        let context = format!("labels[{index}]");
        let row = require_object(raw, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(row, &["itemKey", "truth"], &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let item_key = require_string(row, "itemKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let truth = require_string(row, "truth", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !matches!(truth.as_str(), "present" | "absent") {
            return Err(invalid("INVALID_LABEL", "truth must be present or absent"));
        }
        if labels.insert(item_key.clone(), truth).is_some() {
            return Err(invalid(
                "DUPLICATE_ITEM",
                format!("label item {item_key} appears more than once"),
            ));
        }
    }
    let mut seen = BTreeSet::new();
    let (mut tp, mut fp, mut tn, mut at_least_one_negative, mut abstain) = (0_usize, 0_usize, 0_usize, 0_usize, 0_usize);
    for (index, raw) in extractions_raw.iter().enumerate() {
        let context = format!("extractions[{index}]");
        let row = require_object(raw, &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        reject_unknown_fields(row, &["itemKey", "predicted"], &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let item_key = require_string(row, "itemKey", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        if !seen.insert(item_key.clone()) {
            return Err(invalid(
                "DUPLICATE_ITEM",
                format!("extraction item {item_key} appears more than once"),
            ));
        }
        let predicted = require_string(row, "predicted", &context)
            .map_err(|message| invalid("INVALID_INPUT", message))?;
        let Some(truth) = labels.get(&item_key) else {
            return Err(invalid(
                "MISSING_LABEL",
                format!("extraction item {item_key} has no independent label"),
            ));
        };
        match predicted.as_str() {
            "abstain" => abstain += 1,
            "present" if truth == "present" => tp += 1,
            "present" => fp += 1,
            "absent" if truth == "present" => at_least_one_negative += 1,
            "absent" => tn += 1,
            _ => {
                return Err(invalid(
                    "INVALID_EXTRACTION",
                    "predicted must be present, absent or abstain",
                ))
            }
        }
    }
    let scored = tp + fp + tn + at_least_one_negative;
    let precision = if tp + fp == 0 {
        None
    } else {
        Some(tp as f64 / (tp + fp) as f64)
    };
    let recall = if tp + at_least_one_negative == 0 {
        None
    } else {
        Some(tp as f64 / (tp + at_least_one_negative) as f64)
    };
    let output = json!({
        "items": extractions_raw.len(),
        "scored": scored,
        "abstain": abstain,
        "truePositive": tp,
        "falsePositive": fp,
        "trueNegative": tn,
        "falseNegative": at_least_one_negative,
        "precision": precision.map(finite_or_null),
        "recall": recall.map(finite_or_null),
        "falsePositiveRate": if fp + tn == 0 { Value::Null } else { finite_or_null(fp as f64 / (fp + tn) as f64) },
        "falseNegativeRate": if at_least_one_negative + tp == 0 { Value::Null } else { finite_or_null(at_least_one_negative as f64 / (at_least_one_negative + tp) as f64) },
        "refusalRate": if extractions_raw.is_empty() { Value::Null } else { finite_or_null(abstain as f64 / extractions_raw.len() as f64) },
        "coverage": if extractions_raw.is_empty() { Value::Null } else { finite_or_null(scored as f64 / extractions_raw.len() as f64) },
        "labelSource": "independent human label; not model output"
    });
    if scored == 0 {
        return Err(insufficient(
            "NO_SCORED_EXTRACTIONS",
            "every extraction abstained or has no independent label",
        ));
    }
    Ok(Outcome::new(
        Status::Ok,
        output.clone(),
        output,
        json!({"abstentionsCountedAsRefusal": true}),
    ))
}

