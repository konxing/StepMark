use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use rand::{rngs::OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{sync::Mutex, time::{Duration, Instant}};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
    time::timeout,
};
use url::Url;

mod ai_workspace;
mod dictation;

const CREDENTIAL_SERVICE: &str = "StepMark Desktop";
const LOCAL_ORIGIN: &str = "http://127.0.0.1:8080";
const CALLBACK_WAIT: Duration = Duration::from_secs(180);
const MAX_API_RESPONSE: usize = 256 * 1024;
const LEGACY_DESKTOP_PREFIX: &str = "sm_desktop_";
const WORKSPACE_DESKTOP_PREFIX: &str = "sm_desktop_v2.";
const ABILITY_SUMMARY_PATH: &str = "/api/v1/measurement-evidence?view=summary";
const DESKTOP_PREFERENCES: &str = "StepMark Desktop Preferences";
static CREDENTIAL_MUTATION: Mutex<()> = Mutex::new(());

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopStatus {
    api_origin: String,
    signed_in: bool,
    read_only: bool,
}

fn validate_origin(raw: &str, debug: bool) -> Result<String, String> {
    if raw == LOCAL_ORIGIN {
        return Ok(raw.to_owned());
    }
    let url = Url::parse(raw).map_err(|_| "未配置有效的 API 服务地址".to_owned())?;
    let localhost = debug && raw == "http://localhost:3000";
    if !localhost && url.scheme() != "https" {
        return Err("桌面客户端仅允许 HTTPS API".to_owned());
    }
    if url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
        || url.origin().ascii_serialization() != raw
        || (!localhost && url.port().is_some())
    {
        return Err("API 地址必须是单一 HTTPS origin".to_owned());
    }
    if !localhost {
        let host = url.host_str().unwrap_or("");
        if host == "localhost" || host.ends_with(".localhost") || host.ends_with(".local")
            || host.parse::<std::net::IpAddr>().is_ok()
        {
            return Err("正式客户端不允许本机或 IP API 地址".to_owned());
        }
    }
    Ok(raw.to_owned())
}

fn api_origin() -> Result<String, String> {
    let raw = option_env!("STEPMARK_API_ORIGIN").unwrap_or(if cfg!(debug_assertions) {
        "http://localhost:3000"
    } else {
        ""
    });
    validate_origin(raw, cfg!(debug_assertions))
}

fn client(origin: &str) -> Result<reqwest::Client, String> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .redirect(reqwest::redirect::Policy::none());
    let client = if origin.starts_with("http://") { client.no_proxy() } else { client };
    client
        .build()
        .map_err(|_| "无法初始化安全网络连接".to_owned())
}

fn credential_account(canonical_origin: &str) -> String {
    if canonical_origin == LOCAL_ORIGIN {
        return "session-local-8080".to_owned();
    }
    let digest = URL_SAFE_NO_PAD.encode(Sha256::digest(canonical_origin.as_bytes()));
    format!("session-origin-{digest}")
}

fn credential() -> Result<keyring::Entry, String> {
    let origin = api_origin()?;
    keyring::Entry::new(CREDENTIAL_SERVICE, &credential_account(&origin))
        .map_err(|_| "Windows 凭据存储不可用".to_owned())
}
fn token_has_prefix(token: &str, prefix: &str) -> bool {
    token.strip_prefix(prefix).is_some_and(|secret| secret.len() == 43 &&
        secret.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_'))
}

fn workspace_token(token: &str) -> bool {
    token_has_prefix(token, WORKSPACE_DESKTOP_PREFIX)
}

fn saved_token() -> Result<Option<String>, String> {
    match credential()?.get_password() {
        Ok(token) if workspace_token(&token) || token_has_prefix(&token, LEGACY_DESKTOP_PREFIX) => Ok(Some(token)),
        Ok(_) => Err("本机保存的登录凭据格式无效".to_owned()),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(_) => Err("无法读取 Windows 登录凭据".to_owned()),
    }
}
fn clear_token_if_current(token: &str) -> Result<bool, String> {
    let _guard = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据存储不可用".to_owned())?;
    let current = saved_token()?;
    if current.is_none() {
        return Ok(true);
    }
    if current.as_deref() != Some(token) {
        return Ok(false);
    }
    match credential()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(true),
        Err(_) => Err("无法清除 Windows 登录凭据".to_owned()),
    }
}

