//! Generic, permission-scoped plugin transport. Protocols and business logic live in plugins.
use crate::{device_secrets::{Credential, DeviceSecret}, net};
use reqwest::{header::{HeaderMap, HeaderName, HeaderValue}, Client, Method, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::{BTreeMap, BTreeSet, HashMap}, sync::Mutex, time::{Duration, Instant}};
use tauri::{ipc::{Channel, JavaScriptChannelId}, AppHandle, State, WebviewWindow};

type Result<T> = std::result::Result<T, ServiceError>;
const MAX_INPUT: usize = 5 * 1024 * 1024;
const MAX_OUTPUT: usize = 8 * 1024 * 1024;
const MAX_CHUNK: usize = 64 * 1024;
const MAX_SESSIONS: usize = 24;
const MAX_PENDING: usize = 4;
const MAX_TOMBSTONES: usize = 256;
const TOMBSTONE_TTL: Duration = Duration::from_secs(300);

#[derive(Clone, Debug, Serialize)]
pub struct ServiceError { code: &'static str, message: String }
fn error(code: &'static str, message: impl Into<String>) -> ServiceError { ServiceError { code, message: message.into() } }

#[derive(Clone)]
struct Session { plugin_id: String, origins: BTreeSet<String> }

#[derive(Default)]
struct ServiceState {
    sessions: HashMap<String, Session>,
    requests: HashMap<String, tokio::task::AbortHandle>,
    cancelled: HashMap<String, Instant>,
    stopped: HashMap<String, Instant>,
}

fn remember(map: &mut HashMap<String, Instant>, id: String, now: Instant) {
    map.retain(|_, at| now.duration_since(*at) < TOMBSTONE_TTL);
    if map.len() >= MAX_TOMBSTONES {
        if let Some(oldest) = map.iter().min_by_key(|(_, at)| **at).map(|(k, _)| k.clone()) { map.remove(&oldest); }
    }
    map.insert(id, now);
}

impl ServiceState {
    fn expire(&mut self, now: Instant) {
        self.cancelled.retain(|_, at| now.duration_since(*at) < TOMBSTONE_TTL);
        self.stopped.retain(|_, at| now.duration_since(*at) < TOMBSTONE_TTL);
    }
    fn abort_session(&mut self, sid: &str) {
        let prefix = format!("{sid}/");
        self.requests.retain(|k, h| if k.starts_with(&prefix) { h.abort(); false } else { true });
    }
}

pub struct PluginServices { state: Mutex<ServiceState> }
impl PluginServices {
    pub fn new() -> Self { Self { state: Mutex::new(ServiceState::default()) } }
    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ServiceState>> {
        self.state.lock().map_err(|_| error("INTERNAL_ERROR", "插件网络状态不可用，请重启应用"))
    }
    fn session(&self, sid: &str) -> Result<Session> {
        identifier(sid, "会话 id")?;
        self.lock()?.sessions.get(sid).cloned().ok_or_else(|| error("PERMISSION_DENIED", "插件已停用或会话未获授权"))
    }
}

fn access(w: &WebviewWindow) -> Result<()> {
    if w.label() != "main" { return Err(error("PERMISSION_DENIED", "窗口无权调用插件服务")); }
    Ok(())
}
fn identifier(v: &str, label: &str) -> Result<()> {
    if v.is_empty() || v.len() > 128 || !v.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
        return Err(error("INVALID_ARGUMENT", format!("{label}无效")));
    }
    Ok(())
}
fn https_url(v: &str) -> Result<Url> {
    if v.len() > 8192 || v.trim() != v || v.contains('\\') || v.chars().any(char::is_control) { return Err(error("INVALID_ARGUMENT", "HTTPS 地址无效")); }
    let url = Url::parse(v).map_err(|_| error("INVALID_ARGUMENT", "HTTPS 地址无效"))?;
    if url.scheme() != "https" || url.host_str().is_none() || url.host_str().is_some_and(|h| h.contains('*'))
        || !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(error("INVALID_ARGUMENT", "插件网络只允许不含账号或片段的 HTTPS 地址"));
    }
    Ok(url)
}
fn canonical_origin(v: &str) -> Result<String> {
    let url = https_url(v)?;
    if !matches!(url.path(), "" | "/") || url.query().is_some() { return Err(error("INVALID_ARGUMENT", "授权地址只能包含 HTTPS 协议、主机和端口")); }
    Ok(url.origin().ascii_serialization())
}
fn check_origin(s: &Session, v: &str) -> Result<Url> {
    let url = https_url(v)?;
    if !s.origins.contains(&url.origin().ascii_serialization()) { return Err(error("PERMISSION_DENIED", "此插件尚未获准访问该 HTTPS 地址")); }
    Ok(url)
}
fn account(plugin_id: &str, id: &str) -> Result<String> {
    identifier(id, "凭据 id")?;
    Ok(format!("{:x}", Sha256::digest(format!("{plugin_id}\0{id}").as_bytes())))
}

