use super::{
    account_connection_error, api_get, api_origin, clear_token_if_current, client, read_limited_json,
    saved_token, workspace_token, DESKTOP_PREFERENCES,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, sync::{Mutex, OnceLock}, time::Duration};
use tauri::{Emitter, Manager};

const ASSISTANT_PATH: &str = "/api/v1/assistant";
const RESEARCH_CONSENT_PATH: &str = "/api/v1/quant/model-ai-consent";
const MAX_INPUT: usize = 16000;
const MAX_HISTORY_TURNS: usize = 64;
static ACTIVE_CONVERSATIONS: OnceLock<Mutex<HashMap<String, tokio::task::AbortHandle>>> = OnceLock::new();

fn active_conversations() -> &'static Mutex<HashMap<String, tokio::task::AbortHandle>> {
    ACTIVE_CONVERSATIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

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
    #[serde(default)]
    work_evidence_added: Option<u32>,
    #[serde(default)]
    habit_changed: bool,
    #[serde(default)]
    habit_change: Option<HabitChange>,
    #[serde(default)]
    encouragement: Option<String>,
    #[serde(default)]
    growth_evidence: Option<Value>,
    #[serde(default)]
    practice_proposal: Option<Value>,
    #[serde(default)]
    practice: Option<Value>,
    #[serde(default)]
    goal_plan_proposal: Option<Value>,
    #[serde(default)]
    analysis_request_id: Option<String>,
    #[serde(default)]
    analysis_notice: Option<String>,
    #[serde(default)]
    analysis_reply: Option<String>,
    #[serde(default)]
    conversation_request_id: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HabitChange {
    kind: String,
    habit_id: String,
    habit_title: String,
    event_id: Option<String>,
    reflection_id: Option<String>,
}

fn parse_habit_change(value: &Value) -> Option<HabitChange> {
    let change: HabitChange = serde_json::from_value(value.clone()).ok()?;
    if !matches!(change.kind.as_str(), "habit_created" | "opportunity_recorded" | "reflection_recorded")
        || !super::valid_uuid(&change.habit_id)
        || change.habit_title.trim().is_empty()
        || change.habit_title.chars().count() > 250
        || change.event_id.as_deref().is_some_and(|id| !super::valid_uuid(id))
        || change.reflection_id.as_deref().is_some_and(|id| !super::valid_uuid(id))
    {
        return None;
    }
    Some(change)
}