fn random_b64() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn callback_code(request_line: &str, state: &str) -> Option<String> {
    let mut fields = request_line.split_whitespace();
    if fields.next()? != "GET" {
        return None;
    }
    let target = fields.next()?;
    if fields.next()? != "HTTP/1.1" || fields.next().is_some() || !target.starts_with("/callback?") {
        return None;
    }
    let url = Url::parse(&format!("http://127.0.0.1{}", target)).ok()?;
    if url.path() != "/callback" || url.fragment().is_some() {
        return None;
    }
    let mut code = None;
    let mut received_state = None;
    for (key, value) in url.query_pairs() {
        match key.as_ref() {
            "code" if code.is_none() => code = Some(value.into_owned()),
            "state" if received_state.is_none() => received_state = Some(value.into_owned()),
            _ => return None,
        }
    }
    if received_state.as_deref() != Some(state) {
        return None;
    }
    let code = code?;
    if code.len() < 20 || code.len() > 2048 || !code.is_ascii() {
        return None;
    }
    Some(code)
}

async fn send_callback_page(stream: &mut tokio::net::TcpStream, success: bool) {
    let body = if success {
        "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>StepMark</title><p>已收到授权，请返回 StepMark Windows 桌面软件。</p></html>"
    } else {
        "<!doctype html><html lang=\"zh-CN\"><meta charset=\"utf-8\"><title>StepMark</title><p>无效的桌面授权请求。</p></html>"
    };
    let status = if success { "200 OK" } else { "400 Bad Request" };
    let response = format!(
        "HTTP/1.1 {}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{}",
        status,
        body.len(),
        body
    );
    let _ = stream.write_all(response.as_bytes()).await;
}

async fn wait_for_callback(listener: TcpListener, state: &str) -> Result<String, String> {
    let deadline = Instant::now() + CALLBACK_WAIT;
    loop {
        let remaining = deadline
            .checked_duration_since(Instant::now())
            .ok_or_else(|| "授权已超时，请重试".to_owned())?;
        let (mut stream, peer) = timeout(remaining, listener.accept())
            .await
            .map_err(|_| "授权已超时，请重试".to_owned())?
            .map_err(|_| "无法接收浏览器授权回调".to_owned())?;
        if !peer.ip().is_loopback() {
            continue;
        }
        let mut data = Vec::with_capacity(1024);
        loop {
            let mut chunk = [0u8; 1024];
            let n = match timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
                Ok(Ok(n)) => n,
                _ => break,
            };
            if n == 0 {
                break;
            }
            data.extend_from_slice(&chunk[..n]);
            if data.windows(2).any(|pair| pair == b"\r\n") || data.len() >= 8192 {
                break;
            }
        }
        let line = String::from_utf8_lossy(&data);
        let code = line
            .split("\r\n")
            .next()
            .and_then(|request| callback_code(request, state));
        send_callback_page(&mut stream, code.is_some()).await;
        if let Some(code) = code {
            return Ok(code);
        }
    }
}

