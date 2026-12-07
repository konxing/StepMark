use serde_json::{json, Value};

use crate::models::{dual, fusion, measurement, utility};
use crate::protocol::{CommonPayload, Status};

const DAY: i64 = 86_400_000;

fn payload(
    model_code: &str,
    mode: &str,
    stage: &str,
    as_of_ms: i64,
    input: Value,
) -> CommonPayload {
    CommonPayload::parse(&json!({
        "schemaVersion": 2,
        "jobKey": "mode-test",
        "modelCode": model_code,
        "mode": mode,
        "stage": stage,
        "inputRevision": "rev-1",
        "asOfMs": as_of_ms,
        "seed": 20261130,
        "budget": {"maxIterations": 500},
        "dataOrigin": "synthetic",
        "input": input
    }))
    .unwrap()
}

fn ability_evidence(
    id: &str,
    ability: &str,
    day: i64,
    level: u8,
    assistance: &str,
    review: &str,
    independent: bool,
) -> Value {
    json!({
        "participantKey": "p1",
        "seriesKey": format!("ability.{ability}"),
        "evidenceId": id,
        "revision": 1,
        "occurredAtMs": day * DAY,
        "availableAtMs": day * DAY,
        "source": "task_verified",
        "target": ability,
        "scale": "ordinal_0_4",
        "value": level,
        "taskId": format!("task-{id}"),
        "rubricVersion": "rubric-v1",
        "subdimension": "logic",
        "difficulty": "moderate",
        "assistance": assistance,
        "independentContribution": independent,
        "reviewStatus": review,
        "confidence": 1.0
    })
}

#[test]
fn measurement_keeps_assisted_answers_out_of_independent_performance() {
    let mut ai_review =
        ability_evidence("e2", "expression", 2, 4, "independent", "ai_reviewed", true);
    ai_review["source"] = json!("ai_interpretation");
    let abilities = json!([
        {
            "abilityCode": "thinking",
            "seriesKey": "ability.thinking",
            "evidence": [
                ability_evidence("a1", "thinking", 1, 4, "ai_assisted", "system_verified", true),
                ability_evidence("a2", "thinking", 2, 4, "delegated", "user_confirmed", true),
                ability_evidence("a3", "thinking", 3, 3, "ai_assisted", "system_verified", true)
            ]
        },
        {
            "abilityCode": "expression",
            "seriesKey": "ability.expression",
            "evidence": [
                ability_evidence("e1", "expression", 1, 2, "independent", "system_verified", true),
                ai_review
            ]
        },
        {"abilityCode": "observation", "seriesKey": "ability.observation", "evidence": []},
        {"abilityCode": "prediction", "seriesKey": "ability.prediction", "evidence": []}
    ]);
    let outcome = measurement::run(&payload(
        "ability-irt-research-v1",
        "measurement",
        "select",
        100 * DAY,
        json!({"abilities": abilities}),
    ))
    .unwrap();
    assert_eq!(outcome.status, Status::Ok);
    let thinking = &outcome.output["abilities"][0];
    assert_eq!(thinking["level"], Value::Null);
    assert_eq!(thinking["evidenceCount"], 0);
    let reasons = thinking["reasons"].as_array().unwrap();
    assert!(reasons.iter().any(|value| value == "ONLY_ASSISTED_EVIDENCE"));
    assert_eq!(outcome.output["abilities"][1]["level"], 2.0);
    assert_eq!(outcome.output["abilities"][1]["evidenceCount"], 1);
    let observation = &outcome.output["abilities"][2];
    assert_eq!(observation["level"], Value::Null);
    assert_eq!(observation["theta"], Value::Null);
    assert_eq!(observation["populationPercentile"], Value::Null);
}

#[test]
fn measurement_deletion_by_later_revision_removes_the_evidence() {
    let mut deleted =
        ability_evidence("a1", "thinking", 1, 3, "independent", "system_verified", true);
    deleted["revision"] = json!(2);
    deleted["deleted"] = json!(true);
    let abilities = json!([{
        "abilityCode": "thinking",
        "seriesKey": "ability.thinking",
        "evidence": [
            ability_evidence("a1", "thinking", 1, 3, "independent", "system_verified", true),
            deleted
        ]
    }]);
    let outcome = measurement::run(&payload(
        "ability-irt-research-v1",
        "measurement",
        "select",
        100 * DAY,
        json!({"abilities": abilities}),
    ))
    .unwrap();
    assert_eq!(outcome.status, Status::Insufficient);
    assert_eq!(outcome.output["abilities"][0]["evidenceCount"], 0);
}

