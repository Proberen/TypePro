use crate::{net, validate};
use reqwest::{header, StatusCode, Url};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, time::Duration};

type Result<T> = std::result::Result<T, String>;
const CATALOG_URL: &str = "https://raw.githubusercontent.com/Proberen/typepro-plugins/main/catalog-v3.json";
const MAX_CATALOG: usize = 1024 * 1024;
const MAX_PACKAGE: usize = 8 * 1024 * 1024;
const MAX_PLUGINS: usize = 500;
const PERMISSIONS: &[&str] = &[
    "notes.read", "notes.write", "editor.insert", "commands", "panels", "storage",
    "home.activity", "assistant", "editor.read", "ui", "network", "secrets", "files.pick", "files.export",
];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Catalog { pub schema_version: u8, pub updated_at: String, pub plugins: Vec<CatalogPlugin> }

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogPlugin {
    pub id: String, pub name: String, pub version: String,
    #[serde(default, deserialize_with = "optional_text", skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub api_version: u8, pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub network_origins: Vec<String>,
    pub download_url: String, pub sha256: String, pub size: usize,
}

fn optional_text<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    String::deserialize(d).map(Some)
}

#[derive(Clone, Default)]
pub struct Market;

impl Market {
    pub async fn catalog(&self) -> Result<Catalog> {
        let resp = net::client()?.get(CATALOG_URL).header(header::ACCEPT, "application/json")
            .header(header::CACHE_CONTROL, "no-cache").timeout(Duration::from_secs(60))
            .send().await.map_err(connection_error)?;
        check_status(resp.status(), true)?;
        parse_catalog(&net::read_bounded(resp, MAX_CATALOG, "插件市场响应超过容量限制", connection_error).await?)
    }
    pub async fn download(&self, id: &str, version: &str, sha256: &str) -> Result<Vec<u8>> {
        if !validate::valid_plugin_id(id) || !validate::valid_semver(version, true) || !validate::valid_sha256(sha256, true) {
            return Err("插件安装请求不正确，请刷新市场后重试".into());
        }
        let catalog = self.catalog().await?;
        self.download_pinned(select_plugin(&catalog, id, version, sha256)?).await
    }
    pub async fn restore(&self, plugin: CatalogPlugin) -> Result<Vec<u8>> {
        let raw = serde_json::to_vec(&Catalog { schema_version: 1, updated_at: chrono::Utc::now().to_rfc3339(), plugins: vec![plugin] })
            .map_err(|_| "无法读取插件恢复记录")?;
        let plugin = &parse_catalog(&raw)?.plugins[0];
        let tag = format!("plugin-{:x}", Sha256::digest(format!("{}@{}", plugin.id, plugin.version).as_bytes()));
        if plugin.download_url != format!("https://github.com/Proberen/typepro-plugins/releases/download/{tag}/{}.zip", plugin.id) {
            return Err("插件恢复地址与版本不匹配".into());
        }
        self.download_pinned(plugin).await
    }
    async fn download_pinned(&self, plugin: &CatalogPlugin) -> Result<Vec<u8>> {
        let resp = net::follow_redirects(release_url(&plugin.download_url)?, 3, Duration::from_secs(60), allowed_download_redirect, connection_error, "插件").await?;
        check_status(resp.status(), false)?;
        let bytes = net::read_bounded(resp, plugin.size, "插件市场响应超过容量限制", connection_error).await?;
        verify_package(plugin, &bytes)?;
        Ok(bytes)
    }
}