/// Stream a bounded JSON response: Content-Length is advisory and may be absent
/// for chunked transfer encoding. Never buffer an unbounded body first.
async fn read_limited_json(mut response: reqwest::Response) -> Result<Value, String> {
    if response.content_length().unwrap_or(0) > MAX_API_RESPONSE as u64 {
        return Err("服务器响应超过安全上限".to_owned());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "读取服务器响应失败".to_owned())?
    {
        if chunk.len() > MAX_API_RESPONSE.saturating_sub(bytes.len()) {
            return Err("服务器响应超过安全上限".to_owned());
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| "服务器响应格式无效".to_owned())
}

async fn api_get(path: &str, token: &str) -> Result<Value, String> {
    let origin = api_origin()?;
    let response = client(&origin)?
        .get(format!("{}{}", origin, path))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|_| account_connection_error(&origin))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        let _ = clear_token_if_current(token);
        return Err("登录已过期，请重新连接账号".to_owned());
    }
    if !response.status().is_success() {
        return Err("服务暂时无法读取个人数据".to_owned());
    }
    read_limited_json(response).await
}

fn account_connection_error(origin: &str) -> String {
    if origin == LOCAL_ORIGIN {
        "连不上本机 StepMark，请用服务器管理器启动 127.0.0.1:8080 后重试。".to_owned()
    } else {
        "网络连接失败，请检查网络或服务器状态。".to_owned()
    }
}

#[tauri::command]
fn get_status() -> Result<DesktopStatus, String> {
    let token = saved_token()?;
    Ok(DesktopStatus {
        api_origin: api_origin()?,
        signed_in: token.is_some(),
        read_only: !token.as_deref().is_some_and(workspace_token),
    })
}

#[tauri::command]
async fn sign_in() -> Result<Value, String> {
    let origin = api_origin()?;
    let http = client(&origin)?;
    if origin == LOCAL_ORIGIN {
        let response = http.get(format!("{origin}/api/health")).send().await
            .map_err(|_| account_connection_error(&origin))?;
        let health = read_limited_json(response).await?;
        if health["service"] != "stepmark-web" || health["status"] != "ok" {
            return Err(account_connection_error(&origin));
        }
    }
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|_| "无法启动本机安全授权回调".to_owned())?;
    let port = listener
        .local_addr()
        .map_err(|_| "无法取得本机回调端口".to_owned())?
        .port();
    let redirect_uri = format!("http://127.0.0.1:{}/callback", port);
    let verifier = random_b64();
    let state = random_b64();
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
    let mut url = Url::parse(&format!("{}/api/v1/auth/desktop/authorize", origin))
        .map_err(|_| "无法创建授权地址".to_owned())?;
    url.query_pairs_mut()
        .append_pair("code_challenge", &challenge)
        .append_pair("state", &state)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", "workspace-v1");
    webbrowser::open(url.as_str()).map_err(|_| "无法打开系统默认浏览器".to_owned())?;
    let code = wait_for_callback(listener, &state).await?;
    let response = http
        .post(format!("{}/api/v1/auth/desktop/exchange", origin))
        .json(&json!({"code":code,"codeVerifier":verifier,"redirectUri":redirect_uri}))
        .send()
        .await
        .map_err(|_| "无法完成安全授权交换".to_owned())?;
    if !response.status().is_success() {
        return Err("授权码无效或已过期，请重新登录".to_owned());
    }
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Exchange {
        access_token: String,
    }
    let exchange: Exchange = response
        .json()
        .await
        .map_err(|_| "授权服务器响应格式无效".to_owned())?;
    if !workspace_token(&exchange.access_token) && !token_has_prefix(&exchange.access_token, LEGACY_DESKTOP_PREFIX) {
        return Err("授权令牌格式无效".to_owned());
    }
    // Validate the server identity before persisting the credential.
    let me = api_get("/api/v1/me", &exchange.access_token).await?;
    {
        let _guard = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据存储不可用".to_owned())?;
        credential()?.set_password(&exchange.access_token)
            .map_err(|_| "无法安全保存 Windows 登录凭据".to_owned())?;
    }
    Ok(attach_desktop_preferences(me, &exchange.access_token))
}

#[tauri::command]
async fn get_me() -> Result<Value, String> {
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    let me = api_get("/api/v1/me", &token).await?;
    Ok(attach_desktop_preferences(me, &token))
}