#[tauri::command]
pub fn plugin_session_start(w: WebviewWindow, svc: State<'_, PluginServices>, session_id: String, plugin_id: String, origins: Vec<String>) -> Result<()> {
    access(&w)?; identifier(&session_id, "会话 id")?; identifier(&plugin_id, "插件 id")?;
    if origins.len() > 64 { return Err(error("LIMIT_EXCEEDED", "每个插件最多授权 64 个 HTTPS 地址")); }
    let origins = origins.iter().map(|v| canonical_origin(v)).collect::<Result<BTreeSet<_>>>()?;
    let mut st = svc.lock()?; st.expire(Instant::now());
    if st.stopped.contains_key(&session_id) { return Err(error("CANCELLED", "插件会话已经关闭")); }
    if let Some(prev) = st.sessions.get(&session_id) {
        if prev.plugin_id != plugin_id { return Err(error("PERMISSION_DENIED", "插件会话身份不一致")); }
        if !prev.origins.is_subset(&origins) { st.abort_session(&session_id); }
    } else if st.sessions.len() >= MAX_SESSIONS { return Err(error("LIMIT_EXCEEDED", "同时运行的插件数量超过限制")); }
    st.sessions.insert(session_id, Session { plugin_id, origins });
    Ok(())
}

#[tauri::command]
pub fn plugin_session_stop(w: WebviewWindow, svc: State<'_, PluginServices>, session_id: String) -> Result<()> {
    access(&w)?; identifier(&session_id, "会话 id")?;
    let mut st = svc.lock()?;
    st.sessions.remove(&session_id); st.abort_session(&session_id);
    remember(&mut st.stopped, session_id, Instant::now());
    Ok(())
}

#[tauri::command]
pub fn plugin_secret_configure(w: WebviewWindow, app: AppHandle, svc: State<'_, PluginServices>, session_id: String, id: String, origin: String, key: String) -> Result<()> {
    access(&w)?;
    let s = svc.session(&session_id)?; let origin = canonical_origin(&origin)?; check_origin(&s, &origin)?;
    if key.trim().is_empty() || key.len() > 8192 || !key.bytes().all(|b| (32..=126).contains(&b)) {
        return Err(error("INVALID_ARGUMENT", "凭据不能为空，且不能包含控制字符或超过 8192 字节"));
    }
    Credential { origin, key }.save(&app, &account(&s.plugin_id, &id)?).map_err(|m| error("INTERNAL_ERROR", m))
}

#[tauri::command]
pub fn plugin_secret_status(w: WebviewWindow, app: AppHandle, svc: State<'_, PluginServices>, session_id: String, id: String, origin: String) -> Result<bool> {
    access(&w)?;
    let s = svc.session(&session_id)?; let origin = canonical_origin(&origin)?; check_origin(&s, &origin)?;
    Ok(Credential::load(&app, &account(&s.plugin_id, &id)?).map_err(|m| error("INTERNAL_ERROR", m))?.is_some_and(|v| v.origin == origin))
}

