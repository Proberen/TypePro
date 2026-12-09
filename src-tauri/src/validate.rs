//! Shared zero-regex validators, MIME lookup, and atomic filesystem primitives.
use reqwest::Url;
use std::{collections::BTreeSet, fs::{self, File, OpenOptions}, io::{Read, Write}, path::Path};
use uuid::Uuid;

type Result<T> = std::result::Result<T, String>;

pub fn new_uuid() -> String { Uuid::new_v4().to_string() }

pub fn valid_id(value: &str) -> Result<()> {
    let parsed = Uuid::parse_str(value).map_err(|_| "无效的笔记标识".to_string())?;
    if parsed.to_string() != value { return Err("笔记标识必须为标准 UUID".into()); }
    Ok(())
}

pub fn valid_sha256(value: &str, lowercase_only: bool) -> bool {
    value.len() == 64 && value.bytes().all(|b| if lowercase_only { b.is_ascii_digit() || (b'a'..=b'f').contains(&b) } else { b.is_ascii_hexdigit() })
}

pub fn valid_sha1(value: &str) -> bool {
    value.len() == 40 && value.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid_plugin_id(value: &str) -> bool {
    let b = value.as_bytes();
    (3..=64).contains(&b.len()) && b[0].is_ascii_lowercase()
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"._-".contains(c))
        && !matches!(value, "__proto__" | "prototype" | "constructor")
}

pub fn valid_semver(value: &str, strict: bool) -> bool {
    if value.is_empty() || value.len() > 40 { return false; }
    let (core, pre) = value.split_once('-').map_or((value, None), |(c, p)| (c, Some(p)));
    let mut parts = core.split('.');
    for _ in 0..3 {
        let Some(p) = parts.next() else { return false };
        if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) || (strict && p.len() > 1 && p.starts_with('0')) { return false; }
    }
    if parts.next().is_some() { return false; }
    if let Some(pre) = pre {
        if pre.is_empty() { return false; }
        if strict {
            for ident in pre.split('.') {
                if ident.is_empty() || !ident.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                    || (ident.bytes().all(|b| b.is_ascii_digit()) && ident.len() > 1 && ident.starts_with('0')) { return false; }
            }
        } else if !pre.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-') { return false; }
    }
    true
}

pub fn valid_utc_timestamp(value: &str) -> bool {
    let b = value.as_bytes();
    if !(20..=24).contains(&b.len()) || b[4] != b'-' || b[7] != b'-' || b[10] != b'T' || b[13] != b':' || b[16] != b':' || *b.last().unwrap() != b'Z' { return false; }
    if ![0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18].iter().all(|&i| b[i].is_ascii_digit()) { return false; }
    if b.len() > 20 {
        let frac = &b[19..b.len() - 1];
        if !(2..=4).contains(&frac.len()) || frac[0] != b'.' || !frac[1..].iter().all(u8::is_ascii_digit) { return false; }
    }
    chrono::DateTime::parse_from_rfc3339(value).ok().is_some_and(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true).get(..19) == value.get(..19))
}

pub fn valid_plugin_path(path: &str) -> bool {
    let b = path.as_bytes();
    if b.is_empty() || b.len() > 200 || !b[0].is_ascii_alphanumeric() || !b.iter().all(|c| c.is_ascii_alphanumeric() || b"._/-".contains(c)) { return false; }
    let Some((_, ext)) = path.rsplit_once('.') else { return false };
    matches!(ext, "js" | "css" | "json" | "txt" | "md" | "svg")
        && !path.split('/').any(|p| p.is_empty() || matches!(p, "." | ".." | "__proto__" | "prototype" | "constructor"))
}

pub fn canonical_https_origin(value: &str) -> Result<String> {
    if value.contains('*') { return Err("插件网络来源无效".into()); }
    let url = Url::parse(value).map_err(|_| "插件网络来源无效")?;
    let origin = url.origin().ascii_serialization();
    if url.scheme() != "https" || url.host_str().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some() || url.path() != "/" || (value != origin && value != format!("{origin}/"))
    { return Err("插件网络来源必须为唯一 HTTPS 来源".into()); }
    Ok(origin)
}