impl WorkResult {
    fn validate(self) -> Result<Self, String> {
        if self.analysis.trim().is_empty()
            || self.analysis.chars().count() > 32000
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
    research_grant_at: Option<String>,
    reauthorization_required: bool,
    user_id: Option<String>,
    personal_growth: bool,
}

#[derive(Debug, Serialize)]
pub(crate) struct WorkspaceError {
    code: &'static str,
    message: String,
}

impl WorkspaceError {
    fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

impl From<String> for WorkspaceError {
    fn from(message: String) -> Self {
        Self::new("ASSISTANT_INVALID_CLIENT_STATE", message)
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
enum CoachingStyle { Concise, Steps, Questions }

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WorkRequest {
    question: String,
    history: Vec<WorkTurn>,
    local_date: String,
    time_zone: Option<String>,
    timezone_offset_minutes: Option<i16>,
    request_id: String,
    consent_user_id: String,
    consent_to_research: bool,
    research_grant_at: Option<String>,
    record_growth_evidence: bool,
    selected_goal_id: Option<String>,
    #[serde(default)]
    personal_growth: bool,
    coaching_style: Option<CoachingStyle>,
    selected_practice: Option<PracticeReference>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct PracticeReference { id: String, revision: u32 }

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

fn personal_growth_preference(user_id: &str) -> Result<keyring::Entry, String> {
    if !valid_request_id(user_id) {
        return Err("账号标识无效。".into());
    }
    // Keep preferences separate from the session entry and scoped to this API origin.
    let origin = api_origin()?;
    keyring::Entry::new(DESKTOP_PREFERENCES, &format!("{origin}/personal-growth/{user_id}"))
        .map_err(|_| "无法访问本机偏好设置。".into())
}

#[tauri::command]
pub(crate) async fn set_personal_growth_preference(granted: bool, user_id: String) -> Result<(), WorkspaceError> {
    let token = require_workspace_token()?;
    let status = api_get(ASSISTANT_PATH, &token).await?;
    if status["userId"].as_str() != Some(user_id.as_str()) {
        return Err(WorkspaceError::new("ASSISTANT_CONSENT_ACCOUNT_CHANGED", "账号已变化，请重新确认。"));
    }
    let preference = personal_growth_preference(&user_id)?;
    (if granted { preference.set_password("1") } else { preference.delete_credential() })
        .or_else(|error| if !granted && matches!(error, keyring::Error::NoEntry) { Ok(()) } else { Err(error) })
        .map_err(|_| WorkspaceError::new("ASSISTANT_INVALID_CLIENT_STATE", "无法保存本机偏好设置。"))
}

fn checked_question(question: &str) -> Result<&str, String> {
    let question = question.trim();
    if question.is_empty() || question.chars().count() > MAX_INPUT {
        return Err("请输入 1 到 16000 字符的消息。".into());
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
    value.trim().chars().take(16000).collect::<String>().trim().to_owned()
}

fn assistant_history(history: Vec<WorkTurn>) -> Result<Vec<Value>, String> {
    if history.len() > MAX_HISTORY_TURNS {
        return Err("此次附带的对话超过上限。".into());
    }
    let mut messages = Vec::with_capacity(history.len() * 2);
    let mut characters = 0;
    for turn in history {
        let question = history_text(&turn.question);
        let result = turn.result.validate()?;
        let answer = history_text(&result.analysis);
        characters += question.encode_utf16().count() + answer.encode_utf16().count();
        if characters > 96000 { return Err("此次附带的对话超过上下文上限。".into()); }
        if !question.is_empty() {
            messages.push(json!({"role":"user","text":question}));
        }
        if !answer.is_empty() {
            messages.push(json!({"role":"assistant","text":answer}));
        }
    }
    Ok(messages)
}

fn require_workspace_token() -> Result<String, WorkspaceError> {
    let token = saved_token()?.ok_or_else(|| "请先连接 StepMark 账号".to_owned())?;
    if !workspace_token(&token) {
        return Err(WorkspaceError::new("DESKTOP_REAUTH_REQUIRED", "请在连接设置中重新授权桌面工作台。"));
    }
    Ok(token)
}

async fn api_write(token: &str, method: reqwest::Method, path: &str, body: Value) -> Result<Value, WorkspaceError> {
    let origin = api_origin()?;
    let response = client(&origin)?
        .request(method, format!("{}{}", origin, path))
        .bearer_auth(token)
        .timeout(Duration::from_secs(120))
        .json(&body)
        .send()
        .await
        .map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", account_connection_error(&origin)))?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        let _ = clear_token_if_current(token);
        return Err(WorkspaceError::new("UNAUTHENTICATED", "登录已过期，请重新连接账号。"));
    }
    let value = read_limited_json(response).await
        .map_err(|message| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", message))?;
    if status.is_success() {
        return Ok(value);
    }
    let error = match value["error"]["code"].as_str() {
        Some("ASSISTANT_REQUEST_ALREADY_ATTEMPTED") =>
            WorkspaceError::new("ASSISTANT_REQUEST_ALREADY_ATTEMPTED", "服务端已尝试处理，请查看原回执。"),
        Some("ASSISTANT_RECEIPT_RECOVERY_REQUIRED") =>
            WorkspaceError::new("ASSISTANT_RECEIPT_RECOVERY_REQUIRED", "此请求已有历史回执。"),
        Some("ASSISTANT_REQUEST_ID_REUSED") =>
            WorkspaceError::new("ASSISTANT_REQUEST_ID_REUSED", "原请求参数不一致，请查看原回执。"),
        Some("ASSISTANT_CONSENT_ACCOUNT_CHANGED") =>
            WorkspaceError::new("ASSISTANT_CONSENT_ACCOUNT_CHANGED", "账号已切换，请重新确认授权。"),
        Some("ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED") =>
            WorkspaceError::new("ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED", "研究授权已变化，请重新确认后发起新请求。"),
        Some("DESKTOP_REAUTH_REQUIRED") =>
            WorkspaceError::new("DESKTOP_REAUTH_REQUIRED", "请在连接设置中重新授权桌面工作台。"),
        Some("RATE_LIMITED") => WorkspaceError::new("RATE_LIMITED", "请求较频繁，请稍后重试。"),
        Some("GOAL_STALE" | "GOAL_PLAN_REMOVES_EVIDENCED_STAGE") =>
            WorkspaceError::new("GOAL_PLAN_CHANGED", "计划版本已变化，或草稿缺少已有证据的阶段，请刷新目标。"),
        Some("ASSISTANT_NOT_CONFIGURED") => WorkspaceError::new("ASSISTANT_NOT_CONFIGURED", "服务器尚未配置 AI 服务。"),
        _ if status.is_server_error() || status == reqwest::StatusCode::REQUEST_TIMEOUT =>
            WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "服务响应中断，请查看原请求回执。"),
        _ => WorkspaceError::new("REQUEST_REJECTED", "服务未接受请求，请检查输入和授权。"),
    };
    Err(error)
}

#[tauri::command]
pub(crate) async fn assistant_status() -> Result<AssistantStatus, String> {
    let Some(token) = saved_token()? else {
        return Ok(AssistantStatus {
            configured: false, signed_in: false, research_granted: false,
            reauthorization_required: false, user_id: None, research_grant_at: None, personal_growth: false,
        });
    };
    if !workspace_token(&token) {
        return Ok(AssistantStatus {
            configured: false, signed_in: true, research_granted: false,
            reauthorization_required: true, user_id: None, research_grant_at: None, personal_growth: false,
        });
    }
    let availability = api_get(ASSISTANT_PATH, &token).await?;
    let consent = api_get(RESEARCH_CONSENT_PATH, &token).await.ok();
    let research_grant_at = consent.as_ref().filter(|value| value["granted"].as_bool() == Some(true))
        .and_then(|value| value["grantedAt"].as_str()).map(str::to_owned);
    let user_id = availability["userId"].as_str().map(str::to_owned);
    let personal_growth = user_id.as_deref().and_then(|id| personal_growth_preference(id).ok())
        .is_some_and(|entry| entry.get_password().is_ok_and(|value| value == "1"));
    Ok(AssistantStatus {
        configured: availability["configured"].as_bool() == Some(true)
            && availability["userId"].as_str().is_some_and(|id| !id.is_empty()),
        signed_in: true,
        research_granted: research_grant_at.is_some(),
        research_grant_at,
        reauthorization_required: false,
        user_id,
        personal_growth,
    })
}

#[tauri::command]
pub(crate) async fn set_research_consent(granted: bool, consent_user_id: String) -> Result<Value, WorkspaceError> {
    let token = require_workspace_token()?;
    api_write(&token, reqwest::Method::PUT, RESEARCH_CONSENT_PATH,
        json!({"granted":granted,"consentUserId":consent_user_id})).await
}

#[tauri::command]
pub(crate) async fn get_assistant_receipt(request_id: String, consent_user_id: Option<String>) -> Result<Value, WorkspaceError> {
    if !valid_request_id(&request_id) {
        return Err(WorkspaceError::new("ASSISTANT_INVALID_CLIENT_STATE", "回执标识无效。"));
    }
    let token = require_workspace_token()?;
    let mut receipt = api_get(&format!("{ASSISTANT_PATH}?requestId={request_id}"), &token).await?;
    if consent_user_id.as_deref().is_some_and(|id| receipt["userId"].as_str() != Some(id)) {
        return Err(WorkspaceError::new("ASSISTANT_CONSENT_ACCOUNT_CHANGED", "账号已切换，请重新确认授权。"));
    }
    if let Some(result) = receipt.get("receipt") {
        receipt["workResult"] = serde_json::to_value(work_result(result, request_id)?)
            .map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "回执格式无效。"))?;
    }
    Ok(receipt)
}

#[tauri::command]
pub(crate) async fn get_assistant_history(consent_user_id: String, before: Option<String>) -> Result<Value, WorkspaceError> {
    let token = require_workspace_token()?;
    let mut path = format!("{ASSISTANT_PATH}?view=history");
    if let Some(cursor) = before {
        if cursor.len() > 500 || !cursor.bytes().all(|value| value.is_ascii_alphanumeric() || value == b'-' || value == b'_') {
            return Err(WorkspaceError::new("INVALID_HISTORY_CURSOR", "历史位置无效，请重新恢复历史。"));
        }
        path.push_str("&before=");
        path.push_str(&cursor);
    }
    let history = api_get(&path, &token).await?;
    if history["userId"].as_str() != Some(consent_user_id.as_str()) {
        return Err(WorkspaceError::new("ASSISTANT_CONSENT_ACCOUNT_CHANGED", "账号已切换，请重新连接。"));
    }
    Ok(history)
}

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalAssistantState {
    draft: String,
    pending_analysis: Vec<String>,
    #[serde(default)]
    research_receipt: Option<LocalResearchReceipt>,
    coaching_style: Option<CoachingStyle>,
    #[serde(default)]
    encouragement_disabled: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalResearchReceipt { request_id: String, grant_at: String }

fn local_assistant_path(app: &tauri::AppHandle, user_id: &str) -> Result<std::path::PathBuf, String> {
    if !valid_request_id(user_id) { return Err("账号标识无效。".into()); }
    let directory = app.path().app_local_data_dir().map_err(|_| "无法读取本机草稿目录。")?;
    std::fs::create_dir_all(&directory).map_err(|_| "无法创建本机草稿目录。")?;
    let key = format!("{:x}", Sha256::digest(format!("{}:{user_id}", api_origin()?)));
    Ok(directory.join(format!("assistant-{key}.json")))
}

#[tauri::command]
pub(crate) fn load_assistant_local_state(app: tauri::AppHandle, user_id: String) -> Result<LocalAssistantState, String> {
    let path = local_assistant_path(&app, &user_id)?;
    if !path.exists() { return Ok(LocalAssistantState::default()); }
    serde_json::from_slice(&std::fs::read(path).map_err(|_| "无法读取本机对话草稿。")?)
        .map_err(|_| "本机对话草稿格式无效。".into())
}

#[tauri::command]
pub(crate) fn save_assistant_local_state(app: tauri::AppHandle, user_id: String, state: LocalAssistantState) -> Result<(), String> {
    if state.draft.chars().count() > MAX_INPUT || state.pending_analysis.len() > 128 ||
        state.pending_analysis.iter().any(|id| !valid_request_id(id)) ||
        state.research_receipt.as_ref().is_some_and(|receipt| !valid_request_id(&receipt.request_id) || receipt.grant_at.len() > 80) {
        return Err("本机对话草稿超出范围。".into());
    }
    std::fs::write(local_assistant_path(&app, &user_id)?, serde_json::to_vec(&state).map_err(|_| "无法保存本机草稿。")?)
        .map_err(|_| "无法保存本机对话草稿。".into())
}

#[tauri::command]
pub(crate) async fn confirm_growth_context(
    evidence_id: String, expected_revision: u32, consent_user_id: String,
) -> Result<Value, WorkspaceError> {
    if !valid_request_id(&evidence_id) {
        return Err(WorkspaceError::new("ASSISTANT_INVALID_CLIENT_STATE", "证据标识无效。"));
    }
    let token = require_workspace_token()?;
    api_write(&token, reqwest::Method::PATCH, &format!("{ASSISTANT_PATH}/evidence?id={evidence_id}"),
        json!({"expectedRevision":expected_revision,"confirmContext":true,"consentUserId":consent_user_id})).await
}

#[tauri::command]
pub(crate) async fn confirm_assistant_practice(request_id: String, proof: String, consent_user_id: String,
    complete: bool) -> Result<WorkResult, WorkspaceError> {
    if !valid_request_id(&request_id) || !valid_request_id(&consent_user_id) || proof.len() > 12_000 {
        return Err(WorkspaceError::new("ASSISTANT_INVALID_CLIENT_STATE", "实践确认参数无效。"));
    }
    let token = require_workspace_token()?;
    let response = api_write(&token, reqwest::Method::POST, ASSISTANT_PATH,
        json!({"confirmPractice": true, "consentToAI": true, "consentUserId": consent_user_id,
            "requestId": request_id, "proof": proof, "complete": complete})).await?;
    work_result(&response, request_id)
}

impl WorkRequest {
    fn to_payload(self) -> Result<Value, WorkspaceError> {
        let question = checked_question(&self.question)?;
        let local_date = checked_local_date(&self.local_date)?;
        if !valid_request_id(&self.request_id) || !valid_request_id(&self.consent_user_id)
            || self.selected_goal_id.as_deref().is_some_and(|id| !valid_request_id(id))
            || self.selected_practice.as_ref().is_some_and(|item| !valid_request_id(&item.id) || item.revision > i32::MAX as u32 - 1)
            || self.time_zone.as_deref().is_some_and(|zone| zone.is_empty() || zone.len() > 80)
            || self.timezone_offset_minutes.is_some_and(|offset| !(-840..=840).contains(&offset)) {
            return Err(WorkspaceError::new("ASSISTANT_INVALID_CLIENT_STATE", "请求身份或时区参数无效。"));
        }
        // Bind a follow-up to the saved conversation, never to its analysis receipt.
        let mut refs = Vec::new();
        for turn in &self.history {
            let id = &turn.result.request_id;
            if valid_request_id(id) && !turn.question.trim().is_empty() {
                refs.push(format!("{id}:user"));
                refs.push(format!("{id}:assistant"));
            }
        }
        let mut payload = json!({
            "message":question, "requestId":self.request_id, "localDate":local_date,
            "consentToAI":true, "consentUserId":self.consent_user_id,
            "includeGoalContext":true, "recordGrowthEvidence":self.record_growth_evidence,
            "consentToResearch":self.consent_to_research, "history":assistant_history(self.history)?,
            "practiceScope":"conversation-v1", "responseMode":"conversation"
        });
        if !refs.is_empty() { payload["historyRefs"] = json!(refs); }
        if let Some(zone) = self.time_zone { payload["timeZone"] = json!(zone); }
        if let Some(offset) = self.timezone_offset_minutes { payload["timezoneOffsetMinutes"] = json!(offset); }
        if let Some(goal_id) = self.selected_goal_id { payload["selectedGoalId"] = json!(goal_id); }
        if let Some(grant_at) = self.research_grant_at { payload["researchGrantAt"] = json!(grant_at); }
        if self.record_growth_evidence { payload["growthEvidenceScope"] = json!("history-v1"); }
        if self.personal_growth {
            payload["personalGrowthContext"] = json!("summary-v1");
            if let Some(style) = self.coaching_style { payload["coachingStyle"] = json!(style); }
        }
        if let Some(practice) = self.selected_practice { payload["selectedPractice"] = json!(practice); }
        Ok(payload)
    }
}

#[tauri::command]
pub(crate) async fn stop_assistant_generation(request_id: String) -> Result<(), WorkspaceError> {
    if !valid_request_id(&request_id) { return Err("请求标识无效。".to_owned().into()); }
    if let Some(task) = active_conversations().lock().map_err(|_| "无法停止当前回复。".to_owned())?.remove(&request_id) {
        task.abort();
    }
    Ok(())
}

#[tauri::command]
pub(crate) async fn work_on_problem(app: tauri::AppHandle, request: WorkRequest) -> Result<WorkResult, WorkspaceError> {
    let request_id = request.request_id.clone();
    let task = {
        let mut active = active_conversations().lock().map_err(|_| "无法启动当前回复。".to_owned())?;
        if active.contains_key(&request_id) {
            return Err(WorkspaceError::new("ASSISTANT_REQUEST_ALREADY_ATTEMPTED", "这条回复仍在生成，请等待或停止。"));
        }
        let task = tauri::async_runtime::spawn(stream_work_on_problem(app, request));
        active.insert(request_id.clone(), task.inner().abort_handle());
        task
    };
    let result = task.await;
    if let Ok(mut active) = active_conversations().lock() { active.remove(&request_id); }
    result.map_err(|_|WorkspaceError::new("ASSISTANT_REQUEST_CANCELLED", "已停止生成。"))?
}

async fn stream_work_on_problem(app: tauri::AppHandle, request: WorkRequest) -> Result<WorkResult, WorkspaceError> {
    let token = require_workspace_token()?;
    let research = request.consent_to_research;
    let request_id = request.request_id.clone();
    let mut payload = request.to_payload()?;
    payload["stream"] = json!(true);
    if research {
        let consent = api_get(RESEARCH_CONSENT_PATH, &token).await?;
        if consent["granted"].as_bool() != Some(true) {
            return Err(WorkspaceError::new("RESEARCH_CONSENT_REVOKED", "研究授权已撤回，请确认后再发送。"));
        }
    }
    let origin = api_origin()?;
    let mut response = client(&origin)?.post(format!("{origin}{ASSISTANT_PATH}"))
        .bearer_auth(&token).timeout(Duration::from_secs(60)).json(&payload).send().await
        .map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", account_connection_error(&origin)))?;
    let status = response.status();
    if status == reqwest::StatusCode::UNAUTHORIZED {
        let _ = clear_token_if_current(&token);
        return Err(WorkspaceError::new("UNAUTHENTICATED", "登录已过期，请重新连接账号。"));
    }
    if !status.is_success() {
        let value = read_limited_json(response).await.map_err(|message| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN",message))?;
        return Err(stream_error(value["error"]["code"].as_str()));
    }
    if !response.headers().get(reqwest::header::CONTENT_TYPE).and_then(|v|v.to_str().ok())
        .is_some_and(|value|value.contains("text/event-stream")) {
        let value = read_limited_json(response).await.map_err(|message| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN",message))?;
        return work_result(&value,request_id);
    }
    let mut buffer = Vec::new();
    let mut received = 0;
    let mut result = None;
    while let Some(chunk) = response.chunk().await.map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "回复连接中断，请查看原回执。"))? {
        received += chunk.len();
        if received > 1024 * 1024 { return Err(WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN","回复超出范围，请查看原回执。")); }
        buffer.extend_from_slice(&chunk);
        while let Some(end) = buffer.windows(2).position(|pair|pair == b"\n\n") {
            let frame: Vec<u8> = buffer.drain(..end + 2).collect();
            let (event,value) = parse_stream_frame(&frame)?;
            match event.as_str() {
                "delta" => if let Some(text) = value["text"].as_str() {
                    let _ = app.emit("assistant-stream", json!({"requestId":request_id,"text":text}));
                },
                "complete" => result = Some(value),
                "error" => return Err(stream_error(value["code"].as_str())),
                _ => {},
            }
        }
    }
    let value = result.ok_or_else(|| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "回复未完整送达，请查看原回执。"))?;
    work_result(&value, request_id)
}

fn parse_stream_frame(frame: &[u8]) -> Result<(String, Value), WorkspaceError> {
    let text = std::str::from_utf8(frame).map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN","回复编码不完整。"))?;
    let event = text.lines().find_map(|line|line.strip_prefix("event:")).unwrap_or("").trim().to_owned();
    let data = text.lines().filter_map(|line|line.strip_prefix("data:")).collect::<Vec<_>>().join("\n");
    let value = if data.trim().is_empty() { Value::Null } else {
        serde_json::from_str(&data).map_err(|_| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN","回复格式不完整。"))?
    };
    Ok((event,value))
}

fn stream_error(code: Option<&str>) -> WorkspaceError {
    match code {
        Some("ASSISTANT_REQUEST_ID_REUSED") => WorkspaceError::new("ASSISTANT_REQUEST_ID_REUSED","原请求参数已变化，请查询原回执。"),
        Some("ASSISTANT_CONSENT_ACCOUNT_CHANGED") => WorkspaceError::new("ASSISTANT_CONSENT_ACCOUNT_CHANGED","账号已变化，请重新确认。"),
        Some("ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED") => WorkspaceError::new("ASSISTANT_RESEARCH_AUTHORIZATION_CHANGED","研究授权已变化，请重新确认。"),
        Some("ASSISTANT_NOT_CONFIGURED") => WorkspaceError::new("ASSISTANT_NOT_CONFIGURED","服务器尚未配置 AI 服务。"),
        Some("AI_CAPACITY_EXCEEDED" | "AI_DAILY_LIMIT" | "RATE_LIMITED") => WorkspaceError::new("RATE_LIMITED","AI 服务繁忙，请稍后重试。"),
        _ => WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN","本次回复未完成，请重试或查看原回执。"),
    }
}

fn work_result(value: &Value, request_id: String) -> Result<WorkResult, WorkspaceError> {
    let reply = value["reply"].as_str().unwrap_or("").trim();
    if reply.is_empty() || reply.chars().count() > 32000 {
        return Err(WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "StepMark AI 返回格式不完整，请查看原回执。"));
    }
    let next_step = value["followUp"].as_str().unwrap_or("").trim();
    if next_step.chars().count() > 500 {
        return Err(WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", "StepMark AI 返回的后续问题超出范围。"));
    }
    WorkResult {
        analysis: reply.to_owned(),
        deliverable: String::new(),
        next_step: next_step.to_owned(),
        request_id,
        decision: value.get("decision").filter(|value| value.is_object()).cloned(),
        work_evidence_added: value["workEvidenceAdded"].as_u64().and_then(|count| u32::try_from(count).ok()),
        habit_changed: value["change"].is_object() || value["progress"].is_object(),
        habit_change: parse_habit_change(&value["change"]),
        encouragement: value["encouragement"].as_str().map(str::to_owned),
        growth_evidence: value.get("growthEvidence").filter(|value| value.is_object()).cloned(),
        practice_proposal: value.get("practiceProposal").filter(|value| value.is_object()).cloned(),
        practice: value.get("practice").filter(|value| value.is_object()).cloned(),
        goal_plan_proposal: value.get("goalPlanProposal").filter(|value| value.is_object()).cloned(),
        analysis_request_id: value["analysisRequestId"].as_str().map(str::to_owned),
        analysis_notice: value["analysisNotice"].as_str().map(str::to_owned),
        analysis_reply: value["analysisReply"].as_str().map(str::to_owned),
        conversation_request_id: value["conversationRequestId"].as_str().map(str::to_owned),
    }
    .validate().map_err(|message| WorkspaceError::new("ASSISTANT_STATUS_UNKNOWN", message))
}

#[tauri::command]
pub(crate) async fn confirm_goal_plan(goal_id: String, plan: Value) -> Result<Value, WorkspaceError> {
    if !super::valid_uuid(&goal_id) {
        return Err(WorkspaceError::new("REQUEST_REJECTED", "目标标识无效。"));
    }
    let token = require_workspace_token()?;
    api_write(&token, reqwest::Method::PUT, &format!("/api/v1/goals/{goal_id}/plan"), plan).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result() -> WorkResult {
        WorkResult {
            analysis: "Finding".into(),
            deliverable: String::new(),
            next_step: String::new(),
            request_id: "b82f9701-35a0-4162-9aa2-8929c4fe36a1".to_owned(),
            decision: None,
            work_evidence_added: None,
            habit_changed: false,
            habit_change: None,
            encouragement: None,
            growth_evidence: None,
            practice_proposal: None,
            practice: None,
            goal_plan_proposal: None,
            analysis_request_id: None,
            analysis_notice: None,
            analysis_reply: None,
            conversation_request_id: None,
        }
    }

    #[test]
    fn chat_preferences_accept_old_drafts_and_keep_sticker_metadata_out_of_history() {
        let old: LocalAssistantState = serde_json::from_value(json!({"draft":"草稿","pendingAnalysis":[]})).unwrap();
        assert!(old.coaching_style.is_none());
        assert!(!old.encouragement_disabled);
        let saved: LocalAssistantState = serde_json::from_value(json!({
            "draft":"草稿","pendingAnalysis":[],"coachingStyle":"steps","encouragementDisabled":true
        })).unwrap();
        let recovered = serde_json::to_value(saved).unwrap();
        assert_eq!(recovered["coachingStyle"], "steps");
        assert_eq!(recovered["encouragementDisabled"], true);
        let work = work_result(&json!({"reply":"已保存","encouragement":"highFive"}), result().request_id).unwrap();
        assert_eq!(work.encouragement.as_deref(), Some("highFive"));
        let history = assistant_history(vec![WorkTurn { question:"完成了".to_owned(),result:work }]).unwrap();
        assert_eq!(history[1]["text"], "已保存");
        assert!(history[1].get("encouragement").is_none());
    }

    #[test]
    fn maps_a_saved_habit_change_but_not_a_progress_read_to_a_record_link() {
        let habit_id = "b82f9701-35a0-4162-9aa2-8929c4fe36a1";
        let event_id = "ed40f357-7834-4ca4-9a51-7a2f7401eeab";
        let saved = work_result(&json!({"reply":"已记","change":{"kind":"opportunity_recorded","habitId":habit_id,
            "habitTitle":"先说结论","eventId":event_id}}), habit_id.to_owned()).unwrap();
        let record = saved.habit_change.unwrap();
        assert_eq!(record.habit_id, habit_id);
        assert_eq!(record.event_id.as_deref(), Some(event_id));
        let read = work_result(&json!({"reply":"进展","progress":{"habitId":habit_id}}), habit_id.to_owned()).unwrap();
        assert!(read.habit_changed);
        assert!(read.habit_change.is_none());
        assert!(parse_habit_change(&json!({"kind":"opportunity_recorded","habitTitle":"先说结论","habitId":"bad"})).is_none());
    }

    #[test]
    fn stream_frames_keep_chinese_and_do_not_treat_errors_as_replies() {
        let (event,value) = parse_stream_frame("event: delta\ndata: {\"text\":\"你好🎙️\"}\n\n".as_bytes()).unwrap();
        assert_eq!(event,"delta");
        assert_eq!(value["text"],"你好🎙️");
        let (event,value) = parse_stream_frame(b"event: error\ndata: {\"code\":\"AI_TIMEOUT\"}\n\n").unwrap();
        assert_eq!(event,"error");
        assert_eq!(stream_error(value["code"].as_str()).code,"ASSISTANT_STATUS_UNKNOWN");
    }

    #[test]
    fn history_is_ordered_and_bounded_to_the_shared_context_budget() {
        let history = (0..6).map(|index| WorkTurn {
            question: format!("Question {index}"),
            result: result(),
        }).collect();
        let messages = assistant_history(history).unwrap();
        assert_eq!(messages.len(), 12);
        assert_eq!(messages[0]["text"], "Question 0");
        assert!(messages.iter().all(|message| message["role"] != "system"));
        assert_eq!(history_text(&"界".repeat(16001)).chars().count(), 16000);
        assert!(assistant_history(Vec::new()).unwrap().is_empty());
    }

    #[test]
    fn request_ids_and_local_dates_are_strict() {
        assert!(valid_request_id(&result().request_id));
        assert!(!valid_request_id("not-a-request-id"));
        assert!(checked_local_date("2026-12-03").is_ok());
        assert!(checked_local_date("2026-12-03T00:00:00Z").is_err());
        assert!(checked_question(" ").is_err());
        assert!(checked_question(&"界".repeat(MAX_INPUT + 1)).is_err());
    }

    #[test]
    fn transport_keeps_the_original_request_and_independent_evidence_consent() {
        let base = json!({
            "question":"我核对了任务的两个结果",
            "requestId":result().request_id,
            "consentUserId":"54391549-8e89-4e16-94a6-2fcbc551b43d",
            "localDate":"2026-12-03",
            "timeZone":"Asia/Shanghai",
            "timezoneOffsetMinutes":480,
            "consentToResearch":false,
            "recordGrowthEvidence":true,
            "history":[]
        });
        let payload = |value| serde_json::from_value::<WorkRequest>(value).unwrap().to_payload().unwrap();
        let first = payload(base.clone());
        assert_eq!(first, payload(base.clone()));
        assert_eq!(first["requestId"], base["requestId"]);
        let mut second = base.clone();
        let previous = "f3ac1fdf-f7c0-4652-9ec1-25ce6a78bfef";
        second["history"] = json!([{"question":"今天做了", "result":{
            "analysis":"感觉怎么样？", "deliverable":"", "nextStep":"", "requestId":previous
        }}]);
        assert_eq!(payload(second)["historyRefs"], json!([
            format!("{previous}:user"), format!("{previous}:assistant")
        ]));
        assert_eq!(first["localDate"], base["localDate"]);
        assert_eq!(first["recordGrowthEvidence"], true);
        assert_eq!(first["consentToResearch"], false);
        assert_eq!(first["growthEvidenceScope"], "history-v1");
        assert!(first.get("personalGrowthContext").is_none());
        let mut personalized = base.clone();
        personalized["coachingStyle"] = json!("steps");
        assert!(payload(personalized.clone()).get("coachingStyle").is_none());
        personalized["personalGrowth"] = json!(true);
        personalized["selectedPractice"] = json!({ "id": result().request_id, "revision": 2 });
        let frozen = payload(personalized.clone());
        assert_eq!(frozen, payload(personalized));
        assert_eq!(frozen["personalGrowthContext"], "summary-v1");
        assert_eq!(frozen["coachingStyle"], "steps");
        assert_eq!(frozen["practiceScope"], "conversation-v1");
        assert_eq!(frozen["selectedPractice"]["revision"], 2);
        let mut off = base;
        off["recordGrowthEvidence"] = json!(false);
        assert!(payload(off).get("growthEvidenceScope").is_none());
        let receipt = work_result(&json!({"reply":"已处理", "workEvidenceAdded":0,
            "practice":{"id":result().request_id,"revision":3,"status":"completed"}}), result().request_id).unwrap();
        assert_eq!(receipt.work_evidence_added, Some(0));
        assert_eq!(receipt.practice.unwrap()["status"], "completed");
    }
}