fn habit_ratings(dimension: &str, days: usize) -> Value {
    Value::Array(
        (0..days)
            .map(|index| {
                json!({
                    "participantKey": "p1",
                    "seriesKey": "habit.main",
                    "evidenceId": format!("{dimension}-{index}"),
                    "revision": 1,
                    "occurredAtMs": (index as i64 + 1) * DAY,
                    "availableAtMs": (index as i64 + 1) * DAY,
                    "source": "self_report",
                    "target": dimension,
                    "scale": "ordinal_0_4",
                    "value": index % 5,
                    "confidence": 1.0
                })
            })
            .collect(),
    )
}

#[test]
fn dual_keeps_a_missing_dimension_missing() {
    let input = json!({
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "ratings": habit_ratings("initiation", 30),
        "parameters": {
            "discrimination": 1.2,
            "thresholds": [-1.5, -0.5, 0.5, 1.5],
            "calibrated": true,
            "baselineRate": 0.05
        },
        "calibration": {
            "scaleVersion": "habit-0-4",
            "calibrationVersion": "cal-1",
            "effectiveFromMs": 0,
            "status": "active"
        }
    });
    let selected = dual::run(&payload("habit-dual-v1", "dual", "select", 60 * DAY, input)).unwrap();
    assert_eq!(selected.status, Status::Ok);
    assert_eq!(selected.output["dimensions"]["initiation"]["status"], "OK");
    assert_eq!(
        selected.output["dimensions"]["execution"]["status"],
        "INSUFFICIENT"
    );
    let locked = selected.output["dimensions"]["initiation"]["locked"].clone();
    let predict_input = json!({
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "ratings": habit_ratings("initiation", 30),
        "target": {
            "targetKey": "habit-31",
            "participantKey": "p1",
            "seriesKey": "habit.main",
            "predictAtMs": 31 * DAY - 1,
            "targetFromMs": 31 * DAY,
            "targetThroughMs": 31 * DAY,
            "scale": "ordinal_0_4"
        },
        "locked": {"initiation": locked}
    });
    let predicted = dual::run(&payload("habit-dual-v1", "dual", "predict", 60 * DAY, predict_input)).unwrap();
    assert_eq!(predicted.status, Status::Ok);
    assert_eq!(
        predicted.output["predictions"]["execution"]["missingReason"],
        "NO_LOCKED_DIMENSION"
    );
    let distribution = predicted.output["predictions"]["initiation"]["distribution"]
        .as_array()
        .unwrap();
    assert_eq!(distribution.len(), 5);
}

#[test]
fn dual_keeps_only_the_latest_self_report_per_day_and_excludes_late_evidence() {
    let mut ratings = habit_ratings("initiation", 30);
    let rows = ratings.as_array_mut().unwrap();
    rows.push(json!({
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "evidenceId": "initiation-04-later",
        "revision": 1,
        "occurredAtMs": 5 * DAY + 3_600_000,
        "availableAtMs": 5 * DAY + 3_600_000,
        "source": "self_report",
        "target": "initiation",
        "scale": "ordinal_0_4",
        "value": 4,
        "confidence": 1.0
    }));
    rows.push(json!({
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "evidenceId": "initiation-late",
        "revision": 1,
        "occurredAtMs": 60 * DAY - 1,
        "availableAtMs": 61 * DAY,
        "source": "self_report",
        "target": "initiation",
        "scale": "ordinal_0_4",
        "value": 4,
        "confidence": 1.0
    }));
    let input = json!({
        "participantKey": "p1",
        "seriesKey": "habit.main",
        "ratings": ratings,
        "parameters": {
            "discrimination": 1.2,
            "thresholds": [-1.5, -0.5, 0.5, 1.5],
            "calibrated": true,
            "baselineRate": 0.05
        },
        "calibration": {
            "scaleVersion": "habit-0-4",
            "calibrationVersion": "cal-1",
            "effectiveFromMs": 0,
            "status": "active"
        }
    });
    let selected = dual::run(&payload("habit-dual-v1", "dual", "select", 60 * DAY, input)).unwrap();
    assert_eq!(selected.status, Status::Ok);
    assert_eq!(selected.diagnostics["initiation"]["rowsFutureExcluded"], 1);
    assert_eq!(selected.output["dimensions"]["initiation"]["observations"], 30);
    assert_eq!(selected.output["dimensions"]["initiation"]["evidenceDays"], 30);
}