pub fn asset_name_from_ref(reference: &str) -> Result<&str> {
    let name = reference.strip_prefix("../../assets/").ok_or("无效的附件路径")?;
    valid_asset_filename(name)?;
    Ok(name)
}

pub fn valid_asset_filename(name: &str) -> Result<()> {
    let (stem, ext) = name.rsplit_once('.').ok_or("无效的附件名称")?;
    valid_id(stem)?;
    if ext.is_empty() || ext.len() > 12 || !ext.bytes().all(|b| b.is_ascii_alphanumeric()) { return Err("无效的附件格式".into()); }
    Ok(())
}

pub fn is_asset_path(value: &str) -> bool {
    value.strip_prefix("assets/").is_some_and(|n| valid_asset_filename(n).is_ok())
}

pub fn cover_asset(cover: Option<&str>) -> Result<Option<&str>> {
    let Some(cover) = cover else { return Ok(None) };
    if matches!(cover, "preset:0" | "preset:1" | "preset:2" | "preset:3" | "preset:4" | "preset:5") { return Ok(None); }
    asset_name_from_ref(cover).map_err(|_| "无效的笔记本封面".to_string())?;
    Ok(Some(cover))
}

pub fn find_asset_references(markdown: &str) -> BTreeSet<String> {
    const PREFIX: &str = "../../assets/";
    let (mut found, bytes) = (BTreeSet::new(), markdown.as_bytes());
    for (start, _) in markdown.match_indices(PREFIX) {
        let (u, dot) = (start + PREFIX.len(), start + PREFIX.len() + 36);
        if dot + 1 >= bytes.len() || bytes[dot] != b'.' { continue; }
        if std::str::from_utf8(&bytes[u..dot]).ok().is_none_or(|s| valid_id(s).is_err()) { continue; }
        let mut end = dot + 1;
        while end < bytes.len() && end - (dot + 1) < 12 && bytes[end].is_ascii_alphanumeric() { end += 1; }
        if end > dot + 1 { found.insert(markdown[start..end].to_string()); }
    }
    found
}

pub fn mime_for_name(name: &str) -> &'static str {
    match Path::new(name).extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
        "png" => "image/png", "jpg" | "jpeg" => "image/jpeg", "gif" => "image/gif", "webp" => "image/webp",
        "svg" => "image/svg+xml", "avif" => "image/avif", "bmp" => "image/bmp", "ico" => "image/x-icon",
        "pdf" => "application/pdf", "mp4" => "video/mp4", "webm" => "video/webm", "mp3" => "audio/mpeg",
        "wav" => "audio/wav", "txt" => "text/plain; charset=utf-8", "md" | "markdown" => "text/markdown; charset=utf-8",
        "json" => "application/json", "zip" => "application/zip", _ => "application/octet-stream",
    }
}

pub fn atomic_write(path: &Path, bytes: &[u8], private: bool) -> Result<()> {
    let parent = path.parent().ok_or("无效的文件目录")?;
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let tmp = parent.join(format!(".{}.tmp", new_uuid()));
    let res = (|| {
        let mut opt = OpenOptions::new();
        opt.write(true).create_new(true);
        #[cfg(unix)]
        if private { use std::os::unix::fs::OpenOptionsExt; opt.mode(0o600); }
        let mut f = opt.open(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).and_then(|()| f.sync_all()).map_err(|e| e.to_string())?;
        fs::rename(&tmp, path).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        File::open(parent).and_then(|d| d.sync_all()).map_err(|e| e.to_string())?;
        Ok(())
    })();
    if res.is_err() { let _ = fs::remove_file(&tmp); }
    res
}

pub fn read_limited(path: &Path, max: usize) -> Result<Vec<u8>> {
    let mut f = File::open(path).map_err(|e| e.to_string())?;
    if f.metadata().map_err(|e| e.to_string())?.len() > max as u64 { return Err("文件超过容量限制".into()); }
    let mut bytes = Vec::new();
    Read::by_ref(&mut f).take(max as u64 + 1).read_to_end(&mut bytes).map_err(|e| e.to_string())?;
    if bytes.len() > max { return Err("文件超过容量限制".into()); }
    Ok(bytes)
}