fn parse_catalog(bytes: &[u8]) -> Result<Catalog> {
    if bytes.len() > MAX_CATALOG { return Err("插件市场清单超过容量限制".into()); }
    let mut catalog: Catalog = serde_json::from_slice(bytes).map_err(|_| "插件市场清单格式不正确")?;
    if catalog.schema_version != 1 || catalog.plugins.len() > MAX_PLUGINS || catalog.updated_at.len() > 40 || chrono::DateTime::parse_from_rfc3339(&catalog.updated_at).is_err() {
        return Err("插件市场清单版本或内容不受支持".into());
    }
    let mut ids = BTreeSet::new();
    for p in &mut catalog.plugins {
        if !validate::valid_plugin_id(&p.id) || !ids.insert(p.id.clone()) || p.name.trim().is_empty() || p.name.encode_utf16().count() > 60
            || !validate::valid_semver(&p.version, true) || !matches!(p.api_version, 1 | 2 | 3)
            || (p.api_version == 1 && p.permissions.iter().any(|x| !matches!(x.as_str(), "notes.read" | "notes.write" | "editor.insert" | "commands" | "panels")))
            || (p.api_version == 2 && p.permissions.iter().any(|x| matches!(x.as_str(), "editor.read" | "ui" | "network" | "secrets" | "files.pick" | "files.export")))
            || (p.api_version == 3 && p.permissions.iter().any(|x| matches!(x.as_str(), "home.activity" | "assistant")))
            || p.description.as_ref().is_some_and(|v| v.encode_utf16().count() > 300)
            || p.permissions.iter().any(|x| !PERMISSIONS.contains(&x.as_str()))
            || !validate::valid_sha256(&p.sha256, true) || p.size == 0 || p.size > MAX_PACKAGE
        { return Err("插件市场含有无效的插件信息，请稍后刷新".into()); }
        if p.network_origins.len() > 32 || (!p.network_origins.is_empty() && (p.api_version != 3 || !p.permissions.iter().any(|x| x == "network"))) {
            return Err("插件网络权限无效".into());
        }
        let mut origins = BTreeSet::new();
        for v in &p.network_origins {
            if !origins.insert(validate::canonical_https_origin(v).map_err(|_| "插件网络来源无效")?) { return Err("插件网络来源无效".into()); }
        }
        p.network_origins = origins.into_iter().collect();
        release_url(&p.download_url)?;
        p.name = p.name.trim().to_owned();
        let mut perms = BTreeSet::new();
        p.permissions.retain(|x| perms.insert(x.clone()));
    }
    Ok(catalog)
}

fn select_plugin<'a>(catalog: &'a Catalog, id: &str, version: &str, sha256: &str) -> Result<&'a CatalogPlugin> {
    let p = catalog.plugins.iter().find(|p| p.id == id).ok_or("此插件已从市场移除，请刷新后重试")?;
    if p.version != version || p.sha256 != sha256 { return Err("此插件的发布内容已更新，请刷新市场并重新确认安装".into()); }
    Ok(p)
}

fn safe_segment(v: &str) -> bool {
    !v.is_empty() && v.len() <= 160 && v != "." && v != ".." && v.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
}

pub(crate) fn release_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).map_err(|_| "插件下载地址无效")?;
    let parts: Vec<_> = url.path().split('/').skip(1).collect();
    if value.len() > 512 || !net::plain_https(&url) || url.host_str() != Some("github.com") || url.query().is_some()
        || parts.len() != 6 || parts[..4] != ["Proberen", "typepro-plugins", "releases", "download"]
        || !safe_segment(parts[4]) || !safe_segment(parts[5]) || !parts[5].ends_with(".zip")
    { return Err("插件下载地址不属于 TypePro 插件仓库".into()); }
    Ok(url)
}

fn allowed_download_redirect(url: &Url) -> bool {
    net::plain_https(url) && match url.host_str() {
        Some("github.com") => release_url(url.as_str()).is_ok(),
        Some("release-assets.githubusercontent.com" | "objects.githubusercontent.com") => url.path().starts_with("/github-production-release-asset/"),
        _ => false,
    }
}

fn connection_error(e: reqwest::Error) -> String {
    if e.is_timeout() { "插件市场连接超时，请稍后重试" } else { "无法连接插件市场，请检查网络后重试" }.into()
}

fn check_status(status: StatusCode, catalog: bool) -> Result<()> {
    if status.is_success() { return Ok(()); }
    Err(match status.as_u16() {
        404 if catalog => "插件市场尚未发布，请稍后刷新",
        404 => "插件包尚未发布或已移除，请刷新市场后重试",
        403 | 429 => "插件市场请求受限，请稍后重试",
        500..=599 => "GitHub 服务暂不可用，请稍后重试",
        _ => "插件市场请求失败，请稍后重试",
    }.into())
}

