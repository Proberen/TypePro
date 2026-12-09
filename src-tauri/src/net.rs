//! Shared lazy HTTPS client, bounded body reader, and guarded redirect follower.
use reqwest::{header, Client, Response, StatusCode, Url};
use std::{
    sync::{Arc, OnceLock},
    time::Duration,
};

type Result<T> = std::result::Result<T, String>;

static HTTP_CLIENT: OnceLock<Result<Client>> = OnceLock::new();

/// Lazily builds a single rustls + webpki-roots HTTPS client on first network use (0 ms at launch).
pub fn client() -> Result<&'static Client> {
    HTTP_CLIENT
        .get_or_init(|| {
            let roots =
                rustls::RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
            let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
                rustls::crypto::ring::default_provider(),
            ))
            .with_safe_default_protocol_versions()
            .map_err(|_| "无法初始化 TLS 连接".to_string())?
            .with_root_certificates(roots)
            .with_no_client_auth();
            Client::builder()
                .tls_backend_preconfigured(tls)
                .https_only(true)
                .connect_timeout(Duration::from_secs(15))
                .redirect(reqwest::redirect::Policy::none())
                .user_agent(concat!("TypePro/", env!("CARGO_PKG_VERSION")))
                .build()
                .map_err(|_| "无法初始化网络连接".to_string())
        })
        .as_ref()
        .map_err(Clone::clone)
}

pub fn plain_https(url: &Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port_or_known_default() == Some(443)
        && url.fragment().is_none()
}

pub async fn read_bounded(
    mut response: Response,
    limit: usize,
    size_error: &str,
    conn_error: impl Fn(reqwest::Error) -> String,
) -> Result<Vec<u8>> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(size_error.into());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(&conn_error)? {
        if chunk.len() > limit.saturating_sub(bytes.len()) {
            return Err(size_error.into());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

pub async fn follow_redirects(
    start: Url,
    max_redirects: usize,
    timeout: Duration,
    allowed: impl Fn(&Url) -> bool,
    on_error: impl Fn(reqwest::Error) -> String,
    label: &str,
) -> Result<Response> {
    let client = client()?;
    let mut url = start;
    for redirects in 0..=max_redirects {
        let response = client
            .get(url.clone())
            .header(header::ACCEPT, "application/octet-stream")
            .timeout(timeout)
            .send()
            .await
            .map_err(&on_error)?;
        if response.status().is_redirection() {
            if redirects == max_redirects {
                return Err(format!("{label}下载跳转过多"));
            }
            let location = response
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
                .filter(|v| v.len() <= 8192)
                .ok_or_else(|| format!("{label}下载跳转地址无效"))?;
            let target = url
                .join(location)
                .map_err(|_| format!("{label}下载跳转地址无效"))?;
            if !allowed(&target) {
                return Err(format!("{label}下载跳转到了不受支持的地址"));
            }
            url = target;
            continue;
        }
        if response.status() != StatusCode::OK {
            return Ok(response);
        }
        return Ok(response);
    }
    Err(format!("{label}下载失败"))
}