fn fusion_target(index: usize) -> Value {
    let actual = index % 5;
    let mut one_hot = vec![0.0; 5];
    one_hot[actual] = 1.0;
    let uniform = vec![0.2; 5];
    let target_from = (index as i64 + 1) * DAY;
    json!({
        "targetKey": format!("t{index:02}"),
        "predictAtMs": target_from - 1,
        "targetFromMs": target_from,
        "targetThroughMs": target_from,
        "scale": "ordinal_0_4",
        "actual": actual,
        "labelAvailableAtMs": target_from,
        "candidates": [
            {
                "candidateId": "perfect",
                "candidateVersion": "1",
                "generatedAtMs": target_from - 10,
                "probabilities": one_hot
            },
            {
                "candidateId": "uniform",
                "candidateVersion": "1",
                "generatedAtMs": target_from - 10,
                "probabilities": uniform
            }
        ]
    })
}

#[test]
fn fusion_learns_simplex_weights_and_beats_a_uniform_incumbent() {
    let targets: Vec<Value> = (0..20).map(fusion_target).collect();
    let selected = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "select",
        100 * DAY,
        json!({
            "targets": targets,
            "incumbentId": "uniform",
            "split": {"trainFraction": 0.5},
            "ridgeStrength": 0.01
        }),
    ))
    .unwrap();
    assert_eq!(selected.status, Status::Ok);
    let weights = selected.output["weights"].as_array().unwrap();
    let perfect = weights
        .iter()
        .find(|row| row["candidateId"] == "perfect")
        .unwrap()["weight"]
        .as_f64()
        .unwrap();
    assert!(perfect > 0.9, "perfect weight was {perfect}");
    let locked = selected.output["locked"].clone();
    let targets: Vec<Value> = (0..20).map(fusion_target).collect();
    let scored = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "score",
        100 * DAY,
        json!({"targets": targets, "locked": locked}),
    ))
    .unwrap();
    assert_eq!(scored.status, Status::Ok);
    assert!(scored.output["improvesIncumbent"].as_bool().unwrap());
}

#[test]
fn fusion_keeps_weights_but_reports_a_negative_future_return_and_label_perturbation() {
    let targets: Vec<Value> = (0..20).map(fusion_target).collect();
    let selected = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "select",
        100 * DAY,
        json!({
            "targets": targets,
            "incumbentId": "uniform",
            "split": {"trainFraction": 0.5},
            "ridgeStrength": 0.01
        }),
    ))
    .unwrap();
    assert_eq!(selected.status, Status::Ok);
    let locked = selected.output["locked"].clone();

    let mut future: Vec<Value> = (20..40).map(fusion_target).collect();
    for row in &mut future {
        let actual = row["actual"].as_u64().unwrap() as usize;
        let mut correct = vec![0.0; 5];
        correct[actual] = 1.0;
        let mut wrong = vec![0.0; 5];
        wrong[(actual + 1) % 5] = 1.0;
        row["candidates"][0]["probabilities"] = json!(wrong);
        row["candidates"][1]["probabilities"] = json!(correct);
    }
    let scored = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "score",
        100 * DAY,
        json!({"targets": future.clone(), "locked": locked.clone()}),
    ))
    .unwrap();
    assert_eq!(scored.status, Status::Ok);
    assert!(scored.output["weightsFrozen"].as_bool().unwrap());
    assert!(!scored.output["improvesIncumbent"].as_bool().unwrap());
    assert!(scored.output["improvementOverIncumbent"].as_f64().unwrap() < 0.0);

    for row in &mut future {
        let actual = row["actual"].as_u64().unwrap() as usize;
        row["actual"] = json!((actual + 1) % 5);
    }
    let scored_alt = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "score",
        100 * DAY,
        json!({"targets": future, "locked": locked}),
    ))
    .unwrap();
    assert_eq!(scored_alt.status, Status::Ok);
    assert!(scored_alt.output["weightsFrozen"].as_bool().unwrap());
    assert_ne!(
        scored.output["improvementOverIncumbent"],
        scored_alt.output["improvementOverIncumbent"]
    );
}

#[test]
fn fusion_refuses_a_window_below_the_minimum() {
    let targets: Vec<Value> = (0..10).map(fusion_target).collect();
    let error = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "select",
        100 * DAY,
        json!({"targets": targets, "incumbentId": "uniform"}),
    ))
    .unwrap_err();
    assert_eq!(error.status, Status::Insufficient);
    assert_eq!(error.reason_codes[0], "INSUFFICIENT_TARGETS");
}

#[test]
fn fusion_rejects_a_target_missing_a_locked_candidate() {
    let mut targets: Vec<Value> = (0..20).map(fusion_target).collect();
    targets[5]["candidates"].as_array_mut().unwrap().pop();
    let error = fusion::run(&payload(
        "stacking-time-v1",
        "fusion",
        "select",
        100 * DAY,
        json!({"targets": targets, "incumbentId": "uniform"}),
    ))
    .unwrap_err();
    assert_eq!(error.status, Status::Invalid);
    assert_eq!(error.reason_codes[0], "CANDIDATE_SET_MISMATCH");
}