fn verify_package(plugin: &CatalogPlugin, bytes: &[u8]) -> Result<()> {
    if bytes.len() != plugin.size || format!("{:x}", Sha256::digest(bytes)) != plugin.sha256 {
        return Err("插件包完整性校验失败，请刷新市场后重新下载".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn entry() -> Value {
        json!({
            "id":"my.date-tool", "name":"日期工具", "version":"1.0.0", "apiVersion":1,
            "permissions":["commands", "editor.insert"],
            "downloadUrl":"https://github.com/Proberen/typepro-plugins/releases/download/plugin-abc/my.date-tool.zip",
            "sha256":"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad", "size":3
        })
    }

    fn catalog(entries: Vec<Value>) -> Vec<u8> {
        serde_json::to_vec(
            &json!({"schemaVersion":1,"updatedAt":"2026-10-22T00:00:00Z","plugins":entries}),
        )
        .unwrap()
    }

    #[test]
    fn catalog_and_package_bind_to_the_confirmed_release() {
        let parsed = parse_catalog(&catalog(vec![entry()])).unwrap();
        let plugin = &parsed.plugins[0];
        assert!(select_plugin(&parsed, &plugin.id, &plugin.version, &plugin.sha256).is_ok());
        assert!(select_plugin(&parsed, &plugin.id, "1.0.1", &plugin.sha256).is_err());
        assert!(select_plugin(&parsed, &plugin.id, &plugin.version, &"0".repeat(64)).is_err());
        assert!(select_plugin(&parsed, "missing.plugin", "1.0.0", &plugin.sha256).is_err());
        assert!(verify_package(plugin, b"abc").is_ok());
        assert!(verify_package(plugin, b"abd").is_err());
        assert!(verify_package(plugin, b"ab").is_err());
    }

    #[test]
    fn catalog_rejects_duplicates_and_unsupported_metadata() {
        assert!(parse_catalog(&catalog(vec![entry(), entry()])).is_err());
        for (key, value) in [
            ("id", json!("../x")),
            ("version", json!("1.0")),
            ("version", json!("01.0.0")),
            ("version", json!("1.0.0-rc.01")),
            ("version", json!("1.0.0-a..b")),
            ("apiVersion", json!(4)),
            ("permissions", json!(["network"])),
            ("size", json!(MAX_PACKAGE + 1)),
            ("size", json!(0)),
            ("sha256", json!("F".repeat(64))),
            ("description", Value::Null),
            ("name", json!("😀".repeat(31))),
        ] {
            let mut plugin = entry();
            plugin[key] = value;
            assert!(parse_catalog(&catalog(vec![plugin])).is_err(), "{key}");
        }
        let mut plugin = entry();
        plugin["name"] = json!("  日期工具  ");
        plugin["permissions"] = json!(["commands", "commands"]);
        let parsed = parse_catalog(&catalog(vec![plugin])).unwrap();
        assert_eq!(parsed.plugins[0].name, "日期工具");
        assert_eq!(parsed.plugins[0].permissions, ["commands"]);
        let mut plugin = entry();
        plugin["apiVersion"] = json!(2);
        plugin["permissions"] = json!(["storage", "assistant", "notes.read"]);
        assert!(parse_catalog(&catalog(vec![plugin.clone()])).is_ok());
        plugin["apiVersion"] = json!(1);
        assert!(parse_catalog(&catalog(vec![plugin])).is_err());
        let mut plugin = entry();
        plugin["version"] = json!("1.0.0-rc.10");
        assert!(parse_catalog(&catalog(vec![plugin])).is_ok());
    }

    #[test]
    fn download_origin_is_fixed_and_cdn_redirects_are_bounded_to_github_assets() {
        let valid = entry()["downloadUrl"].as_str().unwrap().to_owned();
        assert!(release_url(&valid).is_ok());
        for invalid in [
            valid.replace("https:", "http:"),
            valid.replace("github.com", "127.0.0.1"),
            valid.replace("github.com", "github.com.evil.example"),
            valid.replace("github.com", "user@github.com"),
            valid.replace("github.com", "github.com:8443"),
            valid.replace("/Proberen/", "/other/"),
            valid.replace("my.date-tool.zip", "%2e%2e.zip"),
            format!("{valid}?token=anything"),
            format!("{valid}#fragment"),
        ] {
            assert!(release_url(&invalid).is_err(), "{invalid}");
        }
        for allowed in [
            "release-assets.githubusercontent.com",
            "objects.githubusercontent.com",
        ] {
            let url = Url::parse(&format!(
                "https://{allowed}/github-production-release-asset/123/456?signature=value"
            ))
            .unwrap();
            assert!(allowed_download_redirect(&url));
        }
        for invalid in [
            "https://127.0.0.1/github-production-release-asset/a/b",
            "https://release-assets.githubusercontent.com/unrelated/path",
            "https://evil.example/github-production-release-asset/a/b",
            "https://user@objects.githubusercontent.com/github-production-release-asset/a/b",
        ] {
            assert!(!allowed_download_redirect(&Url::parse(invalid).unwrap()));
        }
    }
}