fn home_ability_preference(user_id: &str, name: &str) -> Result<keyring::Entry, String> {
    if !valid_uuid(user_id) {
        return Err("账号标识无效".to_owned());
    }
    let origin = api_origin()?;
    keyring::Entry::new(DESKTOP_PREFERENCES, &format!("{origin}/{name}/{user_id}"))
        .map_err(|_| "无法访问本机显示设置".to_owned())
}

fn attach_desktop_preferences(mut me: Value, token: &str) -> Value {
    let hidden = me["user"]["id"].as_str()
        .and_then(|user_id| home_ability_preference(user_id, "home-ability-visible").ok())
        .and_then(|entry| entry.get_password().ok())
        .as_deref() == Some("0");
    me["homeAbilityVisible"] = json!(!hidden);
    let selection = me["user"]["id"].as_str()
        .and_then(|user_id| home_ability_preference(user_id, "home-ability-selection").ok())
        .and_then(|entry| entry.get_password().ok())
        .and_then(|encoded| serde_json::from_str::<Vec<String>>(&encoded).ok());
    me["homeAbilitySelection"] = json!(selection);
    me["desktopWorkspace"] = json!(workspace_token(token));
    me
}

#[tauri::command]
async fn get_ability_summary() -> Result<Value, String> {
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    if !workspace_token(&token) {
        return Err("请重新授权桌面工作台".to_owned());
    }
    let summary = api_get(ABILITY_SUMMARY_PATH, &token).await?;
    if !summary.get("abilities").is_some_and(Value::is_array) {
        return Err("能力概览结果格式无效".to_owned());
    }
    if saved_token()?.as_deref() != Some(token.as_str()) {
        return Err("账号已变化，请重新读取能力概览".to_owned());
    }
    Ok(summary)
}

async fn save_home_ability_preference(user_id: String, name: &str, value: &str) -> Result<(), String> {
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    let me = api_get("/api/v1/me", &token).await?;
    let _guard = CREDENTIAL_MUTATION.lock().map_err(|_| "Windows 凭据存储不可用".to_owned())?;
    if me["user"]["id"].as_str() != Some(user_id.as_str())
        || saved_token()?.as_deref() != Some(token.as_str())
    {
        return Err("账号已变化，请重新设置".to_owned());
    }
    home_ability_preference(&user_id, name)?.set_password(value)
        .map_err(|_| "无法保存本机显示设置".to_owned())
}

#[tauri::command]
async fn set_home_ability_visibility(visible: bool, user_id: String) -> Result<(), String> {
    save_home_ability_preference(user_id, "home-ability-visible", if visible { "1" } else { "0" }).await
}

#[tauri::command]
async fn set_home_ability_selection(codes: Vec<String>, user_id: String) -> Result<(), String> {
    if codes.is_empty() || codes.len() > 6 || codes.iter().enumerate().any(|(index, code)| {
        code.is_empty() || code.len() > 40 || !code.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
            || codes[..index].contains(code)
    }) {
        return Err("请选择 1–6 项不同的能力".to_owned());
    }
    let value = json!(codes).to_string();
    save_home_ability_preference(user_id, "home-ability-selection", &value).await
}

fn habit_calendar_path(path: &str, time_zone: Option<&str>, offset: Option<i16>) -> String {
    let mut query = url::form_urlencoded::Serializer::new(String::new());
    if let Some(zone) = time_zone.filter(|zone| !zone.is_empty() && zone.len() <= 80) {
        query.append_pair("timeZone", zone);
    }
    if let Some(minutes) = offset.filter(|minutes| (-840..=840).contains(minutes)) {
        query.append_pair("timezoneOffsetMinutes", &minutes.to_string());
    }
    let query = query.finish();
    if query.is_empty() { path.to_owned() } else { format!("{path}?{query}") }
}

#[tauri::command]
async fn get_habits(time_zone: Option<String>, timezone_offset_minutes: Option<i16>) -> Result<Value, String> {
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    let path = habit_calendar_path("/api/v1/habits", time_zone.as_deref(), timezone_offset_minutes);
    let value = api_get(&path, &token).await?;
    if !value.get("habits").is_some_and(Value::is_array) {
        return Err("习惯数据格式无效".to_owned());
    }
    Ok(value)
}