#[test]
fn utility_chooses_the_informative_question_and_scores_zero_gain() {
    let input = json!({
        "states": [
            {"stateKey": "s0", "posterior": 0.5},
            {"stateKey": "s1", "posterior": 0.5}
        ],
        "questions": [
            {
                "questionKey": "diagnostic",
                "answerKeys": ["yes", "no"],
                "answerProbabilities": [
                    {"stateKey": "s0", "probabilities": [0.95, 0.05]},
                    {"stateKey": "s1", "probabilities": [0.05, 0.95]}
                ],
                "burden": 0.1,
                "privacyCost": 0.1
            },
            {
                "questionKey": "irrelevant",
                "answerKeys": ["yes", "no"],
                "answerProbabilities": [
                    {"stateKey": "s0", "probabilities": [0.5, 0.5]},
                    {"stateKey": "s1", "probabilities": [0.5, 0.5]}
                ]
            }
        ],
        "utility": {"informationWeight": 1.0, "burdenWeight": 0.2, "privacyWeight": 0.2}
    });
    let outcome = utility::run(&payload(
        "evidence-utility-v1",
        "utility",
        "decide",
        1000,
        input,
    ))
    .unwrap();
    assert_eq!(outcome.status, Status::Ok);
    assert_eq!(outcome.output["decision"], "ask");
    assert_eq!(outcome.output["questionKey"], "diagnostic");
    let questions = outcome.output["questions"].as_array().unwrap();
    let irrelevant = questions
        .iter()
        .find(|row| row["questionKey"] == "irrelevant")
        .unwrap();
    assert!(irrelevant["informationGainNats"].as_f64().unwrap() <= 1e-12);
}

#[test]
fn utility_returns_no_action_without_consent_or_information() {
    let input = json!({
        "states": [
            {"stateKey": "s0", "posterior": 0.7},
            {"stateKey": "s1", "posterior": 0.3}
        ],
        "questions": [
            {
                "questionKey": "blocked",
                "answerKeys": ["yes", "no"],
                "answerProbabilities": [
                    {"stateKey": "s0", "probabilities": [0.9, 0.1]},
                    {"stateKey": "s1", "probabilities": [0.1, 0.9]}
                ],
                "consent": false
            },
            {
                "questionKey": "flat",
                "answerKeys": ["yes", "no"],
                "answerProbabilities": [
                    {"stateKey": "s0", "probabilities": [0.5, 0.5]},
                    {"stateKey": "s1", "probabilities": [0.5, 0.5]}
                ]
            }
        ],
        "utility": {}
    });
    let outcome = utility::run(&payload(
        "evidence-utility-v1",
        "utility",
        "decide",
        1000,
        input.clone(),
    ))
    .unwrap();
    assert_eq!(outcome.status, Status::Ok);
    assert_eq!(outcome.output["decision"], "no_action");
    let mut unsupported = input;
    unsupported["posteriorSupported"] = json!(false);
    let blocked = utility::run(&payload(
        "evidence-utility-v1",
        "utility",
        "decide",
        1000,
        unsupported,
    ))
    .unwrap();
    assert_eq!(blocked.status, Status::Ok);
    assert_eq!(blocked.output["decision"], "no_action");
    assert_eq!(blocked.output["reasonCode"], "POSTERIOR_UNSUPPORTED");
}

#[test]
fn utility_scores_extraction_quality_against_independent_labels() {
    let input = json!({
        "extractions": [
            {"itemKey": "a", "predicted": "present"},
            {"itemKey": "b", "predicted": "present"},
            {"itemKey": "c", "predicted": "absent"},
            {"itemKey": "d", "predicted": "abstain"}
        ],
        "labels": [
            {"itemKey": "a", "truth": "present"},
            {"itemKey": "b", "truth": "absent"},
            {"itemKey": "c", "truth": "present"},
            {"itemKey": "d", "truth": "present"}
        ]
    });
    let outcome = utility::run(&payload(
        "evidence-utility-v1",
        "utility",
        "score",
        1000,
        input,
    ))
    .unwrap();
    assert_eq!(outcome.status, Status::Ok);
    assert_eq!(outcome.output["truePositive"], 1);
    assert_eq!(outcome.output["falsePositive"], 1);
    assert_eq!(outcome.output["falseNegative"], 1);
    assert_eq!(outcome.output["abstain"], 1);
}