#[tauri::command]
pub fn plugin_secret_remove(w: WebviewWindow, app: AppHandle, svc: State<'_, PluginServices>, session_id: String, id: String) -> Result<()> {
    access(&w)?;
    let s = svc.session(&session_id)?;
    Credential::remove(&app, &account(&s.plugin_id, &id)?).map_err(|m| error("INTERNAL_ERROR", m))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkCredential { id: String, header: Option<String>, prefix: Option<String> }
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NetworkRequest { url: String, method: Option<String>, #[serde(default)] headers: BTreeMap<String, String>, body: Option<String>, credential: Option<NetworkCredential> }
#[derive(Serialize)]
pub struct NetworkResponse { status: u16, headers: BTreeMap<String, String>, body: String }

fn header_name(name: &str) -> Result<HeaderName> {
    let p = HeaderName::from_bytes(name.as_bytes()).map_err(|_| error("INVALID_ARGUMENT", "HTTP 请求头名称无效"))?;
    if matches!(p.as_str(), "host" | "cookie" | "connection" | "content-length" | "transfer-encoding" | "upgrade" | "te" | "trailer" | "proxy-authorization" | "proxy-connection") {
        return Err(error("INVALID_ARGUMENT", "此 HTTP 请求头不能由插件设置"));
    }
    Ok(p)
}

fn prepare_request(app: &AppHandle, client: Client, session: &Session, req: NetworkRequest) -> Result<reqwest::RequestBuilder> {
    let url = check_origin(session, &req.url)?;
    let method = match req.method.as_deref().unwrap_or("GET") {
        "GET" => Method::GET, "POST" => Method::POST, "PUT" => Method::PUT, "PATCH" => Method::PATCH, "DELETE" => Method::DELETE,
        _ => return Err(error("INVALID_ARGUMENT", "HTTP 方法不受支持")),
    };
    if req.body.as_ref().is_some_and(|b| b.len() > MAX_INPUT) || req.headers.len() > 64
        || req.headers.iter().map(|(k, v)| k.len().saturating_add(v.len())).sum::<usize>() > 32 * 1024 {
        return Err(error("LIMIT_EXCEEDED", "HTTP 请求超过容量限制"));
    }
    let mut headers = HeaderMap::new();
    for (k, v) in req.headers {
        let name = header_name(&k)?;
        if headers.contains_key(&name) { return Err(error("INVALID_ARGUMENT", "HTTP 请求包含重复的请求头")); }
        headers.insert(name, HeaderValue::from_str(&v).map_err(|_| error("INVALID_ARGUMENT", "HTTP 请求头内容无效"))?);
    }
    if let Some(cred) = req.credential {
        let secret = Credential::load(app, &account(&session.plugin_id, &cred.id)?).map_err(|m| error("INTERNAL_ERROR", m))?
            .ok_or_else(|| error("NOT_FOUND", "请先在本设备配置此插件的凭据"))?;
        if secret.origin != url.origin().ascii_serialization() { return Err(error("PERMISSION_DENIED", "凭据绑定的 HTTPS 地址与请求不一致，请重新配置")); }
        let name = header_name(cred.header.as_deref().unwrap_or("Authorization"))?;
        let prefix = cred.prefix.as_deref().unwrap_or("Bearer ");
        if prefix.len() > 128 || prefix.bytes().any(|b| !(32..=126).contains(&b)) { return Err(error("INVALID_ARGUMENT", "凭据前缀无效")); }
        let mut val = HeaderValue::from_str(&format!("{prefix}{}", secret.key)).map_err(|_| error("INVALID_ARGUMENT", "凭据无法用于此 HTTP 请求头"))?;
        val.set_sensitive(true); headers.insert(name, val);
    }
    let mut b = client.request(method, url).timeout(Duration::from_secs(300)).headers(headers);
    if let Some(body) = req.body { b = b.body(body); }
    Ok(b)
}

fn connection_error(v: reqwest::Error) -> ServiceError {
    error("NETWORK_ERROR", if v.is_timeout() { "HTTPS 请求超时，请稍后重试" } else { "HTTPS 请求失败，请检查网络与目标地址" })
}

fn send_text(ch: &Channel<String>, mut rest: &str) -> Result<()> {
    while !rest.is_empty() {
        let mut end = rest.len().min(MAX_CHUNK);
        while !rest.is_char_boundary(end) { end -= 1; }
        ch.send(rest[..end].to_owned()).map_err(|_| error("CANCELLED", "插件页面已经关闭"))?;
        rest = &rest[end..];
    }
    Ok(())
}

async fn transfer(builder: reqwest::RequestBuilder, on_chunk: Option<Channel<String>>) -> Result<NetworkResponse> {
    let mut resp = builder.send().await.map_err(connection_error)?;
    if resp.content_length().is_some_and(|l| l > MAX_OUTPUT as u64) { return Err(error("LIMIT_EXCEEDED", "HTTPS 响应超过 8 MiB 限制")); }
    let status = resp.status().as_u16();
    let headers = resp.headers().iter().filter_map(|(n, v)| {
        (!matches!(n.as_str(), "set-cookie" | "authorization" | "proxy-authorization" | "cookie"))
            .then(|| v.to_str().ok().map(|s| (n.to_string(), s.to_owned()))).flatten()
    }).collect();
    let (mut bytes, mut received) = (Vec::new(), 0usize);
    while let Some(chunk) = resp.chunk().await.map_err(connection_error)? {
        received = received.saturating_add(chunk.len());
        if received > MAX_OUTPUT { return Err(error("LIMIT_EXCEEDED", "HTTPS 响应超过 8 MiB 限制")); }
        bytes.extend_from_slice(&chunk);
        if let Some(ch) = &on_chunk {
            let valid = match std::str::from_utf8(&bytes) {
                Ok(t) => t.len(), Err(e) if e.error_len().is_none() => e.valid_up_to(),
                Err(_) => return Err(error("NETWORK_ERROR", "HTTPS 响应不是有效的 UTF-8 文本")),
            };
            if valid > 0 {
                let text = std::str::from_utf8(&bytes[..valid]).map_err(|_| error("NETWORK_ERROR", "HTTPS 响应不是有效的 UTF-8 文本"))?;
                send_text(ch, text)?; bytes.drain(..valid);
            }
        }
    }
    Ok(NetworkResponse { status, headers, body: String::from_utf8(bytes).map_err(|_| error("NETWORK_ERROR", "HTTPS 响应不是完整的 UTF-8 文本"))? })
}

#[tauri::command]
pub async fn plugin_network_request(
    w: WebviewWindow, app: AppHandle, svc: State<'_, PluginServices>,
    session_id: String, request_id: String, request: NetworkRequest, on_chunk: Option<JavaScriptChannelId>,
) -> Result<NetworkResponse> {
    access(&w)?;
    let on_chunk = on_chunk.map(|id| id.channel_on(w.as_ref().clone()));
    identifier(&session_id, "会话 id")?; identifier(&request_id, "请求 id")?;
    let key = format!("{session_id}/{request_id}");
    let client = net::client().map_err(|m| error("INTERNAL_ERROR", m))?.clone();
    let handle = {
        let mut st = svc.lock()?; st.expire(Instant::now());
        let session = st.sessions.get(&session_id).cloned().ok_or_else(|| error("PERMISSION_DENIED", "插件已停用或会话未获授权"))?;
        if st.cancelled.contains_key(&key) { return Err(error("CANCELLED", "HTTPS 请求已取消")); }
        if st.requests.contains_key(&key) { return Err(error("CONFLICT", "HTTPS 请求 id 已存在")); }
        let count = st.requests.keys().filter(|k| k.split_once('/').and_then(|(id, _)| st.sessions.get(id)).is_some_and(|o| o.plugin_id == session.plugin_id)).count();
        if count >= MAX_PENDING { return Err(error("LIMIT_EXCEEDED", "每个插件同时最多运行 4 个 HTTPS 请求")); }
        let handle = tauri::async_runtime::spawn(transfer(prepare_request(&app, client, &session, request)?, on_chunk));
        st.requests.insert(key.clone(), handle.inner().abort_handle());
        handle
    };
    let result = handle.await;
    if let Ok(mut st) = svc.state.lock() { st.requests.remove(&key); }
    result.map_err(|_| error("CANCELLED", "HTTPS 请求已取消或插件已经停用"))?
}

#[tauri::command]
pub fn plugin_network_cancel(w: WebviewWindow, svc: State<'_, PluginServices>, session_id: String, request_id: String) -> Result<()> {
    access(&w)?; identifier(&session_id, "会话 id")?; identifier(&request_id, "请求 id")?;
    let mut st = svc.lock()?;
    let key = format!("{session_id}/{request_id}");
    if let Some(h) = st.requests.get(&key) { h.abort(); }
    remember(&mut st.cancelled, key, Instant::now());
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_https_origin_authorization() {
        assert_eq!(canonical_origin("https://EXAMPLE.com:443/").unwrap(), "https://example.com");
        for invalid in ["http://example.com", "https://*.example.com", "https://user@example.com", "https://example.com/v1", "https://example.com?x=1", "https://example.com/#x", " https://example.com"] {
            assert!(canonical_origin(invalid).is_err(), "{invalid}");
        }
        let session = Session { plugin_id: "test.plugin".into(), origins: BTreeSet::from(["https://example.com".into()]) };
        assert!(check_origin(&session, "https://example.com/v1?q=1").is_ok());
        assert!(check_origin(&session, "https://example.com.evil.test/v1").is_err());
        assert!(check_origin(&session, "https://example.com:8443/v1").is_err());
    }

    #[test]
    fn credential_accounts_are_unambiguous_and_plugin_scoped() {
        assert_ne!(account("a.b", "c").unwrap(), account("a", "b.c").unwrap());
        assert_ne!(account("first.plugin", "key").unwrap(), account("second.plugin", "key").unwrap());
        assert_eq!(account("first.plugin", "key").unwrap().len(), 64);
        assert!(account("test.plugin", "../other").is_err());
    }

    #[test]
    fn early_cancellation_and_closed_session_memory_is_bounded() {
        let mut state = ServiceState::default();
        let now = Instant::now();
        for index in 0..MAX_TOMBSTONES + 1 {
            remember(&mut state.cancelled, format!("s/r{index}"), now + Duration::from_millis(index as u64));
        }
        assert_eq!(state.cancelled.len(), MAX_TOMBSTONES);
        assert!(!state.cancelled.contains_key("s/r0"));
        remember(&mut state.stopped, "s".into(), now);
        state.expire(now + TOMBSTONE_TTL + Duration::from_secs(1));
        assert!(state.cancelled.is_empty());
        assert!(state.stopped.is_empty());
    }

    #[test]
    fn managed_and_transport_headers_cannot_be_forged() {
        for name in ["Host", "Cookie", "Content-Length", "Connection", "Proxy-Authorization", "Transfer-Encoding"] {
            assert!(header_name(name).is_err(), "{name}");
        }
        assert!(header_name("Authorization").is_ok());
        assert!(header_name("X-Api-Key").is_ok());
        assert!(header_name("invalid\r\nheader").is_err());
    }
}
