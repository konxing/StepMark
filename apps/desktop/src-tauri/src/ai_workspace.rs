use super::{
    account_connection_error, api_get, api_origin, clear_token, client, read_limited_json,
    saved_token,
};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::Duration;

const ASSISTANT_PATH: &str = "/api/v1/assistant";
const RESEARCH_CONSENT_PATH: &str = "/api/v1/quant/model-ai-consent";
const MAX_INPUT: usize = 600;
const MAX_HISTORY_TURNS: usize = 6;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkResult {
    analysis: String,
    deliverable: String,
    next_step: String,
    #[serde(default)]
    request_id: String,
    #[serde(default)]
    decision: Option<Value>,
}

impl WorkResult {
    fn validate(self) -> Result<Self, String> {
        if self.analysis.trim().is_empty()
            || self.analysis.chars().count() > 500
            || self.deliverable.chars().count() > 6000
            || self.next_step.chars().count() > 500
        {
            return Err("StepMark AI 返回的内容超出范围，请重试。".into());
        }
        Ok(self)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct WorkTurn {
    question: String,
    result: WorkResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssistantStatus {
    configured: bool,
    signed_in: bool,
    research_granted: bool,
}

fn new_request_id() -> String {
    let mut bytes = [0u8; 16];
    OsRng.fill_bytes(&mut bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex = bytes.iter().map(|byte| format!("{byte:02x}")).collect::<String>();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

fn valid_request_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(position, byte)| {
            if matches!(position, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

fn checked_question(question: &str) -> Result<&str, String> {
    let question = question.trim();
    if question.chars().count() < 2 || question.chars().count() > MAX_INPUT {
        return Err("请输入 2 到 600 字符的问题。".into());
    }
    Ok(question)
}

fn checked_local_date(value: &str) -> Result<&str, String> {
    if value.len() != 10
        || !value.bytes().enumerate().all(|(position, byte)| {
            if matches!(position, 4 | 7) { byte == b'-' } else { byte.is_ascii_digit() }
        })
    {
        return Err("本机日期格式无效。".into());
    }
    Ok(value)
}

fn history_text(value: &str) -> String {
    value.trim().chars().take(300).collect::<String>().trim().to_owned()
}

fn assistant_history(history: Vec<WorkTurn>) -> Result<Vec<Value>, String> {
    if history.len() > MAX_HISTORY_TURNS {
        return Err("此次附带的对话超过上限。".into());
    }
    let recent = history.into_iter().rev().take(3).rev();
    let mut messages = Vec::with_capacity(6);
    for turn in recent {
        let question = history_text(&turn.question);
        let result = turn.result.validate()?;
        let answer = history_text(&result.analysis);
        if !question.is_empty() {
            messages.push(json!({"role":"user","text":question}));
        }
        if !answer.is_empty() {
            messages.push(json!({"role":"assistant","text":answer}));
        }
    }
    Ok(messages)
}

async fn api_write(method: reqwest::Method, path: &str, body: Value) -> Result<Value, String> {
    let token = saved_token()?.ok_or_else(|| "请先连接 StepMark 账号".to_owned())?;
    let origin = api_origin()?;
    let response = client(&origin)?
        .request(method, format!("{}{}", origin, path))
        .bearer_auth(token)
        .timeout(Duration::from_secs(45))
        .json(&body)
        .send()
        .await
        .map_err(|_| account_connection_error(&origin))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        let _ = clear_token();
        return Err("登录已过期，请重新连接账号".into());
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        return Err("请求较频繁，请稍后重试。".into());
    }
    if response.status() == reqwest::StatusCode::SERVICE_UNAVAILABLE {
        return Err("服务器尚未配置 AI 服务。".into());
    }
    if !response.status().is_success() {
        return Err("StepMark AI 请求未获接受，请检查输入和授权状态。".into());
    }
    read_limited_json(response).await
}

#[tauri::command]
pub(crate) async fn assistant_status() -> Result<AssistantStatus, String> {
    let Some(token) = saved_token()? else {
        return Ok(AssistantStatus { configured: false, signed_in: false, research_granted: false });
    };
    let availability = api_get(ASSISTANT_PATH, &token).await?;
    let research_granted = api_get(RESEARCH_CONSENT_PATH, &token)
        .await
        .ok()
        .and_then(|value| value["granted"].as_bool())
        .unwrap_or(false);
    Ok(AssistantStatus {
        configured: availability["configured"].as_bool() == Some(true)
            && availability["userId"].as_str().is_some_and(|id| !id.is_empty()),
        signed_in: true,
        research_granted,
    })
}

#[tauri::command]
pub(crate) async fn set_research_consent(granted: bool) -> Result<Value, String> {
    api_write(reqwest::Method::PUT, RESEARCH_CONSENT_PATH, json!({"granted":granted})).await
}

#[tauri::command]
pub(crate) async fn get_assistant_receipt(request_id: String) -> Result<Value, String> {
    if !valid_request_id(&request_id) {
        return Err("研究回执标识无效。".into());
    }
    let token = saved_token()?.ok_or_else(|| "请先连接 StepMark 账号".to_owned())?;
    api_get(&format!("{ASSISTANT_PATH}?requestId={request_id}"), &token).await
}

#[tauri::command]
pub(crate) async fn work_on_problem(
    question: String,
    history: Vec<WorkTurn>,
    local_date: String,
    consent_to_research: bool,
) -> Result<WorkResult, String> {
    let question = checked_question(&question)?;
    let local_date = checked_local_date(&local_date)?;
    let history = assistant_history(history)?;
    let token = saved_token()?.ok_or_else(|| "请先连接 StepMark 账号".to_owned())?;
    if consent_to_research {
        let consent = api_get(RESEARCH_CONSENT_PATH, &token).await?;
        if consent["granted"].as_bool() != Some(true) {
            return Err("研究授权已撤回，请确认后再发送。".into());
        }
    }
    let request_id = new_request_id();
    let mut request = json!({
        "message":question,
        "requestId":request_id,
        "localDate":local_date,
        "consentToAI":true,
        "includeGoalContext":true,
        "recordGrowthEvidence":false,
        "history":history
    });
    if consent_to_research {
        request["consentToResearch"] = Value::Bool(true);
    }
    let value = api_write(reqwest::Method::POST, ASSISTANT_PATH, request).await?;
    let reply = value["reply"].as_str().unwrap_or("").trim();
    if reply.is_empty() || reply.chars().count() > 500 {
        return Err("StepMark AI 返回格式不完整，请重试。".into());
    }
    let next_step = value["followUp"].as_str().unwrap_or("").trim();
    if next_step.chars().count() > 500 {
        return Err("StepMark AI 返回的后续问题超出范围。".into());
    }
    WorkResult {
        analysis: reply.to_owned(),
        deliverable: String::new(),
        next_step: next_step.to_owned(),
        request_id,
        decision: value.get("decision").filter(|value| value.is_object()).cloned(),
    }
    .validate()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result() -> WorkResult {
        WorkResult {
            analysis: "Finding".into(),
            deliverable: String::new(),
            next_step: String::new(),
            request_id: new_request_id(),
            decision: None,
        }
    }

    #[test]
    fn history_is_ordered_and_bounded_to_six_server_messages() {
        let history = (0..6).map(|index| WorkTurn {
            question: format!("Question {index}"),
            result: result(),
        }).collect();
        let messages = assistant_history(history).unwrap();
        assert_eq!(messages.len(), 6);
        assert_eq!(messages[0]["text"], "Question 3");
        assert!(messages.iter().all(|message| message["role"] != "system"));
        assert_eq!(history_text(&"界".repeat(301)).chars().count(), 300);
        assert!(assistant_history(Vec::new()).unwrap().is_empty());
    }

    #[test]
    fn request_ids_and_local_dates_are_strict() {
        let first = new_request_id();
        assert!(valid_request_id(&first));
        assert_ne!(first, new_request_id());
        assert!(checked_local_date("2026-12-03").is_ok());
        assert!(checked_local_date("2026-12-03T00:00:00Z").is_err());
        assert!(checked_question(" ").is_err());
        assert!(checked_question(&"界".repeat(MAX_INPUT + 1)).is_err());
    }
}