fn valid_uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(position, byte)| {
            if matches!(position, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}

async fn api_patch(path: &str, token: &str, body: Value) -> Result<Value, String> {
    let origin = api_origin()?;
    let response = client(&origin)?
        .patch(format!("{}{}", origin, path))
        .bearer_auth(token)
        .json(&body)
        .send()
        .await
        .map_err(|_| account_connection_error(&origin))?;
    if response.status() == reqwest::StatusCode::UNAUTHORIZED {
        let _ = clear_token_if_current(token);
        return Err("登录已过期，请重新连接账号".to_owned());
    }
    if response.status() == reqwest::StatusCode::CONFLICT {
        return Err("目标已在其他设备更改，请刷新后重试".to_owned());
    }
    if !response.status().is_success() {
        return Err("目标状态更新未确认".to_owned());
    }
    read_limited_json(response).await
}

#[tauri::command]
async fn get_goals(offset: Option<u32>) -> Result<Value, String> {
    let offset = offset.unwrap_or(0);
    if offset > 100_000 {
        return Err("目标分页参数无效".to_owned());
    }
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    let value = api_get(&format!("/api/v1/goals?offset={offset}"), &token).await?;
    if !value.get("items").is_some_and(Value::is_array) {
        return Err("目标数据格式无效".to_owned());
    }
    Ok(value)
}

#[tauri::command]
async fn get_goal_detail(goal_id: String) -> Result<Value, String> {
    if !valid_uuid(&goal_id) {
        return Err("目标标识无效".to_owned());
    }
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    api_get(&format!("/api/v1/goals/{goal_id}"), &token).await
}

#[tauri::command]
async fn set_goal_status(
    goal_id: String,
    status: String,
    expected_revision: i64,
) -> Result<Value, String> {
    if !valid_uuid(&goal_id) {
        return Err("目标标识无效".to_owned());
    }
    let allowed = ["PENDING", "ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED"];
    if !allowed.contains(&status.as_str()) {
        return Err("目标状态无效".to_owned());
    }
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    api_patch(
        &format!("/api/v1/goals/{goal_id}"),
        &token,
        serde_json::json!({ "expectedRevision": expected_revision, "status": status }),
    )
    .await
}

fn habit_detail_path(habit_id: &str, detail: &str) -> Result<String, String> {
    let valid = habit_id.len() == 36 && habit_id.bytes().enumerate().all(|(position, byte)| {
        if matches!(position, 8 | 13 | 18 | 23) { byte == b'-' } else { byte.is_ascii_hexdigit() }
    });
    if !valid {
        return Err("习惯标识无效".to_owned());
    }
    Ok(format!("/api/v1/habits/{habit_id}/{detail}"))
}

async fn get_own_habit_detail(habit_id: String, detail: &str) -> Result<Value, String> {
    let path = habit_detail_path(&habit_id, detail)?;
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    api_get(&path, &token).await
}

#[tauri::command]
async fn get_habit_progress(habit_id: String, time_zone: Option<String>, timezone_offset_minutes: Option<i16>) -> Result<Value, String> {
    let path = habit_detail_path(&habit_id, "progress")?;
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    api_get(&habit_calendar_path(&path, time_zone.as_deref(), timezone_offset_minutes), &token).await
}

#[tauri::command]
async fn get_habit_training(habit_id: String) -> Result<Value, String> {
    get_own_habit_detail(habit_id, "training").await
}

#[tauri::command]
async fn get_habit_records(habit_id: String) -> Result<Value, String> {
    let reflections_path = habit_detail_path(&habit_id, "reflections")?;
    let token = saved_token()?.ok_or_else(|| "请先连接账号".to_owned())?;
    if !workspace_token(&token) {
        return Err("当前凭据只可读取习惯。请在连接设置中重新授权桌面工作台。".to_owned());
    }
    let events = api_get(&format!("/api/v1/observations?habitId={habit_id}"), &token).await?;
    let reflections = api_get(&reflections_path, &token).await?;
    if !events.get("events").is_some_and(Value::is_array)
        || !reflections.get("reflections").is_some_and(Value::is_array) {
        return Err("习惯记录格式无效".to_owned());
    }
    Ok(json!({ "events": events["events"], "reflections": reflections["reflections"] }))
}

#[tauri::command]
fn open_goal_workspace(goal_id: Option<String>) -> Result<(), String> {
    let fragment = match goal_id {
        Some(id) if valid_uuid(&id) => format!("goal-{id}"),
        Some(_) => return Err("目标标识无效".to_owned()),
        None => "goals".to_owned(),
    };
    webbrowser::open(&format!("{}/dashboard#{fragment}", api_origin()?))
        .map(|_| ())
        .map_err(|_| "无法打开目标工作区".to_owned())
}

#[tauri::command]
fn open_assessments() -> Result<(), String> {
    webbrowser::open(&format!("{}/practice", api_origin()?))
        .map(|_| ())
        .map_err(|_| "无法打开网页练习".to_owned())
}

#[tauri::command]
fn open_ability_workspace() -> Result<(), String> {
    webbrowser::open(&format!("{}/dashboard#assessment-records", api_origin()?))
        .map(|_| ())
        .map_err(|_| "无法打开网页能力详情".to_owned())
}

#[tauri::command]
fn open_growth_practices() -> Result<(), String> {
    webbrowser::open(&format!("{}/growth", api_origin()?))
        .map(|_| ())
        .map_err(|_| "无法打开成长实践".to_owned())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LogoutResult {
    local_cleared: bool,
    server_revoked: bool,
}

#[tauri::command]
async fn sign_out() -> Result<LogoutResult, String> {
    let token = saved_token()?;
    let mut server_revoked = token.is_none();
    if let Some(ref token) = token {
        if let Ok(origin) = api_origin() {
            if let Ok(http) = client(&origin) {
                if let Ok(response) = http
                    .post(format!("{}/api/v1/auth/desktop/logout", origin))
                    .bearer_auth(token)
                    .send()
                    .await
                {
                    server_revoked = response.status().is_success()
                        || response.status() == reqwest::StatusCode::UNAUTHORIZED;
                }
            }
        }
    }
    let local_cleared = if let Some(ref token) = token {
        clear_token_if_current(token)?
    } else {
        true
    };
    Ok(LogoutResult {
        local_cleared,
        server_revoked,
    })
}

pub fn run() {
    tauri::Builder::default()
        .manage(dictation::Dictation::default())
        .invoke_handler(tauri::generate_handler![
            get_status,
            sign_in,
            get_me,
            get_ability_summary,
            set_home_ability_visibility,
            set_home_ability_selection,
            get_habits,
            get_habit_progress,
            get_habit_training,
            get_habit_records,
            get_goals,
            get_goal_detail,
            set_goal_status,
            open_goal_workspace,
            open_assessments,
            open_ability_workspace,
            sign_out,
            ai_workspace::assistant_status,
            ai_workspace::set_personal_growth_preference,
            ai_workspace::set_research_consent,
            ai_workspace::get_assistant_receipt,
            ai_workspace::get_assistant_history,
            ai_workspace::load_assistant_local_state,
            ai_workspace::save_assistant_local_state,
            ai_workspace::confirm_growth_context,
            ai_workspace::confirm_assistant_practice,
            ai_workspace::confirm_goal_plan,
            open_growth_practices,
            ai_workspace::work_on_problem,
            ai_workspace::stop_assistant_generation,
            dictation::start_dictation,
            dictation::stop_dictation
        ])
        .run(tauri::generate_context!())
        .expect("StepMark desktop initialization failed");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn habit_detail_rejects_non_uuid_path_input() {
        let habit_id = "62b35707-c002-4539-9564-a2da0ccd37c9";
        assert_eq!(habit_detail_path(habit_id, "progress").unwrap(),
            format!("/api/v1/habits/{habit_id}/progress"));
        assert!(habit_detail_path("../settings?all", "training").is_err());
        assert!(habit_detail_path("62b35707-c002-4539-9564-a2da0ccd37cx", "progress").is_err());
    }

    #[test]
    fn release_accepts_the_exact_local_origin_or_an_explicit_https_origin() {
        assert!(validate_origin("https://api.stepmark.example", false).is_ok());
        assert_eq!(validate_origin(LOCAL_ORIGIN, false).unwrap(), LOCAL_ORIGIN);
        for raw in [
            "",
            "http://api.stepmark.example",
            "https://api.stepmark.example/path",
            "https://api.stepmark.example?x=1",
            "https://user:pass@api.stepmark.example",
            "https://localhost",
            "https://127.0.0.1",
            "http://127.0.0.1:8081",
            "http://127.0.0.1:8080/",
            "http://192.168.1.20:8080",
            "https://api.stepmark.example.evil.test:444",
        ] {
            assert!(validate_origin(raw, false).is_err(), "{}", raw);
        }
        assert!(validate_origin("http://localhost:3000", true).is_ok());
        assert!(validate_origin("http://localhost:3000", false).is_err());
    }

    #[test]
    fn credentials_are_stable_per_validated_origin_and_keep_the_local_slot() {
        let origin_a = validate_origin("https://a.stepmark.example", false).unwrap();
        let origin_b = validate_origin("https://b.stepmark.example", false).unwrap();
        let local = validate_origin(LOCAL_ORIGIN, false).unwrap();
        let key_a = credential_account(&origin_a);
        let key_b = credential_account(&origin_b);
        assert_eq!(key_a, credential_account(&validate_origin(&origin_a, false).unwrap()));
        assert_ne!(key_a, key_b);
        assert!(key_a.starts_with("session-origin-"));
        assert!(key_b.starts_with("session-origin-"));
        assert_eq!(credential_account(&local), "session-local-8080");
    }

    #[test]
    fn callback_requires_exact_state_path_and_single_code() {
        let state = random_b64();
        let line = format!("GET /callback?code=abc123abc123abc123abc123&state={} HTTP/1.1", state);
        assert_eq!(callback_code(&line, &state).as_deref(), Some("abc123abc123abc123abc123"));
        assert!(callback_code(&line, "wrong").is_none());
        assert!(callback_code("POST /callback?code=abc HTTP/1.1", &state).is_none());
        assert!(callback_code("GET /callback?code=x&code=y&state=z HTTP/1.1", "z").is_none());
        assert!(callback_code("GET /other?code=x&state=z HTTP/1.1", "z").is_none());
    }

    #[test]
    fn chunked_api_response_is_bounded_without_content_length() {
        tauri::async_runtime::block_on(async {
            let listener = TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
            let address = listener.local_addr().unwrap();
            let server = tokio::spawn(async move {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0u8; 1024];
                let _ = stream.read(&mut request).await;
                let _ = stream.write_all(
                    b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
                ).await;
                for size in [180 * 1024, 90 * 1024] {
                    let payload = vec![b'x'; size];
                    let _ = stream.write_all(format!("{size:X}\r\n").as_bytes()).await;
                    let _ = stream.write_all(&payload).await;
                    let _ = stream.write_all(b"\r\n").await;
                }
                let _ = stream.write_all(b"0\r\n\r\n").await;
            });
            let response = reqwest::Client::new()
                .get(format!("http://{address}"))
                .send()
                .await
                .unwrap();
            let result = timeout(Duration::from_secs(10), read_limited_json(response))
                .await
                .expect("bounded response reader timed out");
            assert!(result.unwrap_err().contains("超过安全上限"));
            server.await.unwrap();
        });
    }
}
