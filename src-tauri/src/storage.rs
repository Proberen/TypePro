use crate::{plugin_market, validate};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use std::{collections::{BTreeMap, BTreeSet}, fs::{self, File}, io::{Cursor, Read, Write}, path::{Path, PathBuf}};
use zip::{write::SimpleFileOptions, ZipArchive, ZipWriter};

type Result<T> = std::result::Result<T, String>;
const MAX_TRANSFER: usize = 128 * 1024 * 1024;
const MAX_TOTAL: u64 = 256 * 1024 * 1024;
const MAX_DOC: usize = 16 * 1024 * 1024;
const MAX_ASSET: usize = 32 * 1024 * 1024;
const MAX_FILES: usize = 10_000;
pub(crate) const MAX_EXTENSIONS: usize = 32 * 1024 * 1024;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Document { pub id: String, pub title: String, pub markdown: String, pub updated_at: String }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Notebook { pub id: String, pub name: String, #[serde(default, skip_serializing_if = "Option::is_none")] pub cover: Option<String>, pub documents: Vec<Document> }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginManifest {
    pub id: String, pub name: String, pub version: String,
    #[serde(skip_serializing_if = "Option::is_none")] pub description: Option<String>,
    pub api_version: u8, pub permissions: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")] pub network_origins: Vec<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct PluginMarket { pub sha256: String, pub size: usize, #[serde(rename = "downloadUrl")] pub download_url: String }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Plugin {
    pub manifest: PluginManifest, pub code: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")] pub files: BTreeMap<String, String>,
    pub enabled: bool, #[serde(default, skip_serializing_if = "Option::is_none")] pub market: Option<PluginMarket>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExtensionEntry {
    pub plugin_id: String, pub key: String, pub value: serde_json::Value, pub updated_at: String, pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub deleted: Option<bool>,
}
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PluginInstallation {
    pub id: String, pub manifest: PluginManifest, pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub files: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub size: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub download_url: Option<String>,
    pub updated_at: String, pub device_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub deleted: Option<bool>,
}
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct ExtensionState { pub entries: Vec<ExtensionEntry>, pub installs: Vec<PluginInstallation> }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct Workspace {
    pub version: u8, pub notebooks: Vec<Notebook>, pub plugins: Vec<Plugin>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub extensions: Option<ExtensionState>,
}
impl Default for Workspace { fn default() -> Self { Self { version: 1, notebooks: vec![], plugins: vec![], extensions: None } } }
#[derive(Serialize)]
pub struct TransferFile { pub name: String, pub bytes: Vec<u8> }
#[derive(Serialize)]
pub struct Asset { pub path: String, pub url: String }
#[derive(Clone, Debug)]
pub struct SyncFile { pub path: String, pub bytes: Vec<u8> }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NotebookLocation { pub path: String, pub custom: bool }
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Locations { version: u8, notebooks: BTreeMap<String, PathBuf> }
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct LocationOwner { version: u8, notebook: String }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DocumentIndex { pub id: String, pub title: String, pub updated_at: String }
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct NotebookIndex { pub id: String, pub name: String, #[serde(default, skip_serializing_if = "Option::is_none")] pub cover: Option<String>, pub documents: Vec<DocumentIndex> }
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VaultIndex {
    pub version: u8, pub notebooks: Vec<NotebookIndex>,
    #[serde(default)] pub plugins: Vec<Plugin>,
    #[serde(default, skip_serializing_if = "Option::is_none")] pub extensions: Option<ExtensionState>,
}
impl Default for VaultIndex { fn default() -> Self { Self { version: 1, notebooks: vec![], plugins: vec![], extensions: None } } }
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest { format: String, version: u8, notebooks: Vec<NotebookIndex> }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit { pub id: String, pub notebook_id: String, pub notebook: String, pub title: String, pub updated_at: String, pub snippet: String, pub match_in_body: bool }
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchResult { pub results: Vec<SearchHit>, pub has_more: bool }

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase")]
pub enum VaultOp {
    CreateNotebook { id: String, name: String, cover: Option<String> },
    RenameNotebook { #[serde(rename = "notebookId")] notebook_id: String, name: String },
    SetCover { #[serde(rename = "notebookId")] notebook_id: String, cover: Option<String> },
    DeleteNotebook { #[serde(rename = "notebookId")] notebook_id: String },
    CreateDocument { #[serde(rename = "notebookId")] notebook_id: String, id: String, title: String, markdown: String, #[serde(rename = "updatedAt")] updated_at: String },
    MoveDocument { #[serde(rename = "fromNotebookId")] from_notebook_id: String, #[serde(rename = "toNotebookId")] to_notebook_id: String, #[serde(rename = "documentId")] document_id: String },
    ReorderDocument {
        #[serde(rename = "notebookId")] notebook_id: String,
        #[serde(rename = "documentId")] document_id: String,
        #[serde(rename = "targetId")] target_id: String,
        after: bool,
    },
    DeleteDocument { #[serde(rename = "notebookId")] notebook_id: String, #[serde(rename = "documentId")] document_id: String },
    SavePlugins { plugins: Vec<Plugin>, extensions: Option<ExtensionState> },
    SaveExtensions { extensions: Option<ExtensionState> },
    PutExtensionEntry { entry: ExtensionEntry },
    RemoveExtensionEntry { #[serde(rename = "pluginId")] plugin_id: String, key: String, #[serde(rename = "updatedAt")] updated_at: String, #[serde(rename = "deviceId")] device_id: String },
}

pub struct Storage { pub root: PathBuf }

fn err(e: impl std::fmt::Display) -> String { e.to_string() }
fn id() -> String { validate::new_uuid() }
fn valid_id(value: &str) -> Result<()> { validate::valid_id(value) }
fn document_path(notebook: &str, document: &str) -> String { format!("notebooks/{notebook}/{document}.md") }
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> { validate::atomic_write(path, bytes, false) }
fn read_limited(path: &Path, max: usize) -> Result<Vec<u8>> { validate::read_limited(path, max) }
fn asset_name(reference: &str) -> Result<&str> { validate::asset_name_from_ref(reference) }
fn asset_references(markdown: &str) -> BTreeSet<String> { validate::find_asset_references(markdown) }
fn cover_asset(cover: Option<&str>) -> Result<Option<&str>> { validate::cover_asset(cover) }
fn extension(name: &str) -> String {
    Path::new(name).extension().and_then(|e| e.to_str())
        .filter(|e| !e.is_empty() && e.len() <= 12 && e.bytes().all(|b| b.is_ascii_alphanumeric()))
        .unwrap_or("bin").to_ascii_lowercase()
}
fn data_uri(name: &str, bytes: &[u8]) -> String { format!("data:{};base64,{}", validate::mime_for_name(name), STANDARD.encode(bytes)) }
pub fn asset_protocol_url(name: &str) -> String {
    if cfg!(target_os = "android") { format!("http://typepro-asset.localhost/{name}") } else { format!("typepro-asset://localhost/{name}") }
}
fn filename(title: &str) -> String {
    let name: String = title.chars().filter(|c| !c.is_control() && !"/\\:*?\"<>|".contains(*c)).take(80).collect();
    if name.trim().is_empty() { "未命名".into() } else { name.trim().to_string() }
}

fn checked_path(root: &Path, relative: &Path) -> Result<PathBuf> {
    let mut path = root.to_path_buf();
    for component in relative.components() {
        let std::path::Component::Normal(c) = component else { return Err("存储路径不能包含跳转目录".into()) };
        path.push(c);
        match fs::symlink_metadata(&path) {
            Ok(m) if m.file_type().is_symlink() => return Err("笔记存储目录中不能使用符号链接".into()),
            Ok(_) => (),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
            Err(e) => return Err(err(e)),
        }
    }
    Ok(path)
}

#[cfg(not(target_os = "android"))]
fn publish_new_file(source: &Path, target: &Path) -> std::io::Result<()> { fs::hard_link(source, target) }
#[cfg(target_os = "android")]
fn publish_new_file(source: &Path, target: &Path) -> std::io::Result<()> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let (s, t) = (CString::new(source.as_os_str().as_bytes())?, CString::new(target.as_os_str().as_bytes())?);
    let r = unsafe { libc::syscall(libc::SYS_renameat2, libc::AT_FDCWD, s.as_ptr(), libc::AT_FDCWD, t.as_ptr(), libc::RENAME_NOREPLACE) };
    if r == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

fn extension_time(value: &str, device: &str) -> Result<()> {
    valid_id(device)?;
    if !validate::valid_utc_timestamp(value) { return Err("插件同步时间无效".into()); }
    Ok(())
}
fn extension_json(value: &serde_json::Value, depth: usize) -> Result<()> {
    if depth > 64 { return Err("插件数据嵌套过深".into()); }
    match value {
        serde_json::Value::Array(items) => for i in items { extension_json(i, depth + 1)?; },
        serde_json::Value::Object(items) => for (k, i) in items {
            if matches!(k.as_str(), "__proto__" | "prototype" | "constructor") { return Err("插件数据含保留字段".into()); }
            extension_json(i, depth + 1)?;
        },
        _ => {}
    }
    Ok(())
}
fn validate_extension_entry(entry: &ExtensionEntry) -> Result<()> {
    let key = entry.key.as_bytes();
    if !validate::valid_plugin_id(&entry.plugin_id) || key.is_empty() || key.len() > 128 || !key[0].is_ascii_alphanumeric()
        || !key.iter().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(b))
        || matches!(entry.key.as_str(), "__proto__" | "prototype" | "constructor")
        || (entry.deleted == Some(true) && !entry.value.is_null())
    { return Err("插件同步数据无效或重复".into()); }
    extension_time(&entry.updated_at, &entry.device_id)?;
    extension_json(&entry.value, 0)
}
fn validate_plugin_manifest(m: &PluginManifest) -> Result<()> {
    if !validate::valid_plugin_id(&m.id) || m.name.trim().is_empty() || m.name.chars().count() > 60
        || !validate::valid_semver(&m.version, false) || ![1, 2, 3].contains(&m.api_version)
        || m.description.as_ref().is_some_and(|s| s.chars().count() > 300) || m.permissions.len() > 64
    { return Err("同步插件清单无效".into()); }
    if m.network_origins.len() > 32 || (!m.network_origins.is_empty() && (m.api_version != 3 || !m.permissions.iter().any(|p| p == "network"))) {
        return Err("同步插件网络来源无效".into());
    }
    let mut origins = BTreeSet::new();
    for v in &m.network_origins { if !origins.insert(validate::canonical_https_origin(v)?) { return Err("插件网络来源必须为唯一 HTTPS 来源".into()); } }
    if serde_json::to_vec(m).map_err(err)?.len() > 16 * 1024 { return Err("插件清单超过 16 KiB".into()); }
    let mut perms = BTreeSet::new();
    for p in &m.permissions {
        if p.is_empty() || p.len() > 64 || !p.as_bytes()[0].is_ascii_lowercase()
            || !p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b".-".contains(&b)) || !perms.insert(p)
        { return Err("同步插件权限无效".into()); }
    }
    Ok(())
}
fn validate_plugin_files(files: &BTreeMap<String, String>, api_version: u8, code: &str, m: &PluginManifest) -> Result<()> {
    if files.len() > 126 || (!files.is_empty() && api_version != 3) { return Err("插件资源需要 API 3 且最多 126 个文件".into()); }
    let mut total = code.len() + serde_json::to_vec(m).map_err(err)?.len();
    for (p, v) in files {
        if !validate::valid_plugin_path(p) || v.len() > 4 * 1024 * 1024 { return Err("插件资源路径或大小无效".into()); }
        total = total.saturating_add(v.len());
    }
    if total > 8 * 1024 * 1024 { return Err("插件内容超过 8 MiB".into()); }
    Ok(())
}
fn validate_plugins(plugins: &[Plugin]) -> Result<()> {
    if plugins.len() > 100 { return Err("插件数量过多".into()); }
    let mut ids = BTreeSet::new();
    for p in plugins {
        validate_plugin_manifest(&p.manifest)?;
        validate_plugin_files(&p.files, p.manifest.api_version, &p.code, &p.manifest)?;
        if p.code.len() > 512 * 1024 || !ids.insert(&p.manifest.id) { return Err("插件记录无效".into()); }
    }
    Ok(())
}
pub(crate) fn validate_extensions(state: &ExtensionState) -> Result<()> {
    if state.entries.len() > 20000 || state.installs.len() > 128 || serde_json::to_vec(state).map_err(err)?.len() > MAX_EXTENSIONS {
        return Err("插件数据超过同步容量限制".into());
    }
    let mut entries = BTreeSet::new();
    for e in &state.entries {
        if !entries.insert((&e.plugin_id, &e.key)) { return Err("插件同步数据无效或重复".into()); }
        validate_extension_entry(e)?;
    }
    let mut installs = BTreeSet::new();
    for inst in &state.installs {
        validate_plugin_manifest(&inst.manifest)?;
        extension_time(&inst.updated_at, &inst.device_id)?;
        if inst.id != inst.manifest.id || !installs.insert(&inst.id) { return Err("插件安装记录无效或重复".into()); }
        match inst.source.as_str() {
            "local" => {
                let code = inst.code.as_deref().ok_or("本地插件缺少代码")?;
                if let Some(files) = &inst.files { validate_plugin_files(files, inst.manifest.api_version, code, &inst.manifest)?; }
                if code.len() > 512 * 1024 || (inst.deleted != Some(true) && code.trim().is_empty())
                    || inst.sha256.is_some() || inst.size.is_some() || inst.download_url.is_some()
                { return Err("本地插件同步信息无效".into()); }
            }
            "market" => {
                let hash = inst.sha256.as_deref().ok_or("市场插件缺少校验信息")?;
                plugin_market::release_url(inst.download_url.as_deref().ok_or("市场插件缺少下载地址")?).map_err(|_| "市场插件同步信息无效")?;
                if inst.code.is_some() || inst.files.is_some() || !validate::valid_sha256(hash, true) || !inst.size.is_some_and(|s| s > 0 && s <= 8 * 1024 * 1024) {
                    return Err("市场插件同步信息无效".into());
                }
            }
            _ => return Err("插件来源无效".into()),
        }
    }
    Ok(())
}
fn index_of(workspace: &Workspace) -> Vec<NotebookIndex> {
    workspace.notebooks.iter().map(|n| NotebookIndex {
        id: n.id.clone(), name: n.name.clone(), cover: n.cover.clone(),
        documents: n.documents.iter().map(|d| DocumentIndex { id: d.id.clone(), title: d.title.clone(), updated_at: d.updated_at.clone() }).collect(),
    }).collect()
}
pub(crate) fn validate(ws: &Workspace) -> Result<()> {
    if ws.version != 1 { return Err("不支持的笔记版本".into()); }
    if ws.notebooks.len() > 1000 { return Err("笔记本数量过多".into()); }
    let (mut ids, mut count, mut total) = (BTreeSet::new(), 0usize, 0usize);
    for nb in &ws.notebooks {
        valid_id(&nb.id)?; cover_asset(nb.cover.as_deref())?;
        if !ids.insert(&nb.id) || nb.name.len() > 1024 { return Err("笔记本标识重复或名称过长".into()); }
        for d in &nb.documents {
            valid_id(&d.id)?; count += 1; total += d.markdown.len();
            if !ids.insert(&d.id) || d.title.len() > 1024 || d.updated_at.len() > 128 { return Err("文档标识重复或标题过长".into()); }
            if d.markdown.len() > MAX_DOC { return Err("单篇文档不能超过 16 MB".into()); }
        }
    }
    if count > 5000 || total as u64 > MAX_TOTAL { return Err("笔记库超过容量限制".into()); }
    validate_plugins(&ws.plugins)?;
    if let Some(ext) = &ws.extensions { validate_extensions(ext)?; }
    Ok(())
}
fn notebook_references(nb: &Notebook) -> Result<BTreeSet<String>> {
    let mut refs = BTreeSet::new();
    if let Some(c) = cover_asset(nb.cover.as_deref())? { refs.insert(c.to_string()); }
    for d in &nb.documents { refs.extend(asset_references(&d.markdown)); }
    Ok(refs)
}
fn check_zip_count(count: usize) -> Result<()> {
    if count > MAX_FILES { return Err("ZIP 文件数量过多".into()); }
    Ok(())
}
fn zip_total(previous: u64, size: u64) -> Result<u64> {
    let total = previous.checked_add(size).ok_or("ZIP 容量溢出")?;
    if size > MAX_ASSET as u64 { return Err("ZIP 单个文件超过 32 MB".into()); }
    if total > MAX_TOTAL { return Err("ZIP 解压内容超过 256 MB，请分笔记本导出".into()); }
    Ok(total)
}
fn make_snippet(markdown: &str, needle_lower: &str) -> Option<String> {
    let lower = markdown.to_lowercase();
    let prefix = lower[..lower.find(needle_lower)?].chars().count();
    let width = needle_lower.chars().count();
    let len = markdown.chars().count();
    let (first, last) = if lower.chars().count() == len {
        (prefix, prefix + width)
    } else {
        // One original character can span multiple lowercase characters, e.g. İ → i + ◌̇.
        let mut matched = markdown.chars().enumerate()
            .flat_map(|(index, ch)| ch.to_lowercase().map(move |_| index))
            .skip(prefix).take(width);
        let first = matched.next()?;
        (first, matched.last().unwrap_or(first) + 1)
    };
    let (start, end) = (first.saturating_sub(36), (last + 84).min(len));
    let snippet = markdown.chars().skip(start).take(end - start).collect::<String>();
    let clean = snippet.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut out = String::new();
    if start > 0 { out.push('…'); }
    out.push_str(&clean);
    if end < len { out.push('…'); }
    Some(out.chars().take(280).collect())
}

impl Storage {
    pub fn new(root: PathBuf) -> Self { Self { root: fs::canonicalize(&root).unwrap_or(root) } }
    fn locations(&self) -> Result<Locations> {
        let path = checked_path(&self.root, Path::new("locations.json"))?;
        if !path.exists() { return Ok(Locations { version: 1, ..Locations::default() }); }
        let loc: Locations = serde_json::from_slice(&read_limited(&path, 1024 * 1024)?).map_err(|e| format!("本机目录设置无法读取，已保留原文件：{e}"))?;
        if loc.version != 1 || loc.notebooks.len() > 1000 { return Err("不支持的本机目录设置".into()); }
        for (nb, p) in &loc.notebooks {
            valid_id(nb)?;
            if !p.is_absolute() { return Err("本机目录设置中包含无效路径".into()); }
        }
        Ok(loc)
    }
    fn notebook_root(&self, notebook: &str, locations: &Locations) -> Result<PathBuf> {
        let Some(path) = locations.notebooks.get(notebook) else { return Ok(self.root.clone()) };
        if &fs::canonicalize(path).map_err(|e| format!("笔记目录不可用：{}（{e}）", path.display()))? != path {
            return Err("笔记目录位置已变化，请恢复原目录后重试".into());
        }
        let owner: LocationOwner = serde_json::from_slice(&read_limited(&checked_path(path, Path::new(".typepro-notebook.json"))?, 4096)?)
            .map_err(|_| "笔记目录标识损坏，已保留原文件".to_string())?;
        if owner.version != 1 || owner.notebook != notebook { return Err("笔记目录与当前笔记不匹配，已保留原文件".into()); }
        Ok(path.clone())
    }
    fn asset_bytes(&self, reference: &str, locations: &Locations) -> Result<Vec<u8>> {
        self.find_asset(reference, locations)?.ok_or_else(|| format!("找不到笔记引用的附件：{reference}"))
    }
    fn find_asset(&self, reference: &str, locations: &Locations) -> Result<Option<Vec<u8>>> {
        let relative = Path::new("assets").join(asset_name(reference)?);
        let global = checked_path(&self.root, &relative)?;
        if global.exists() { return read_limited(&global, MAX_ASSET).map(Some); }
        for nb in locations.notebooks.keys() {
            let Ok(root) = self.notebook_root(nb, locations) else { continue };
            let p = checked_path(&root, &relative)?;
            if p.exists() { return read_limited(&p, MAX_ASSET).map(Some); }
        }
        Ok(None)
    }
    fn copy_asset_refs(&self, refs: &BTreeSet<String>, root: &Path, locations: &Locations, require_all: bool) -> Result<()> {
        for r in refs {
            let name = asset_name(r)?;
            let target = checked_path(root, &Path::new("assets").join(name))?;
            if root == self.root && target.exists() {
                if require_all && !target.is_file() { return Err(format!("附件不是普通文件：{name}")); }
                continue;
            }
            let Some(bytes) = self.find_asset(r, locations)? else {
                if require_all { return Err(format!("找不到笔记引用的附件：{name}")); }
                continue;
            };
            if target.exists() {
                if read_limited(&target, MAX_ASSET)? != bytes { return Err(format!("附件名称冲突，未覆盖原文件：{name}")); }
            } else { atomic_write(&target, &bytes)?; }
        }
        Ok(())
    }
    fn copy_assets(&self, notebook: &Notebook, root: &Path, locations: &Locations, require_all: bool) -> Result<()> {
        self.copy_asset_refs(&notebook_references(notebook)?, root, locations, require_all)
    }
    fn prepare_cover(&self, notebook_id: &str, cover: Option<&str>, locations: &Locations) -> Result<()> {
        if let Some(reference) = cover_asset(cover)? {
            let root = self.notebook_root(notebook_id, locations)?;
            self.copy_asset_refs(&BTreeSet::from([reference.to_owned()]), &root, locations, true)?;
        }
        Ok(())
    }
    fn write_index(&self, index: &VaultIndex) -> Result<()> {
        atomic_write(&self.root.join("index.json"), &serde_json::to_vec(index).map_err(err)?)
    }
    fn read_index(&self) -> Result<Option<VaultIndex>> {
        let path = self.root.join("index.json");
        if !path.exists() { return Ok(None); }
        let mut index: VaultIndex = serde_json::from_slice(&read_limited(&path, MAX_TOTAL as usize)?).map_err(|e| format!("笔记索引无法读取，原文件已保留：{e}"))?;
        if index.version != 1 { return Err("不支持的笔记版本".into()); }
        let p_path = self.root.join("plugins.json");
        if index.plugins.is_empty() && p_path.exists() {
            index.plugins = serde_json::from_slice(&read_limited(&p_path, MAX_TOTAL as usize)?).map_err(|e| format!("插件列表无法读取，原文件已保留：{e}"))?;
        }
        let e_path = self.root.join("extensions.json");
        if index.extensions.is_none() && e_path.exists() {
            index.extensions = Some(serde_json::from_slice(&read_limited(&e_path, MAX_EXTENSIONS + 1024 * 1024)?).map_err(|e| format!("插件扩展数据无法读取，原文件已保留：{e}"))?);
        }
        Ok(Some(index))
    }
    fn read_document_at(root: &Path, notebook: &str, doc: DocumentIndex) -> Result<Document> {
        valid_id(&doc.id)?;
        let path = checked_path(root, Path::new(&document_path(notebook, &doc.id)))?;
        Ok(Document { markdown: String::from_utf8(read_limited(&path, MAX_DOC)?).map_err(err)?, id: doc.id, title: doc.title, updated_at: doc.updated_at })
    }
    fn load_notebook(&self, book: NotebookIndex, locations: &Locations) -> Result<Notebook> {
        valid_id(&book.id)?;
        let root = self.notebook_root(&book.id, locations)?;
        let documents = book.documents.into_iter().map(|d| Self::read_document_at(&root, &book.id, d)).collect::<Result<_>>()?;
        Ok(Notebook { id: book.id, name: book.name, cover: book.cover, documents })
    }

    pub fn load_vault_index(&self) -> Result<VaultIndex> {
        let Some(index) = self.read_index()? else { return Ok(VaultIndex::default()) };
        validate_plugins(&index.plugins)?;
        if let Some(ext) = &index.extensions { validate_extensions(ext)?; }
        Ok(index)
    }

    pub fn read_document(&self, notebook_id: &str, document_id: &str) -> Result<Document> {
        valid_id(notebook_id)?; valid_id(document_id)?;
        let entry = self.read_index()?.ok_or("文档不存在")?.notebooks.into_iter()
            .find(|b| b.id == notebook_id).and_then(|b| b.documents.into_iter().find(|d| d.id == document_id)).ok_or("文档不存在")?;
        Self::read_document_at(&self.notebook_root(notebook_id, &self.locations()?)?, notebook_id, entry)
    }

    pub fn save_document(&self, notebook_id: &str, document_id: &str, title: String, markdown: String, updated_at: String) -> Result<()> {
        valid_id(notebook_id)?; valid_id(document_id)?;
        if title.len() > 1024 || updated_at.len() > 128 { return Err("文档标题或时间戳过长".into()); }
        if markdown.len() > MAX_DOC { return Err("单篇文档不能超过 16 MB".into()); }
        let mut index = self.read_index()?.ok_or("笔记库尚未初始化")?;
        let doc = index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?
            .documents.iter_mut().find(|d| d.id == document_id).ok_or("文档不存在")?;
        let locations = self.locations()?;
        let root = self.notebook_root(notebook_id, &locations)?;
        if root != self.root {
            let refs = asset_references(&markdown);
            if !refs.is_empty() { self.copy_asset_refs(&refs, &root, &locations, false)?; }
        }
        atomic_write(&checked_path(&root, Path::new(&document_path(notebook_id, document_id)))?, markdown.as_bytes())?;
        if doc.title != title || doc.updated_at != updated_at {
            doc.title = title; doc.updated_at = updated_at;
            self.write_index(&index)?;
        }
        Ok(())
    }

    pub fn mutate_vault(&self, op: VaultOp) -> Result<VaultIndex> {
        let mut index = self.read_index()?.unwrap_or_default();
        let mut locations = self.locations()?;
        match op {
            VaultOp::CreateNotebook { id: nb_id, name, cover } => {
                valid_id(&nb_id)?;
                if name.len() > 1024 || index.notebooks.len() >= 1000 || index.notebooks.iter().any(|b| b.id == nb_id) {
                    return Err("笔记本标识重复、名称过长或数量超限".into());
                }
                self.prepare_cover(&nb_id, cover.as_deref(), &locations)?;
                index.notebooks.push(NotebookIndex { id: nb_id, name, cover, documents: vec![] });
                self.write_index(&index)?;
            }
            VaultOp::RenameNotebook { notebook_id, name } => {
                valid_id(&notebook_id)?;
                if name.len() > 1024 { return Err("笔记名称过长".into()); }
                index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?.name = name;
                self.write_index(&index)?;
            }
            VaultOp::SetCover { notebook_id, cover } => {
                valid_id(&notebook_id)?;
                let book = index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?;
                if book.cover != cover {
                    self.prepare_cover(&notebook_id, cover.as_deref(), &locations)?;
                    book.cover = cover;
                    self.write_index(&index)?;
                }
            }
            VaultOp::DeleteNotebook { notebook_id } => {
                valid_id(&notebook_id)?;
                let before = index.notebooks.len();
                index.notebooks.retain(|b| b.id != notebook_id);
                if index.notebooks.len() == before { return Err("笔记本不存在".into()); }
                self.write_index(&index)?;
                if locations.notebooks.remove(&notebook_id).is_some() {
                    atomic_write(&self.root.join("locations.json"), &serde_json::to_vec_pretty(&locations).map_err(err)?)?;
                }
                let dir = self.root.join("notebooks").join(&notebook_id);
                if dir.exists() && !dir.join(".typepro-preserved").exists() { let _ = fs::remove_dir_all(dir); }
            }
            VaultOp::CreateDocument { notebook_id, id: doc_id, title, markdown, updated_at } => {
                valid_id(&notebook_id)?; valid_id(&doc_id)?;
                if title.len() > 1024 || updated_at.len() > 128 || markdown.len() > MAX_DOC { return Err("文档无效或超过容量限制".into()); }
                if index.notebooks.iter().map(|b| b.documents.len()).sum::<usize>() >= 5000
                    || index.notebooks.iter().any(|b| b.id == doc_id || b.documents.iter().any(|d| d.id == doc_id)) {
                    return Err("文档标识重复或数量超限".into());
                }
                let root = self.notebook_root(&notebook_id, &locations)?;
                let book = index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?;
                atomic_write(&checked_path(&root, Path::new(&document_path(&notebook_id, &doc_id)))?, markdown.as_bytes())?;
                book.documents.push(DocumentIndex { id: doc_id, title, updated_at });
                self.write_index(&index)?;
            }
            VaultOp::MoveDocument { from_notebook_id, to_notebook_id, document_id } => {
                valid_id(&from_notebook_id)?; valid_id(&to_notebook_id)?; valid_id(&document_id)?;
                if from_notebook_id == to_notebook_id { return Ok(index); }
                let (from_root, to_root) = (self.notebook_root(&from_notebook_id, &locations)?, self.notebook_root(&to_notebook_id, &locations)?);
                let doc_meta = index.notebooks.iter().find(|b| b.id == from_notebook_id).ok_or("源笔记本不存在")?
                    .documents.iter().find(|d| d.id == document_id).ok_or("文档不存在")?.clone();
                if !index.notebooks.iter().any(|b| b.id == to_notebook_id) { return Err("目标笔记本不存在".into()); }
                let doc = Self::read_document_at(&from_root, &from_notebook_id, doc_meta.clone())?;
                let refs = asset_references(&doc.markdown);
                if !refs.is_empty() { self.copy_asset_refs(&refs, &to_root, &locations, false)?; }
                atomic_write(&checked_path(&to_root, Path::new(&document_path(&to_notebook_id, &document_id)))?, doc.markdown.as_bytes())?;
                for b in &mut index.notebooks {
                    if b.id == from_notebook_id { b.documents.retain(|d| d.id != document_id); }
                    if b.id == to_notebook_id { b.documents.push(doc_meta.clone()); }
                }
                self.write_index(&index)?;
                if from_root == self.root && !from_root.join("notebooks").join(&from_notebook_id).join(".typepro-preserved").exists() {
                    let _ = fs::remove_file(from_root.join(document_path(&from_notebook_id, &document_id)));
                }
            }
            VaultOp::ReorderDocument { notebook_id, document_id, target_id, after } => {
                valid_id(&notebook_id)?; valid_id(&document_id)?; valid_id(&target_id)?;
                let book = index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?;
                let docs = &mut book.documents;
                let from = docs.iter().position(|d| d.id == document_id).ok_or("文档不存在")?;
                let target = docs.iter().position(|d| d.id == target_id).ok_or("目标文档不存在")?;
                // Removing a document before the insertion slot shifts that slot left by one.
                let slot = target + usize::from(after);
                let to = if from < slot { slot - 1 } else { slot };
                if from != to {
                    let doc = docs.remove(from);
                    docs.insert(to, doc);
                    self.write_index(&index)?;
                }
            }
            VaultOp::DeleteDocument { notebook_id, document_id } => {
                valid_id(&notebook_id)?; valid_id(&document_id)?;
                let book = index.notebooks.iter_mut().find(|b| b.id == notebook_id).ok_or("笔记本不存在")?;
                let before = book.documents.len();
                book.documents.retain(|d| d.id != document_id);
                if book.documents.len() == before { return Err("文档不存在".into()); }
                self.write_index(&index)?;
                if !locations.notebooks.contains_key(&notebook_id) && !self.root.join("notebooks").join(&notebook_id).join(".typepro-preserved").exists() {
                    let _ = fs::remove_file(self.root.join(document_path(&notebook_id, &document_id)));
                }
            }
            VaultOp::SavePlugins { plugins, extensions } => {
                validate_plugins(&plugins)?;
                if let Some(ext) = &extensions { validate_extensions(ext)?; }
                index.plugins = plugins; index.extensions = extensions;
                self.write_index(&index)?;
            }
            VaultOp::SaveExtensions { extensions } => {
                if let Some(ext) = &extensions { validate_extensions(ext)?; }
                index.extensions = extensions;
                self.write_index(&index)?;
            }
            VaultOp::PutExtensionEntry { entry } => self.upsert_extension_entry(&mut index, entry)?,
            VaultOp::RemoveExtensionEntry { plugin_id, key, updated_at, device_id } =>
                self.upsert_extension_entry(&mut index, ExtensionEntry { plugin_id, key, value: serde_json::Value::Null, updated_at, device_id, deleted: Some(true) })?,
        }
        Ok(index)
    }

    fn upsert_extension_entry(&self, index: &mut VaultIndex, entry: ExtensionEntry) -> Result<()> {
        validate_extension_entry(&entry)?;
        let mut ext = index.extensions.take().unwrap_or_default();
        if let Some(slot) = ext.entries.iter_mut().find(|e| e.plugin_id == entry.plugin_id && e.key == entry.key) { *slot = entry; }
        else { if ext.entries.len() >= 20000 { return Err("插件数据超过同步容量限制".into()); } ext.entries.push(entry); }
        if serde_json::to_vec(&ext).map_err(err)?.len() > MAX_EXTENSIONS { return Err("插件数据超过同步容量限制".into()); }
        index.extensions = Some(ext);
        self.write_index(index)
    }

    pub fn search_documents(&self, query: &str, limit: usize, offset: usize) -> Result<SearchResult> {
        let (needle, limit) = (query.trim().to_lowercase(), limit.clamp(1, 50));
        let Some(index) = self.read_index()? else { return Ok(SearchResult { results: vec![], has_more: false }) };
        let locations = self.locations()?;
        let make_hit = |b: &NotebookIndex, d: &DocumentIndex, snippet: String, match_in_body: bool| SearchHit {
            id: d.id.clone(), notebook_id: b.id.clone(), notebook: b.name.clone(), title: d.title.clone(),
            updated_at: d.updated_at.clone(), snippet, match_in_body,
        };
        let mut hits: Vec<(u8, SearchHit)> = Vec::new();
        for book in &index.notebooks {
            let book_lower = book.name.to_lowercase();
            let root = self.notebook_root(&book.id, &locations);
            for doc in &book.documents {
                if needle.is_empty() { hits.push((0, make_hit(book, doc, String::new(), false))); continue; }
                let (tm, bm) = (doc.title.to_lowercase().contains(&needle), book_lower.contains(&needle));
                if tm || bm { hits.push((u8::from(!tm), make_hit(book, doc, String::new(), false))); continue; }
                // An unavailable custom directory may have a stale copy in the default vault.
                let Ok(root) = &root else { continue };
                let Ok(path) = checked_path(root, Path::new(&document_path(&book.id, &doc.id))) else { continue };
                let Ok(md) = read_limited(&path, MAX_DOC).and_then(|b| String::from_utf8(b).map_err(err)) else { continue };
                if let Some(snippet) = make_snippet(&md, &needle) { hits.push((2, make_hit(book, doc, snippet, true))); }
            }
        }
        hits.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| b.1.updated_at.cmp(&a.1.updated_at)));
        let total = hits.len();
        Ok(SearchResult { results: hits.into_iter().skip(offset).take(limit).map(|(_, h)| h).collect(), has_more: offset.saturating_add(limit) < total })
    }

    pub fn read_asset_raw(&self, filename: &str) -> Result<(Vec<u8>, &'static str)> {
        validate::valid_asset_filename(filename)?;
        Ok((self.asset_bytes(&format!("../../assets/{filename}"), &self.locations()?)?, validate::mime_for_name(filename)))
    }

    // --- Custom Notebook Locations ---

    pub fn get_notebook_location(&self, notebook_id: &str) -> Result<NotebookLocation> {
        if cfg!(mobile) {
            return Err("手机版不支持自定义笔记目录".into());
        }
        let index = self.read_index()?.ok_or("笔记本不存在")?;
        if !index.notebooks.iter().any(|n| n.id == notebook_id) {
            return Err("笔记本不存在".into());
        }
        let locations = self.locations()?;
        Ok(NotebookLocation {
            path: self.notebook_root(notebook_id, &locations)?.to_string_lossy().into_owned(),
            custom: locations.notebooks.contains_key(notebook_id),
        })
    }
    pub fn set_notebook_location(&self, notebook_id: &str, path: Option<&str>) -> Result<NotebookLocation> {
        if cfg!(mobile) {
            return Err("手机版不支持自定义笔记目录".into());
        }
        valid_id(notebook_id)?;
        let index = self.read_index()?.ok_or("笔记本不存在")?;
        let book_index = index
            .notebooks
            .into_iter()
            .find(|n| n.id == notebook_id)
            .ok_or("笔记本不存在")?;
        let mut locations = self.locations()?;
        let notebook = self.load_notebook(book_index, &locations)?;
        let source = self.notebook_root(notebook_id, &locations)?;
        let default = fs::canonicalize(&self.root).map_err(err)?;
        let target = if let Some(path) = path {
            let expanded = if let Some(rel) = path.strip_prefix("~/") {
                PathBuf::from(std::env::var_os("HOME").ok_or("无法确定用户目录")?).join(rel)
            } else {
                PathBuf::from(path)
            };
            if !expanded.is_absolute()
                || expanded.components().any(|c| matches!(c, std::path::Component::ParentDir))
            {
                return Err("请选择绝对路径，不能包含 ..".into());
            }
            let target = fs::canonicalize(&expanded).map_err(|e| format!("目录不存在或无法访问：{e}"))?;
            if !target.is_dir() {
                return Err("请选择文件夹".into());
            }
            target
        } else {
            default.clone()
        };
        if source == target {
            return self.get_notebook_location(notebook_id);
        }
        if path.is_some() && (target.starts_with(&default) || default.starts_with(&target)) {
            return Err("自定义目录不能位于应用存储目录内或包含应用存储目录".into());
        }
        for (other, root) in &locations.notebooks {
            if (other != notebook_id || root != &target) && (target.starts_with(root) || root.starts_with(&target)) {
                return Err("笔记目录不能重叠或互相包含".into());
            }
        }
        if source.starts_with(&target) || target.starts_with(&source) {
            return Err("新旧笔记目录不能互相包含".into());
        }
        if target != default {
            let marker = checked_path(&target, Path::new(".typepro-notebook.json"))?;
            if marker.exists() {
                let owner: LocationOwner =
                    serde_json::from_slice(&read_limited(&marker, 4096)?).map_err(err)?;
                if owner.version != 1 || owner.notebook != notebook_id {
                    return Err("此目录属于其他笔记，请选择空文件夹".into());
                }
            } else if fs::read_dir(&target).map_err(err)?.next().is_some() {
                return Err("请选择空文件夹，或此笔记以前使用的目录".into());
            }
        }
        let stage = checked_path(&target, &PathBuf::from(format!(".typepro-migrate-{}", id())))?;
        fs::create_dir(&stage).map_err(err)?;
        let result = (|| {
            let refs = notebook_references(&notebook)?;
            self.copy_asset_refs(&refs, &stage, &locations, true)?;
            for doc in &notebook.documents {
                atomic_write(&stage.join(document_path(notebook_id, &doc.id)), doc.markdown.as_bytes())?;
            }
            let staged_book = stage.join("notebooks").join(notebook_id);
            fs::create_dir_all(&staged_book).map_err(err)?;
            let target_book = checked_path(&target, &Path::new("notebooks").join(notebook_id))?;
            fs::create_dir_all(checked_path(&target, Path::new("assets"))?).map_err(err)?;
            for reference in &refs {
                let name = asset_name(reference)?;
                let dst = checked_path(&target, &Path::new("assets").join(name))?;
                let bytes = read_limited(&stage.join("assets").join(name), MAX_ASSET)?;
                if dst.exists() && read_limited(&dst, MAX_ASSET)? != bytes {
                    return Err(format!("附件名称冲突，未覆盖原文件：{name}"));
                }
                if !dst.exists() {
                    atomic_write(&dst, &bytes)?;
                }
            }
            if target != default {
                atomic_write(
                    &target.join(".typepro-notebook.json"),
                    &serde_json::to_vec(&LocationOwner { version: 1, notebook: notebook_id.into() }).map_err(err)?,
                )?;
            }
            if source == default {
                atomic_write(
                    &checked_path(&source, &Path::new("notebooks").join(notebook_id).join(".typepro-preserved"))?,
                    b"1",
                )?;
            }
            fs::create_dir_all(target_book.parent().ok_or("无效的笔记目录")?).map_err(err)?;
            let backup = if target_book.exists() {
                let history = checked_path(&target, &Path::new(".typepro-history").join(notebook_id).join(id()))?;
                fs::create_dir_all(history.parent().ok_or("无效的备份目录")?).map_err(err)?;
                fs::rename(&target_book, &history).map_err(err)?;
                Some(history)
            } else {
                None
            };
            if let Err(error) = fs::rename(&staged_book, &target_book) {
                if let Some(backup) = backup { let _ = fs::rename(backup, &target_book); }
                return Err(err(error));
            }
            #[cfg(unix)]
            File::open(target_book.parent().ok_or("无效的笔记目录")?)
                .and_then(|d| d.sync_all())
                .map_err(err)?;
            if target == default {
                locations.notebooks.remove(notebook_id);
            } else {
                locations.notebooks.insert(notebook_id.into(), target.clone());
            }
            let bytes = serde_json::to_vec_pretty(&locations).map_err(err)?;
            let location_path = self.root.join("locations.json");
            if let Err(error) = atomic_write(&location_path, &bytes) {
                if fs::read(&location_path).ok().as_deref() != Some(bytes.as_slice()) {
                    return Err(error);
                }
            }
            Ok(NotebookLocation { path: target.to_string_lossy().into_owned(), custom: target != default })
        })();
        let _ = fs::remove_dir_all(stage);
        result
    }

    // --- Whole-Workspace Operations (Sync, Import, Recovery, Backward-Compat) ---

    fn apply(&self, workspace: &Workspace) -> Result<()> {
        validate(workspace)?;
        let locations = self.locations()?;
        for notebook in &workspace.notebooks {
            let root = self.notebook_root(&notebook.id, &locations)?;
            self.copy_assets(notebook, &root, &locations, false)?;
            for doc in &notebook.documents {
                let path = checked_path(&root, Path::new(&document_path(&notebook.id, &doc.id)))?;
                if fs::read(&path).ok().as_deref() != Some(doc.markdown.as_bytes()) {
                    atomic_write(&path, doc.markdown.as_bytes())?;
                }
            }
        }
        self.write_index(&VaultIndex {
            version: 1,
            notebooks: index_of(workspace),
            plugins: workspace.plugins.clone(),
            extensions: workspace.extensions.clone(),
        })?;
        Ok(())
    }
    pub fn needs_recovery(&self) -> bool {
        self.root.join("pending.json").exists()
    }
    pub fn recover(&self) -> Result<()> {
        let pending = self.root.join("pending.json");
        if pending.exists() {
            let workspace: Workspace = serde_json::from_slice(&read_limited(
                &pending,
                MAX_TOTAL as usize + 256 * 1024 * 1024,
            )?)
            .map_err(|e| format!("保存恢复记录损坏，已保留原文件：{e}"))?;
            self.apply(&workspace)?;
            fs::remove_file(pending).map_err(err)?;
        }
        Ok(())
    }
    pub fn load(&self) -> Result<Workspace> {
        self.recover()?;
        self.load_indexed(|_| {})
    }
    pub fn load_indexed(&self, announce: impl FnOnce(&[NotebookIndex])) -> Result<Workspace> {
        let Some(index) = self.read_index()? else {
            return Ok(Workspace::default());
        };
        announce(&index.notebooks);
        let locations = self.locations()?;
        let notebooks = index
            .notebooks
            .into_iter()
            .map(|b| self.load_notebook(b, &locations))
            .collect::<Result<Vec<_>>>()?;
        let workspace = Workspace { version: 1, notebooks, plugins: index.plugins, extensions: index.extensions };
        validate(&workspace)?;
        Ok(workspace)
    }
    pub fn save(&self, workspace: &Workspace) -> Result<()> {
        validate(workspace)?;
        self.recover()?;
        // Verify existing index and any mapped custom directories are readable without reading all .md files.
        let locations = self.locations()?;
        if let Some(existing) = self.read_index()? {
            for nb in &existing.notebooks {
                if locations.notebooks.contains_key(&nb.id) {
                    self.notebook_root(&nb.id, &locations)?;
                }
            }
        }
        for notebook in &workspace.notebooks {
            let root = self.notebook_root(&notebook.id, &locations)?;
            for doc in &notebook.documents {
                checked_path(&root, Path::new(&document_path(&notebook.id, &doc.id)))?;
            }
            self.copy_assets(notebook, &root, &locations, false)?;
        }
        atomic_write(&self.root.join("pending.json"), &serde_json::to_vec(workspace).map_err(err)?)?;
        self.apply(workspace)?;
        fs::remove_file(self.root.join("pending.json")).map_err(err)?;
        self.clean_removed_documents(workspace);
        let mut locations = self.locations()?;
        let old_count = locations.notebooks.len();
        locations.notebooks.retain(|id, _| workspace.notebooks.iter().any(|n| &n.id == id));
        if locations.notebooks.len() != old_count {
            atomic_write(&self.root.join("locations.json"), &serde_json::to_vec_pretty(&locations).map_err(err)?)?;
        }
        Ok(())
    }
    fn clean_removed_documents(&self, workspace: &Workspace) {
        let keep: BTreeSet<String> = workspace
            .notebooks
            .iter()
            .flat_map(|n| n.documents.iter().map(|d| document_path(&n.id, &d.id)))
            .collect();
        let Ok(notebooks) = fs::read_dir(self.root.join("notebooks")) else { return };
        for notebook in notebooks.flatten() {
            let Some(n) = notebook.file_name().to_str().map(str::to_string) else { continue };
            if valid_id(&n).is_err() || !notebook.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                continue;
            }
            if notebook.path().join(".typepro-preserved").exists() {
                continue;
            }
            if let Ok(docs) = fs::read_dir(notebook.path()) {
                for doc in docs.flatten() {
                    let path = doc.path();
                    if path.extension().and_then(|e| e.to_str()) == Some("md")
                        && path.file_stem().and_then(|d| d.to_str()).is_some_and(|d| {
                            valid_id(d).is_ok() && !keep.contains(&document_path(&n, d))
                        })
                    {
                        let _ = fs::remove_file(path);
                    }
                }
            }
            let _ = fs::remove_dir(notebook.path());
        }
    }
    fn write_asset_file(&self, name: &str, bytes: &[u8]) -> Result<String> {
        if bytes.len() > MAX_ASSET { return Err("单个附件不能超过 32 MB".into()); }
        let fname = format!("{}.{}", id(), extension(name));
        atomic_write(&checked_path(&self.root, &Path::new("assets").join(&fname))?, bytes)?;
        Ok(fname)
    }
    pub fn save_asset(&self, name: &str, bytes: &[u8]) -> Result<Asset> {
        let fname = self.write_asset_file(name, bytes)?;
        Ok(Asset { path: format!("../../assets/{fname}"), url: data_uri(&fname, bytes) })
    }
    pub fn save_asset_protocol(&self, name: &str, bytes: &[u8]) -> Result<Asset> {
        let fname = self.write_asset_file(name, bytes)?;
        Ok(Asset { path: format!("../../assets/{fname}"), url: asset_protocol_url(&fname) })
    }
    pub fn resolve_asset(&self, reference: &str) -> Result<String> {
        let name = asset_name(reference)?;
        let bytes = self.asset_bytes(reference, &self.locations()?)?;
        Ok(data_uri(name, &bytes))
    }
    pub fn export_sync_files(&self, workspace: &Workspace) -> Result<Vec<SyncFile>> {
        validate(workspace)?;
        let locations = self.locations()?;
        let mut files = vec![];
        let mut references = BTreeSet::new();
        let mut total = 0u64;
        for notebook in &workspace.notebooks {
            self.notebook_root(&notebook.id, &locations)?;
            references.extend(notebook_references(notebook)?);
            for doc in &notebook.documents {
                total += doc.markdown.len() as u64;
                files.push(SyncFile {
                    path: document_path(&notebook.id, &doc.id),
                    bytes: doc.markdown.as_bytes().to_vec(),
                });
            }
        }
        if files.len() + references.len() > MAX_FILES {
            return Err("同步文件数量过多".into());
        }
        for reference in references {
            let name = asset_name(&reference)?;
            let bytes = self.asset_bytes(&reference, &locations)?;
            total += bytes.len() as u64;
            if total > MAX_TOTAL {
                return Err("同步内容超过 256 MB".into());
            }
            files.push(SyncFile { path: format!("assets/{name}"), bytes });
        }
        Ok(files)
    }
    pub fn import_sync_assets(&self, files: &[SyncFile]) -> Result<()> {
        if files.len() > MAX_FILES {
            return Err("同步附件数量过多".into());
        }
        let locations = self.locations()?;
        let mut roots = vec![self.root.clone()];
        for notebook in locations.notebooks.keys() {
            roots.push(self.notebook_root(notebook, &locations)?);
        }
        let mut seen = BTreeSet::new();
        let mut total = 0u64;
        let mut pending = vec![];
        for file in files {
            let name = file.path.strip_prefix("assets/").ok_or("无效的同步附件路径")?;
            asset_name(&format!("../../assets/{name}"))?;
            total = total.checked_add(file.bytes.len() as u64).ok_or("同步附件容量溢出")?;
            if !seen.insert(&file.path) || file.bytes.len() > MAX_ASSET || total > MAX_TOTAL {
                return Err("同步附件重复或超过容量限制".into());
            }
            for root in &roots {
                let target = checked_path(root, Path::new(&file.path))?;
                if target.exists() && read_limited(&target, MAX_ASSET)? != file.bytes {
                    return Err(format!("附件名称冲突，未覆盖原文件：{name}"));
                }
            }
            let target = checked_path(&self.root, Path::new(&file.path))?;
            if !target.exists() {
                pending.push((target, &file.bytes));
            }
        }
        for (target, bytes) in pending {
            let parent = target.parent().ok_or("无效的同步附件目录")?;
            let temporary = parent.join(format!(".typepro-sync-{}.tmp", id()));
            atomic_write(&temporary, bytes)?;
            let published = publish_new_file(&temporary, &target).map_err(|error| {
                format!("无法写入同步附件 {}：{error}", target.file_name().unwrap_or_default().to_string_lossy())
            });
            let _ = fs::remove_file(&temporary);
            published?;
            #[cfg(unix)]
            File::open(parent).and_then(|d| d.sync_all()).map_err(err)?;
        }
        Ok(())
    }
    fn selection(&self, notebook_id: Option<&str>, document_id: Option<&str>) -> Result<Workspace> {
        if document_id.is_some() && notebook_id.is_none() {
            return Err("请先选择笔记本".into());
        }
        self.recover()?;
        let Some(index) = self.read_index()? else {
            if notebook_id.is_some() { return Err("笔记本不存在".into()); }
            return Ok(Workspace::default());
        };
        let locations = self.locations()?;
        let selected_books: Vec<NotebookIndex> = match notebook_id {
            Some(nb_id) => {
                valid_id(nb_id)?;
                let mut book = index.notebooks.into_iter().find(|n| n.id == nb_id).ok_or("笔记本不存在")?;
                if let Some(doc_id) = document_id {
                    valid_id(doc_id)?;
                    book.documents.retain(|d| d.id == doc_id);
                    if book.documents.is_empty() { return Err("文档不存在".into()); }
                }
                vec![book]
            }
            None => index.notebooks,
        };
        let notebooks = selected_books
            .into_iter()
            .map(|b| self.load_notebook(b, &locations))
            .collect::<Result<Vec<_>>>()?;
        Ok(Workspace { version: 1, notebooks, plugins: vec![], extensions: None })
    }
    pub fn export_markdown(&self, notebook_id: &str, document_id: &str) -> Result<TransferFile> {
        let workspace = self.selection(Some(notebook_id), Some(document_id))?;
        let document = &workspace.notebooks[0].documents[0];
        Ok(TransferFile {
            name: format!("{}.md", filename(&document.title)),
            bytes: document.markdown.as_bytes().to_vec(),
        })
    }
    pub fn export(&self, notebook_id: Option<&str>, document_id: Option<&str>) -> Result<TransferFile> {
        let workspace = self.selection(notebook_id, document_id)?;
        validate(&workspace)?;
        let mut references = BTreeSet::new();
        let mut files = 1; // manifest.json
        for notebook in &workspace.notebooks {
            files += notebook.documents.len();
            references.extend(notebook_references(notebook)?);
            check_zip_count(files + references.len())?;
        }
        let manifest = Manifest { format: "local-notebook".into(), version: 1, notebooks: index_of(&workspace) };
        let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
        let options = SimpleFileOptions::default().compression_method(zip::CompressionMethod::Deflated);
        let mut total = 0u64;
        let mut write_file = |path: String, bytes: &[u8]| -> Result<()> {
            total = zip_total(total, bytes.len() as u64)?;
            zip.start_file(path, options).map_err(err)?;
            zip.write_all(bytes).map_err(err)
        };
        write_file("manifest.json".into(), &serde_json::to_vec_pretty(&manifest).map_err(err)?)?;
        for notebook in &workspace.notebooks {
            for doc in &notebook.documents {
                write_file(document_path(&notebook.id, &doc.id), doc.markdown.as_bytes())?;
            }
        }
        let locations = self.locations()?;
        for reference in references {
            let name = asset_name(&reference)?;
            let bytes = self.asset_bytes(&reference, &locations)?;
            write_file(format!("assets/{name}"), &bytes)?;
        }
        let bytes = zip.finish().map_err(err)?.into_inner();
        if bytes.len() > MAX_TRANSFER {
            return Err("导出文件超过 128 MB，请分笔记本导出".into());
        }
        let title = if document_id.is_some() {
            &workspace.notebooks[0].documents[0].title
        } else if notebook_id.is_some() {
            &workspace.notebooks[0].name
        } else {
            "全部笔记"
        };
        Ok(TransferFile { name: format!("{}.zip", filename(title)), bytes })
    }
    pub fn import(&self, name: &str, bytes: &[u8], notebook_id: Option<&str>) -> Result<Workspace> {
        if bytes.len() > MAX_TRANSFER {
            return Err("导入文件不能超过 128 MB".into());
        }
        let mut workspace = self.load()?;
        let format = if bytes.starts_with(b"PK\x03\x04") || bytes.starts_with(b"PK\x05\x06") {
            "zip".to_string()
        } else {
            extension(name)
        };
        match format.as_str() {
            "md" | "markdown" => {
                if bytes.len() > MAX_DOC {
                    return Err("单篇文档不能超过 16 MB".into());
                }
                let markdown = String::from_utf8(bytes.to_vec())
                    .map_err(|_| "Markdown 文件必须为 UTF-8".to_string())?;
                let title = Path::new(name)
                    .file_stem()
                    .and_then(|s| s.to_str())
                    .unwrap_or("导入文档")
                    .to_string();
                let target = if let Some(notebook_id) = notebook_id {
                    valid_id(notebook_id)?;
                    workspace.notebooks.iter_mut().find(|n| n.id == notebook_id).ok_or("目标笔记本不存在")?
                } else {
                    workspace.notebooks.push(Notebook {
                        id: id(),
                        name: "导入的笔记".into(),
                        cover: None,
                        documents: vec![],
                    });
                    workspace.notebooks.last_mut().unwrap()
                };
                target.documents.push(Document {
                    id: id(),
                    title,
                    markdown,
                    updated_at: chrono::Utc::now().to_rfc3339(),
                });
            }
            "zip" => self.import_zip(bytes, &mut workspace)?,
            _ => return Err("请选择 Markdown 或笔记 ZIP 文件".into()),
        }
        self.save(&workspace)?;
        Ok(workspace)
    }
    fn import_zip(&self, bytes: &[u8], workspace: &mut Workspace) -> Result<()> {
        let mut zip = ZipArchive::new(Cursor::new(bytes)).map_err(|e| format!("无法读取 ZIP：{e}"))?;
        check_zip_count(zip.len())?;
        let mut files = BTreeMap::new();
        let mut total = 0u64;
        for i in 0..zip.len() {
            let mut entry = zip.by_index(i).map_err(err)?;
            let name = entry.name().to_string();
            if entry.enclosed_name().is_none()
                || name.starts_with('/')
                || name.contains('\\')
                || name.split('/').any(|p| p == ".." || p == ".")
                || entry.unix_mode().map(|m| m & 0o170000 == 0o120000).unwrap_or(false)
            {
                return Err("ZIP 包含不安全路径".into());
            }
            if entry.is_dir() { continue; }
            total = zip_total(total, entry.size())?;
            let mut data = vec![];
            entry.by_ref().take(MAX_ASSET as u64 + 1).read_to_end(&mut data).map_err(err)?;
            if data.len() as u64 != entry.size() {
                return Err("ZIP 文件大小与目录声明不一致".into());
            }
            if data.len() > MAX_ASSET || files.insert(name, data).is_some() {
                return Err("ZIP 包含超大或重复文件".into());
            }
        }
        let manifest: Manifest = serde_json::from_slice(
            files.get("manifest.json").ok_or("不是笔记导出的 ZIP（缺少 manifest.json）")?,
        )
        .map_err(err)?;
        if manifest.format != "local-notebook" || manifest.version != 1 {
            return Err("不支持的 ZIP 笔记版本".into());
        }
        let mut imported = Workspace::default();
        let mut references = BTreeSet::new();
        for notebook in manifest.notebooks {
            valid_id(&notebook.id)?;
            if let Some(reference) = cover_asset(notebook.cover.as_deref())? {
                references.insert(reference.to_string());
            }
            let mut documents = vec![];
            for doc in notebook.documents {
                valid_id(&doc.id)?;
                let markdown = String::from_utf8(
                    files.get(&document_path(&notebook.id, &doc.id)).ok_or("ZIP 缺少文档")?.clone(),
                )
                .map_err(err)?;
                references.extend(asset_references(&markdown));
                documents.push(Document { id: doc.id, title: doc.title, markdown, updated_at: doc.updated_at });
            }
            imported.notebooks.push(Notebook { id: notebook.id, name: notebook.name, cover: notebook.cover, documents });
        }
        validate(&imported)?;
        let mut replacements = BTreeMap::new();
        for reference in references {
            let name = asset_name(&reference)?;
            let data = files.get(&format!("assets/{name}")).ok_or("ZIP 缺少引用的附件")?;
            let asset = self.save_asset(name, data)?;
            replacements.insert(reference, asset.path);
        }
        for mut notebook in imported.notebooks {
            notebook.id = id();
            if let Some(replacement) = notebook.cover.as_ref().and_then(|c| replacements.get(c)) {
                notebook.cover = Some(replacement.clone());
            }
            for doc in &mut notebook.documents {
                doc.id = id();
                for (old, new) in &replacements {
                    doc.markdown = doc.markdown.replace(old, new);
                }
            }
            workspace.notebooks.push(notebook);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extension_data_survives_local_saves_and_note_import_but_stays_out_of_note_archives() {
        let (_directory, storage) = store();
        let mut workspace = sample();
        let extensions: ExtensionState = serde_json::from_value(serde_json::json!({
            "entries": [{
                "pluginId": "notebook.assistant", "key": "session.one", "value": {"text": "private conversation"},
                "updatedAt": "2026-10-22T00:00:00.000Z", "deviceId": "11111111-1111-4111-8111-111111111111"
            }], "installs": []
        })).unwrap();
        workspace.extensions = Some(extensions.clone());
        storage.save(&workspace).unwrap();
        assert_eq!(storage.load().unwrap().extensions, Some(extensions.clone()));
        let archive = storage.export(None, None).unwrap();
        let mut zip = ZipArchive::new(Cursor::new(&archive.bytes)).unwrap();
        let mut manifest = String::new();
        zip.by_name("manifest.json")
            .unwrap()
            .read_to_string(&mut manifest)
            .unwrap();
        assert!(!manifest.contains("extensions"));
        assert!(!manifest.contains("private conversation"));
        assert!(!zip.file_names().any(|name| name.contains("extensions")));
        let imported = storage.import("notes.zip", &archive.bytes, None).unwrap();
        assert_eq!(imported.extensions, Some(extensions));
    }

    #[test]
    fn malformed_extension_json_and_duplicate_identities_are_rejected() {
        let value = serde_json::json!({"entries": [{
            "pluginId": "notebook.activity", "key": "settings", "value": {"constructor": "reserved"},
            "updatedAt": "2026-10-22T00:00:00.000Z", "deviceId": "11111111-1111-4111-8111-111111111111"
        }], "installs": []});
        let mut extensions: ExtensionState = serde_json::from_value(value).unwrap();
        assert!(validate_extensions(&extensions).is_err());
        extensions.entries[0].value = serde_json::Value::Null;
        validate_extensions(&extensions).unwrap();
        extensions.entries.push(extensions.entries[0].clone());
        assert!(validate_extensions(&extensions).is_err());
    }
    fn store() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().to_path_buf());
        (dir, storage)
    }
    fn sample() -> Workspace {
        Workspace {
            version: 1,
            notebooks: vec![Notebook {
                id: id(),
                name: "工作".into(),
                cover: None,
                documents: vec![Document {
                    id: id(),
                    title: "第一篇".into(),
                    markdown: "# 你好\n\n- [x] 离线笔记\n".into(),
                    updated_at: "2026-10-20T00:00:00Z".into(),
                }],
            }],
            plugins: vec![],
            extensions: None,
        }
    }
    #[test]
    fn startup_lists_metadata_and_can_preview_one_document_before_full_validation() {
        let (_dir, storage) = store();
        let mut workspace = sample();
        let book = &mut workspace.notebooks[0];
        let mut other = book.documents[0].clone();
        other.id = id();
        book.documents.push(other);
        storage.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let first = &book.documents[0];
        fs::remove_file(storage.root.join(document_path(&book.id, &book.documents[1].id))).unwrap();

        let mut announced = false;
        let result = storage.load_indexed(|books| {
            let metadata = serde_json::to_value(books).unwrap();
            assert_eq!(metadata[0]["documents"][0]["id"], first.id);
            assert!(metadata[0]["documents"][0].get("markdown").is_none());
            assert_eq!(storage.read_document(&book.id, &first.id).unwrap(), *first);
            announced = true;
        });
        assert!(announced && result.is_err());
        assert!(storage.read_document(&book.id, &id()).is_err());
    }

    #[test]
    fn publication_preserves_a_target_created_after_preflight() {
        let dir = tempfile::tempdir().unwrap();
        let staged = dir.path().join("staged");
        let target = dir.path().join("target");
        fs::write(&staged, b"incoming").unwrap();
        fs::write(&target, b"keep existing").unwrap();
        assert_eq!(
            publish_new_file(&staged, &target).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        assert_eq!(fs::read(&target).unwrap(), b"keep existing");
        assert_eq!(fs::read(&staged).unwrap(), b"incoming");
    }
    #[test]
    #[cfg(not(mobile))]
    fn sync_export_uses_supplied_markdown_and_external_assets_without_local_metadata() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        let cover = s.save_asset("cover.png", b"cover only").unwrap();
        let unused = s.save_asset("unused.png", b"unused").unwrap();
        workspace.notebooks[0].cover = Some(cover.path.clone());
        workspace.plugins.push(Plugin {
            manifest: PluginManifest {
                id: "local-only".into(),
                name: "本机插件".into(),
                version: "1.0.0".into(),
                description: None,
                api_version: 1,
                permissions: vec![],
                network_origins: vec![],
            },
            code: "private-plugin-code".into(),
            files: BTreeMap::new(),
            enabled: true,
            market: None,
        });
        s.save(&workspace).unwrap();
        let notebook_id = workspace.notebooks[0].id.clone();
        s.set_notebook_location(&notebook_id, external.path().to_str())
            .unwrap();
        let cover_name = asset_name(&cover.path).unwrap();
        fs::remove_file(s.root.join("assets").join(cover_name)).unwrap();
        let external_name = format!("{}.png", id());
        fs::write(
            external.path().join("assets").join(&external_name),
            b"external only",
        )
        .unwrap();
        workspace.notebooks[0].documents[0].markdown =
            format!("# 参数中的新正文\n![图](../../assets/{external_name})");
        let files = s.export_sync_files(&workspace).unwrap();
        let files: BTreeMap<_, _> = files
            .into_iter()
            .map(|file| (file.path, file.bytes))
            .collect();
        assert_eq!(files.len(), 3);
        let document = &workspace.notebooks[0].documents[0];
        assert_eq!(
            files[&document_path(&notebook_id, &document.id)],
            document.markdown.as_bytes()
        );
        assert_eq!(files[&format!("assets/{cover_name}")], b"cover only");
        assert_eq!(files[&format!("assets/{external_name}")], b"external only");
        assert!(!files.contains_key(&format!("assets/{}", asset_name(&unused.path).unwrap())));
        assert!(files
            .keys()
            .all(|path| path.starts_with("assets/") || path.starts_with("notebooks/")));
        assert_ne!(
            s.load().unwrap().notebooks[0].documents[0].markdown,
            document.markdown
        );
    }
    #[test]
    fn sync_export_requires_valid_workspace_and_every_referenced_asset() {
        let (_dir, s) = store();
        let mut workspace = sample();
        workspace.notebooks[0].documents[0].markdown =
            format!("![missing](../../assets/{}.png)", id());
        assert!(s
            .export_sync_files(&workspace)
            .unwrap_err()
            .contains("找不到"));
        workspace.notebooks[0].documents.clear();
        workspace.notebooks[0].cover = Some(format!("../../assets/{}.png", id()));
        assert!(s.export_sync_files(&workspace).is_err());
        workspace.notebooks[0].id = "../escape".into();
        assert!(s.export_sync_files(&workspace).is_err());
        assert!(!s.root.join("index.json").exists());
    }
    #[test]
    fn sync_asset_import_preserves_canonical_names_and_repeated_bytes() {
        let (_dir, s) = store();
        let files = vec![SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"portable image".to_vec(),
        }];
        s.import_sync_assets(&files).unwrap();
        s.import_sync_assets(&files).unwrap();
        assert_eq!(
            fs::read(s.root.join(&files[0].path)).unwrap(),
            files[0].bytes
        );
        assert!(!s.root.join("index.json").exists());
        assert!(!s.root.join("locations.json").exists());
        assert_eq!(fs::read_dir(s.root.join("assets")).unwrap().count(), 1);
    }
    #[test]
    fn sync_asset_import_preflights_paths_duplicates_sizes_and_existing_content() {
        let (_dir, s) = store();
        let first = SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"new".to_vec(),
        };
        let asset_id = id();
        for invalid in [
            "locations.json".to_string(),
            "plugins/main.js".into(),
            format!("notebooks/{asset_id}/{asset_id}.md"),
            format!("../assets/{asset_id}.png"),
            format!("/assets/{asset_id}.png"),
            format!("assets/../{asset_id}.png"),
            format!("assets/./{asset_id}.png"),
            format!("assets//{asset_id}.png"),
            format!("assets\\{asset_id}.png"),
            format!("assets/{asset_id}.png/extra"),
            format!("assets/{asset_id}.toolongextension"),
        ] {
            let files = vec![
                first.clone(),
                SyncFile {
                    path: invalid,
                    bytes: b"bad".to_vec(),
                },
            ];
            assert!(s.import_sync_assets(&files).is_err());
            assert!(!s.root.join(&first.path).exists());
        }
        assert!(s
            .import_sync_assets(&[first.clone(), first.clone()])
            .is_err());
        let oversized = SyncFile {
            path: format!("assets/{}.bin", id()),
            bytes: vec![0; MAX_ASSET + 1],
        };
        assert!(s.import_sync_assets(&[first.clone(), oversized]).is_err());
        assert!(s
            .import_sync_assets(&vec![first.clone(); MAX_FILES + 1])
            .is_err());
        let existing = SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"old".to_vec(),
        };
        s.import_sync_assets(std::slice::from_ref(&existing))
            .unwrap();
        assert!(s
            .import_sync_assets(&[
                first.clone(),
                SyncFile {
                    bytes: b"different".to_vec(),
                    ..existing.clone()
                }
            ])
            .is_err());
        assert!(!s.root.join(&first.path).exists());
        assert_eq!(
            fs::read(s.root.join(&existing.path)).unwrap(),
            existing.bytes
        );
    }
    #[test]
    #[cfg(not(mobile))]
    fn sync_asset_import_checks_custom_directory_even_if_global_copy_matches() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        let asset = s.save_asset("image.png", b"global image").unwrap();
        workspace.notebooks[0].cover = Some(asset.path.clone());
        s.save(&workspace).unwrap();
        s.set_notebook_location(&workspace.notebooks[0].id, external.path().to_str())
            .unwrap();
        let name = asset_name(&asset.path).unwrap();
        let conflict_path = external.path().join("assets").join(name);
        fs::write(&conflict_path, b"custom image").unwrap();
        let first = SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"new".to_vec(),
        };
        assert!(s
            .import_sync_assets(&[
                first.clone(),
                SyncFile {
                    path: format!("assets/{name}"),
                    bytes: b"global image".to_vec()
                }
            ])
            .is_err());
        assert!(!s.root.join(&first.path).exists());
        assert_eq!(fs::read(conflict_path).unwrap(), b"custom image");
        assert_eq!(
            fs::read(s.root.join("assets").join(name)).unwrap(),
            b"global image"
        );
    }
    #[test]
    #[cfg(unix)]
    fn sync_asset_import_rejects_symlinks_before_any_file_is_published() {
        let (_dir, s) = store();
        let victim = tempfile::NamedTempFile::new().unwrap();
        fs::write(victim.path(), b"untouched").unwrap();
        fs::create_dir(s.root.join("assets")).unwrap();
        let first = SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"new".to_vec(),
        };
        let link = SyncFile {
            path: format!("assets/{}.png", id()),
            bytes: b"incoming".to_vec(),
        };
        std::os::unix::fs::symlink(victim.path(), s.root.join(&link.path)).unwrap();
        assert!(s.import_sync_assets(&[first.clone(), link]).is_err());
        assert!(!s.root.join(&first.path).exists());
        assert_eq!(fs::read(victim.path()).unwrap(), b"untouched");
    }
    #[test]
    fn search_snippets_use_original_positions_after_lowercase_expansion() {
        let text = format!("{}X", "İ".repeat(40));
        assert_eq!(make_snippet(&text, "x"), Some(format!("…{}X", "İ".repeat(36))));
        let text = format!("{}İ{}", "前".repeat(37), "后".repeat(85));
        let expected = format!("…{}İ{}…", "前".repeat(36), "后".repeat(84));
        for query in ["i", "i\u{307}", "\u{307}"] {
            assert_eq!(make_snippet(&text, query).as_deref(), Some(expected.as_str()));
        }
        assert_eq!(make_snippet("中文\n  TypePro", "typepro").as_deref(), Some("中文 TypePro"));
    }
    #[test]
    fn zip_limits_include_the_manifest_and_allow_exact_boundaries() {
        let documents = 5000;
        let assets = MAX_FILES - documents - 1;
        assert!(check_zip_count(1 + documents + assets).is_ok());
        assert!(check_zip_count(1 + documents + assets + 1).is_err());
        let manifest = zip_total(0, 512).unwrap();
        let mut total = manifest;
        for _ in 0..7 {
            total = zip_total(total, MAX_ASSET as u64).unwrap();
        }
        assert_eq!(zip_total(total, MAX_ASSET as u64 - manifest).unwrap(), MAX_TOTAL);
        assert!(zip_total(total, MAX_ASSET as u64).is_err());
        assert!(zip_total(0, MAX_ASSET as u64 + 1).is_err());
        assert!(zip_total(u64::MAX, 1).is_err());
    }
    #[test]
    fn document_export_requires_a_valid_notebook_even_in_empty_workspace() {
        let (_dir, s) = store();
        let document = id();
        assert!(s.export(None, Some(&document)).is_err());
        assert!(s.export(Some(&id()), Some(&document)).is_err());
    }
    #[test]
    fn zip_import_uses_magic_when_provider_has_no_filename() {
        let (_dir, s) = store();
        s.save(&sample()).unwrap();
        let archive = s.export(None, None).unwrap();
        let imported = s
            .import("opaque-provider-id", &archive.bytes, None)
            .unwrap();
        assert_eq!(imported.notebooks.len(), 2);
    }
    #[test]
    fn saves_actual_markdown_and_honors_external_edits() {
        let (_dir, s) = store();
        let w = sample();
        s.save(&w).unwrap();
        assert_eq!(s.load().unwrap(), w);
        let path = s.root.join(document_path(
            &w.notebooks[0].id,
            &w.notebooks[0].documents[0].id,
        ));
        fs::write(path, "external\n").unwrap();
        assert_eq!(
            s.load().unwrap().notebooks[0].documents[0].markdown,
            "external\n"
        );
    }
    #[test]
    fn interrupted_save_recovers_from_journal() {
        let (_dir, s) = store();
        let w = sample();
        atomic_write(
            &s.root.join("pending.json"),
            &serde_json::to_vec(&w).unwrap(),
        )
        .unwrap();
        assert_eq!(s.load().unwrap(), w);
        assert!(!s.root.join("pending.json").exists());
    }
    #[test]
    fn corrupt_index_cannot_be_overwritten() {
        let (_dir, s) = store();
        fs::write(s.root.join("index.json"), b"corrupt").unwrap();
        assert!(s.save(&Workspace::default()).is_err());
        assert_eq!(fs::read(s.root.join("index.json")).unwrap(), b"corrupt");
    }
    #[test]
    fn zip_roundtrip_keeps_assets_and_duplicates() {
        let (_dir, s) = store();
        let mut w = sample();
        let a = s.save_asset("test.png", b"image bytes").unwrap();
        w.notebooks[0].documents[0]
            .markdown
            .push_str(&format!("![image]({})", a.path));
        s.save(&w).unwrap();
        let zip = s.export(None, None).unwrap();
        let result = s.import("archive.zip", &zip.bytes, None).unwrap();
        assert_eq!(result.notebooks.len(), 2);
        assert_ne!(result.notebooks[0].id, result.notebooks[1].id);
        let imported = &result.notebooks[1].documents[0].markdown;
        let asset = asset_references(imported).into_iter().next().unwrap();
        assert_ne!(asset, a.path);
        assert_eq!(s.resolve_asset(&asset).unwrap(), a.url);
    }
    #[test]
    fn covers_roundtrip_with_shared_and_cover_only_assets() {
        let (_dir, s) = store();
        let mut w = sample();
        let asset = s.save_asset("cover.png", b"cover bytes").unwrap();
        w.notebooks[0].cover = Some(asset.path.clone());
        w.notebooks[0].documents[0].markdown = format!("![shared]({})", asset.path);
        w.notebooks.push(Notebook {
            id: id(),
            name: "空笔记本".into(),
            cover: Some(asset.path.clone()),
            documents: vec![],
        });
        s.save(&w).unwrap();
        assert_eq!(s.load().unwrap(), w);
        let bundle = s.export(None, None).unwrap();
        let archive = ZipArchive::new(Cursor::new(&bundle.bytes)).unwrap();
        assert_eq!(archive.len(), 3); // manifest, one document, one shared image
        assert_eq!(
            archive
                .file_names()
                .filter(|name| name.starts_with("assets/"))
                .count(),
            1
        );
        let merged = s.import("covers.zip", &bundle.bytes, None).unwrap();
        assert_eq!(merged.notebooks.len(), 4);
        assert_eq!(&merged.notebooks[..2], &w.notebooks);
        let imported_cover = merged.notebooks[2].cover.as_deref().unwrap();
        assert_ne!(imported_cover, asset.path);
        assert_eq!(merged.notebooks[3].cover.as_deref(), Some(imported_cover));
        assert!(merged.notebooks[3].documents.is_empty());
        assert_eq!(s.resolve_asset(imported_cover).unwrap(), asset.url);
        assert!(merged.notebooks[2].documents[0]
            .markdown
            .contains(imported_cover));
        assert_eq!(s.load().unwrap(), merged);
    }
    #[test]
    fn all_preset_covers_survive_storage_and_zip() {
        let (_dir, s) = store();
        let mut w = Workspace::default();
        for preset in 0..=5 {
            w.notebooks.push(Notebook {
                id: id(),
                name: format!("封面 {preset}"),
                cover: Some(format!("preset:{preset}")),
                documents: vec![],
            });
        }
        s.save(&w).unwrap();
        assert_eq!(s.load().unwrap(), w);
        let bundle = s.export(None, None).unwrap();
        let (_target_dir, target) = store();
        let imported = target.import("presets.zip", &bundle.bytes, None).unwrap();
        for (original, imported) in w.notebooks.iter().zip(&imported.notebooks) {
            assert_eq!(original.cover, imported.cover);
            assert_ne!(original.id, imported.id);
        }
    }
    #[test]
    fn legacy_workspace_index_and_zip_without_cover_stay_compatible() {
        let (_dir, s) = store();
        let w = sample();
        let legacy_json = serde_json::to_value(&w).unwrap();
        assert!(legacy_json["notebooks"][0].get("cover").is_none());
        let legacy_workspace: Workspace = serde_json::from_value(legacy_json).unwrap();
        s.save(&legacy_workspace).unwrap();
        let index: serde_json::Value =
            serde_json::from_slice(&fs::read(s.root.join("index.json")).unwrap()).unwrap();
        assert!(index["notebooks"][0].get("cover").is_none());
        assert_eq!(s.load().unwrap(), w);
        let bundle = s.export(None, None).unwrap();
        let (_target_dir, target) = store();
        let imported = target.import("legacy.zip", &bundle.bytes, None).unwrap();
        assert_eq!(imported.notebooks[0].cover, None);
        assert_eq!(
            imported.notebooks[0].documents[0].markdown,
            w.notebooks[0].documents[0].markdown
        );
    }
    #[test]
    fn notebook_mutations_require_only_new_cover_assets() {
        let (_dir, s) = store();
        let notebook_id = id();
        let create = |path: &str| VaultOp::CreateNotebook {
            id: notebook_id.clone(), name: "笔记".into(), cover: Some(path.into()),
        };
        let change = |path: &str| VaultOp::SetCover {
            notebook_id: notebook_id.clone(), cover: Some(path.into()),
        };
        let missing = format!("../../assets/{}.png", id());
        assert!(s.mutate_vault(create(&missing)).is_err());
        assert!(s.load_vault_index().unwrap().notebooks.is_empty());

        let asset = s.save_asset_protocol("cover.png", b"cover").unwrap();
        s.mutate_vault(create(&asset.path)).unwrap();
        assert!(s.mutate_vault(change(&missing)).is_err());
        assert_eq!(s.load_vault_index().unwrap().notebooks[0].cover.as_ref(), Some(&asset.path));

        let file = s.root.join("assets").join(asset_name(&asset.path).unwrap());
        fs::remove_file(&file).unwrap();
        s.mutate_vault(change(&asset.path)).unwrap();
        s.mutate_vault(change("preset:2")).unwrap();
        fs::create_dir(file).unwrap();
        assert!(s.mutate_vault(change(&asset.path)).is_err());
        assert_eq!(s.load_vault_index().unwrap().notebooks[0].cover.as_deref(), Some("preset:2"));
    }
    #[test]
    #[cfg(not(mobile))]
    fn custom_notebook_copies_new_cover_before_updating_index() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let w = sample();
        s.save(&w).unwrap();
        let notebook_id = &w.notebooks[0].id;
        s.set_notebook_location(notebook_id, external.path().to_str()).unwrap();
        let change = |path: &str| VaultOp::SetCover {
            notebook_id: notebook_id.clone(), cover: Some(path.into()),
        };
        let asset = s.save_asset_protocol("cover.png", b"cover").unwrap();
        s.mutate_vault(change(&asset.path)).unwrap();
        let copied = external.path().join("assets").join(asset_name(&asset.path).unwrap());
        assert_eq!(fs::read(copied).unwrap(), b"cover");
        assert!(s.mutate_vault(change(&format!("../../assets/{}.png", id()))).is_err());
        assert_eq!(s.load().unwrap().notebooks[0].cover.as_ref(), Some(&asset.path));
    }
    #[test]
    fn invalid_or_missing_cover_assets_do_not_replace_existing_notes() {
        let (_dir, s) = store();
        let w = sample();
        s.save(&w).unwrap();
        let missing_asset = format!("../../assets/{}.png", id());
        for cover in [
            "preset:6",
            "preset:01",
            "",
            "https://example.com/cover.png",
            "../../assets/../../index.json",
            &missing_asset,
        ] {
            let mut invalid = sample();
            invalid.notebooks[0].cover = Some(cover.into());
            invalid.notebooks[0].documents.clear();
            if cover != missing_asset {
                assert!(s.save(&invalid).is_err());
            }
            let manifest = Manifest {
                format: "local-notebook".into(),
                version: 1,
                notebooks: index_of(&invalid),
            };
            let mut zip = ZipWriter::new(Cursor::new(vec![]));
            zip.start_file("manifest.json", SimpleFileOptions::default())
                .unwrap();
            zip.write_all(&serde_json::to_vec(&manifest).unwrap())
                .unwrap();
            assert!(s
                .import(
                    "invalid-cover.zip",
                    &zip.finish().unwrap().into_inner(),
                    None
                )
                .is_err());
            assert_eq!(s.load().unwrap(), w);
        }
    }
    #[test]
    fn rejects_traversal_and_keeps_existing_state() {
        let (_dir, s) = store();
        let w = sample();
        s.save(&w).unwrap();
        assert!(s.resolve_asset("../../assets/../../index.json").is_err());
        let mut zip = ZipWriter::new(Cursor::new(vec![]));
        zip.start_file("../escape.md", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(b"escape").unwrap();
        assert!(s
            .import("bad.zip", &zip.finish().unwrap().into_inner(), None)
            .is_err());
        assert_eq!(s.load().unwrap(), w);
    }
    #[test]
    fn removal_only_happens_after_committed_index() {
        let (_dir, s) = store();
        let w = sample();
        s.save(&w).unwrap();
        let path = s.root.join(document_path(
            &w.notebooks[0].id,
            &w.notebooks[0].documents[0].id,
        ));
        s.save(&Workspace::default()).unwrap();
        assert!(!path.exists());
        assert_eq!(s.load().unwrap(), Workspace::default());
    }
    #[test]
    fn utf8_markdown_import_is_lossless_and_invalid_ids_fail() {
        let (_dir, s) = store();
        let text = "---\ntitle: 测试\n---\n$x^2$\n";
        let w = s.import("test.md", text.as_bytes(), None).unwrap();
        assert_eq!(w.notebooks[0].documents[0].markdown, text);
        let mut invalid = sample();
        invalid.notebooks[0].id = "../../escape".into();
        assert!(s.save(&invalid).is_err());
    }
    #[test]
    #[cfg(not(mobile))]
    fn custom_directory_migration_keeps_sources_and_relative_attachments() {
        let (_dir, s) = store();
        let target = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        let asset = s.save_asset("image.png", b"portable image").unwrap();
        workspace.notebooks[0].cover = Some(asset.path.clone());
        workspace.notebooks[0].documents[0]
            .markdown
            .push_str(&format!("\n![image]({})", asset.path));
        s.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let relative = document_path(&book.id, &book.documents[0].id);
        let original = fs::read(s.root.join(&relative)).unwrap();
        let location = s
            .set_notebook_location(&book.id, target.path().to_str())
            .unwrap();
        let target = PathBuf::from(&location.path);
        assert!(location.custom);
        assert_eq!(fs::read(target.join(&relative)).unwrap(), original);
        assert_eq!(fs::read(s.root.join(&relative)).unwrap(), original);
        assert_eq!(
            fs::read(target.join("assets").join(asset_name(&asset.path).unwrap())).unwrap(),
            b"portable image"
        );
        // Relative paths resolve as ordinary files, without TypePro or an absolute path rewrite.
        assert_eq!(
            fs::read(target.join(&relative).parent().unwrap().join(&asset.path)).unwrap(),
            b"portable image"
        );
        assert_eq!(s.load().unwrap(), workspace);
        assert_eq!(s.get_notebook_location(&book.id).unwrap(), location);
        assert!(!serde_json::to_string(&workspace)
            .unwrap()
            .contains(&location.path));
        let bundle = s.export(Some(&book.id), None).unwrap();
        let mut zip = ZipArchive::new(Cursor::new(&bundle.bytes)).unwrap();
        assert!(zip.by_name("locations.json").is_err());
        let mut manifest = String::new();
        zip.by_name("manifest.json")
            .unwrap()
            .read_to_string(&mut manifest)
            .unwrap();
        assert!(!manifest.contains(&location.path));
        let (_portable_dir, portable) = store();
        let imported = portable
            .import("notebook.zip", &bundle.bytes, None)
            .unwrap();
        assert_eq!(
            portable
                .resolve_asset(imported.notebooks[0].cover.as_deref().unwrap())
                .unwrap(),
            asset.url
        );
        assert!(!portable.root.join("locations.json").exists());
    }
    #[test]
    #[cfg(not(mobile))]
    fn custom_directory_saves_new_assets_external_changes_and_return_to_default() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        s.save(&workspace).unwrap();
        let book_id = workspace.notebooks[0].id.clone();
        let relative = document_path(&book_id, &workspace.notebooks[0].documents[0].id);
        let original = fs::read(s.root.join(&relative)).unwrap();
        let location = s
            .set_notebook_location(&book_id, external.path().to_str())
            .unwrap();
        let root = PathBuf::from(location.path);
        let asset = s.save_asset("new.svg", b"new asset").unwrap();
        workspace.notebooks[0].documents[0].markdown =
            format!("new content\n![new]({})", asset.path);
        s.save(&workspace).unwrap();
        assert_eq!(fs::read(s.root.join(&relative)).unwrap(), original);
        assert_eq!(
            fs::read(root.join("assets").join(asset_name(&asset.path).unwrap())).unwrap(),
            b"new asset"
        );
        // An external edit and a new adjacent attachment are visible to load, resolve and ZIP.
        let external_name = format!("{}.png", id());
        fs::write(root.join("assets").join(&external_name), b"external asset").unwrap();
        let external_reference = format!("../../assets/{external_name}");
        let markdown = format!("# external\n![outside]({external_reference})");
        fs::write(root.join(&relative), &markdown).unwrap();
        let loaded = s.load().unwrap();
        assert_eq!(loaded.notebooks[0].documents[0].markdown, markdown);
        assert!(s
            .resolve_asset(&external_reference)
            .unwrap()
            .ends_with(&STANDARD.encode(b"external asset")));
        let bundle = s.export(Some(&book_id), None).unwrap();
        let (_portable_dir, portable) = store();
        let imported = portable
            .import("external.zip", &bundle.bytes, None)
            .unwrap();
        let imported_reference = asset_references(&imported.notebooks[0].documents[0].markdown)
            .into_iter()
            .next()
            .unwrap();
        assert!(portable
            .resolve_asset(&imported_reference)
            .unwrap()
            .ends_with(&STANDARD.encode(b"external asset")));
        let location = s.set_notebook_location(&book_id, None).unwrap();
        assert!(!location.custom);
        assert_eq!(
            fs::read_to_string(s.root.join(&relative)).unwrap(),
            markdown
        );
        assert_eq!(fs::read_to_string(root.join(&relative)).unwrap(), markdown);
        let history = s.root.join(".typepro-history").join(&book_id);
        let backup = fs::read_dir(history)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(
            fs::read(backup.join(Path::new(&relative).file_name().unwrap())).unwrap(),
            original
        );
        assert_eq!(s.load().unwrap(), loaded);
    }
    #[test]
    #[cfg(not(mobile))]
    fn failed_migration_and_path_collisions_leave_source_usable() {
        let (_dir, s) = store();
        let target = tempfile::tempdir().unwrap();
        let workspace = sample();
        s.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let relative = document_path(&book.id, &book.documents[0].id);
        fs::write(target.path().join("unrelated.txt"), b"do not touch").unwrap();
        assert!(s
            .set_notebook_location(&book.id, target.path().to_str())
            .is_err());
        assert_eq!(
            fs::read(target.path().join("unrelated.txt")).unwrap(),
            b"do not touch"
        );
        fs::remove_file(target.path().join("unrelated.txt")).unwrap();
        // A managed destination with a blocked document directory fails after staging bytes.
        atomic_write(
            &target.path().join(".typepro-notebook.json"),
            &serde_json::to_vec(&LocationOwner {
                version: 1,
                notebook: book.id.clone(),
            })
            .unwrap(),
        )
        .unwrap();
        fs::write(target.path().join("notebooks"), b"blocked").unwrap();
        assert!(s
            .set_notebook_location(&book.id, target.path().to_str())
            .is_err());
        assert_eq!(s.load().unwrap(), workspace);
        assert_eq!(
            fs::read_to_string(s.root.join(&relative)).unwrap(),
            book.documents[0].markdown
        );
        assert!(!s.root.join("locations.json").exists());
        assert!(!fs::read_dir(target.path()).unwrap().any(|f| f
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".typepro-migrate-")));
        assert!(s
            .set_notebook_location(&book.id, Some("relative/folder"))
            .is_err());
        assert!(s
            .set_notebook_location(&book.id, Some("/tmp/../escape"))
            .is_err());
        let nested = s.root.join("nested");
        fs::create_dir(&nested).unwrap();
        assert!(s.set_notebook_location(&book.id, nested.to_str()).is_err());
    }
    #[test]
    #[cfg(not(mobile))]
    fn external_directory_unavailability_never_falls_back_to_stale_default_copy() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let workspace = sample();
        s.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let location = s
            .set_notebook_location(&book.id, external.path().to_str())
            .unwrap();
        let root = PathBuf::from(location.path);
        assert_eq!(s.search_documents("离线笔记", 10, 0).unwrap().results.len(), 1);
        fs::remove_file(root.join(".typepro-notebook.json")).unwrap();
        assert!(s.search_documents("离线笔记", 10, 0).unwrap().results.is_empty());
        assert_eq!(s.search_documents("第一篇", 10, 0).unwrap().results.len(), 1);
        assert!(s.load().is_err());
        assert!(s.save(&Workspace::default()).is_err());
        assert!(!s.root.join("pending.json").exists());
        let index: VaultIndex =
            serde_json::from_slice(&fs::read(s.root.join("index.json")).unwrap()).unwrap();
        assert_eq!(index.notebooks.len(), 1);
    }
    #[test]
    #[cfg(not(mobile))]
    fn pending_save_recovers_into_mapped_directory_and_asset_collision_is_not_journaled() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        s.save(&workspace).unwrap();
        let book_id = workspace.notebooks[0].id.clone();
        s.set_notebook_location(&book_id, external.path().to_str())
            .unwrap();
        let relative = document_path(&book_id, &workspace.notebooks[0].documents[0].id);
        workspace.notebooks[0].documents[0].markdown = "recovered external save".into();
        atomic_write(
            &s.root.join("pending.json"),
            &serde_json::to_vec(&workspace).unwrap(),
        )
        .unwrap();
        assert_eq!(s.load().unwrap(), workspace);
        assert_eq!(
            fs::read_to_string(external.path().join(&relative)).unwrap(),
            "recovered external save"
        );
        let asset = s.save_asset("conflict.png", b"original asset").unwrap();
        fs::write(
            external
                .path()
                .join("assets")
                .join(asset_name(&asset.path).unwrap()),
            b"conflicting asset",
        )
        .unwrap();
        workspace.notebooks[0].documents[0].markdown = format!("![conflict]({})", asset.path);
        assert!(s.save(&workspace).is_err());
        assert!(!s.root.join("pending.json").exists());
        assert_eq!(
            s.load().unwrap().notebooks[0].documents[0].markdown,
            "recovered external save"
        );
    }
    #[test]
    #[cfg(not(mobile))]
    fn empty_notebook_migrates_and_missing_legacy_attachment_does_not_block_save() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        workspace.notebooks[0].documents.clear();
        s.save(&workspace).unwrap();
        let book_id = workspace.notebooks[0].id.clone();
        s.set_notebook_location(&book_id, external.path().to_str())
            .unwrap();
        assert_eq!(s.load().unwrap(), workspace);
        workspace.notebooks[0].documents.push(Document {
            id: id(),
            title: "missing old image".into(),
            updated_at: "".into(),
            markdown: format!("![missing](../../assets/{}.png)", id()),
        });
        s.save(&workspace).unwrap();
        assert_eq!(s.load().unwrap(), workspace);
        let another = tempfile::tempdir().unwrap();
        assert!(s
            .set_notebook_location(&book_id, another.path().to_str())
            .is_err());
        assert!(fs::read_dir(another.path()).unwrap().next().is_none());
        assert!(s.get_notebook_location(&book_id).unwrap().custom);
    }
    #[test]
    #[cfg(not(mobile))]
    fn moving_document_out_of_external_notebook_copies_its_external_only_asset() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let second_external = tempfile::tempdir().unwrap();
        let mut workspace = sample();
        workspace.notebooks.push(Notebook {
            id: id(),
            name: "default".into(),
            cover: None,
            documents: vec![],
        });
        workspace.notebooks.push(Notebook {
            id: id(),
            name: "external 2".into(),
            cover: None,
            documents: vec![],
        });
        s.save(&workspace).unwrap();
        let first_id = workspace.notebooks[0].id.clone();
        let third_id = workspace.notebooks[2].id.clone();
        s.set_notebook_location(&first_id, external.path().to_str())
            .unwrap();
        s.set_notebook_location(&third_id, second_external.path().to_str())
            .unwrap();
        let asset_name = format!("{}.png", id());
        let reference = format!("../../assets/{asset_name}");
        fs::write(
            external.path().join("assets").join(&asset_name),
            b"external only",
        )
        .unwrap();
        workspace.notebooks[0].documents[0].markdown = format!("![asset]({reference})");
        let document = workspace.notebooks[0].documents.remove(0);
        workspace.notebooks[1].documents.push(document.clone());
        workspace.notebooks[2].documents.push(Document {
            id: id(),
            ..document
        });
        s.save(&workspace).unwrap();
        assert_eq!(
            fs::read(s.root.join("assets").join(&asset_name)).unwrap(),
            b"external only"
        );
        assert_eq!(
            fs::read(second_external.path().join("assets").join(&asset_name)).unwrap(),
            b"external only"
        );
        assert_eq!(s.load().unwrap(), workspace);
        workspace.notebooks.remove(0);
        s.save(&workspace).unwrap();
        assert!(!s.locations().unwrap().notebooks.contains_key(&first_id));
        assert!(external.path().join(".typepro-notebook.json").exists());
    }
    #[test]
    #[cfg(all(unix, not(mobile)))]
    fn custom_directories_reject_overlap_and_symlinked_markdown_without_overwriting() {
        let (_dir, s) = store();
        let external = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let workspace = sample();
        s.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let location = s
            .set_notebook_location(&book.id, external.path().to_str())
            .unwrap();
        let root = PathBuf::from(location.path);
        let nested = root.join("nested");
        fs::create_dir(&nested).unwrap();
        assert!(s.set_notebook_location(&book.id, nested.to_str()).is_err());
        let relative = document_path(&book.id, &book.documents[0].id);
        fs::remove_file(root.join(&relative)).unwrap();
        let victim = outside.path().join("victim.md");
        fs::write(&victim, "untouched").unwrap();
        std::os::unix::fs::symlink(&victim, root.join(&relative)).unwrap();
        assert!(s.load().is_err());
        assert!(s.save(&workspace).is_err());
        assert_eq!(fs::read_to_string(victim).unwrap(), "untouched");
        assert!(!s.root.join("pending.json").exists());
    }
    #[test]
    #[cfg(all(unix, not(mobile)))]
    fn failed_location_commit_keeps_old_mapping_and_can_be_retried() {
        use std::os::unix::fs::PermissionsExt;
        let (_dir, s) = store();
        let first = tempfile::tempdir().unwrap();
        let second = tempfile::tempdir().unwrap();
        let workspace = sample();
        s.save(&workspace).unwrap();
        let book = &workspace.notebooks[0];
        let old_location = s
            .set_notebook_location(&book.id, first.path().to_str())
            .unwrap();
        let mapping = fs::read(s.root.join("locations.json")).unwrap();
        let permissions = fs::metadata(&s.root).unwrap().permissions();
        fs::set_permissions(&s.root, fs::Permissions::from_mode(0o500)).unwrap();
        let failed = s.set_notebook_location(&book.id, second.path().to_str());
        fs::set_permissions(&s.root, permissions).unwrap();
        assert!(failed.is_err());
        assert_eq!(fs::read(s.root.join("locations.json")).unwrap(), mapping);
        assert_eq!(s.get_notebook_location(&book.id).unwrap(), old_location);
        assert_eq!(s.load().unwrap(), workspace);
        let relative = document_path(&book.id, &book.documents[0].id);
        assert_eq!(
            fs::read_to_string(first.path().join(&relative)).unwrap(),
            book.documents[0].markdown
        );
        assert_eq!(
            fs::read_to_string(second.path().join(&relative)).unwrap(),
            book.documents[0].markdown
        );
        assert!(
            s.set_notebook_location(&book.id, second.path().to_str())
                .unwrap()
                .custom
        );
        assert_eq!(s.load().unwrap(), workspace);
    }
    #[test]
    #[cfg(mobile)]
    fn mobile_directory_commands_are_disabled_before_any_filesystem_access() {
        let (_dir, s) = store();
        assert!(s
            .get_notebook_location("not-an-id")
            .unwrap_err()
            .contains("手机版"));
        assert!(s
            .set_notebook_location("not-an-id", Some("/tmp"))
            .unwrap_err()
            .contains("手机版"));
        assert!(!s.root.join("locations.json").exists());
    }

    #[test]
    fn reorder_document_only_changes_the_chosen_notebooks_index() {
        let (_dir, storage) = store();
        let mut index = VaultIndex { notebooks: index_of(&sample()), ..VaultIndex::default() };
        index.notebooks.extend(index_of(&sample()));
        let first = index.notebooks[0].documents[0].clone();
        let middle = DocumentIndex { id: id(), ..first.clone() };
        let last = DocumentIndex { id: id(), ..first.clone() };
        index.notebooks[0].documents.extend([middle.clone(), last.clone()]);
        // No Markdown files exist. Pretty-printing also makes an unnecessary index rewrite observable.
        let path = storage.root.join("index.json");
        let original = serde_json::to_vec_pretty(&index).unwrap();
        fs::write(&path, &original).unwrap();
        let reorder = |source: &str, target: &str, after: bool| {
            let op = serde_json::from_value(serde_json::json!({
                "op": "reorderDocument", "notebookId": index.notebooks[0].id,
                "documentId": source, "targetId": target, "after": after,
            })).unwrap();
            storage.mutate_vault(op)
        };
        let other = &index.notebooks[1].documents[0].id;
        assert!(reorder(other, &first.id, false).is_err());
        assert!(reorder(&first.id, other, true).is_err());
        assert!(reorder(&first.id, "invalid", true).is_err());
        reorder(&first.id, &first.id, true).unwrap();
        reorder(&first.id, &middle.id, false).unwrap();
        reorder(&last.id, &middle.id, true).unwrap();
        assert_eq!(fs::read(&path).unwrap(), original);

        let mut expected = index.notebooks.clone();
        expected[0].documents.rotate_left(1);
        assert_eq!(reorder(&first.id, &last.id, true).unwrap().notebooks, expected);
        assert_eq!(storage.load_vault_index().unwrap().notebooks, expected);
        reorder(&first.id, &middle.id, false).unwrap();
        assert_eq!(storage.load_vault_index().unwrap().notebooks, index.notebooks);
        assert!(!storage.root.join("notebooks").exists());
    }

    #[test]
    fn o1_vault_index_read_save_mutate_search_and_legacy_migration() {
        let (_dir, storage) = store();
        let nb_id = id();
        let doc_id = id();
        // Create notebook & doc via O(1) mutate_vault
        let idx = storage.mutate_vault(VaultOp::CreateNotebook {
            id: nb_id.clone(), name: "架构笔记".into(), cover: Some("preset:1".into())
        }).unwrap();
        assert_eq!(idx.notebooks.len(), 1);
        let idx = storage.mutate_vault(VaultOp::CreateDocument {
            notebook_id: nb_id.clone(), id: doc_id.clone(), title: "第一篇".into(),
            markdown: "# 第一篇\n\n包含关键词 ProseMirror 速度飞快".into(),
            updated_at: "2026-12-09T00:00:00Z".into(),
        }).unwrap();
        assert_eq!(idx.notebooks[0].documents.len(), 1);
        // O(1) read & save single document
        let doc = storage.read_document(&nb_id, &doc_id).unwrap();
        assert!(doc.markdown.contains("ProseMirror"));
        storage.save_document(
            &nb_id, &doc_id, "改名后".into(),
            "# 改名后\n\n更新后的正文 TypeProFast".into(),
            "2026-12-09T01:00:00Z".into(),
        ).unwrap();
        let reloaded = storage.read_document(&nb_id, &doc_id).unwrap();
        assert_eq!(reloaded.title, "改名后");
        assert!(reloaded.markdown.contains("TypeProFast"));
        // Rust streaming search
        let res = storage.search_documents("typeprofast", 10, 0).unwrap();
        assert_eq!(res.results.len(), 1);
        assert!(res.results[0].match_in_body);
        assert!(res.results[0].snippet.contains("TypeProFast"));
        // Asset protocol raw read
        let asset = storage.save_asset_protocol("pic.png", b"PNGDATA").unwrap();
        let fname = asset.path.strip_prefix("../../assets/").unwrap();
        let (bytes, mime) = storage.read_asset_raw(fname).unwrap();
        assert_eq!(bytes, b"PNGDATA");
        assert_eq!(mime, "image/png");
    }

    #[test]
    fn o1_save_document_scales_independently_of_vault_size() {
        let (_dir, storage) = store();
        let mut ws = Workspace::default();
        let filler = "TypePro 架构重构性能测试正文段落，用于验证千文档笔记库下的 I/O 复杂度与延迟。\n\n".repeat(20);
        for i in 0..20 {
            let nb = id();
            let mut docs = Vec::new();
            for j in 0..50 {
                docs.push(Document {
                    id: id(), title: format!("Notebook {i} Doc {j}"),
                    markdown: format!("# Notebook {i} Doc {j}\n\n{filler}{}", if i == 19 && j == 49 { "UNIQUE_BENCH_NEEDLE" } else { "" }),
                    updated_at: "2026-12-09T00:00:00Z".into(),
                });
            }
            ws.notebooks.push(Notebook { id: nb, name: format!("Book {i}"), cover: None, documents: docs });
        }
        let t_legacy_save = std::time::Instant::now();
        storage.save(&ws).unwrap();
        let legacy_save_ms = t_legacy_save.elapsed().as_secs_f64() * 1000.0;

        let t_legacy_load = std::time::Instant::now();
        let _ = storage.load().unwrap();
        let legacy_load_ms = t_legacy_load.elapsed().as_secs_f64() * 1000.0;

        let t_idx = std::time::Instant::now();
        let idx = storage.load_vault_index().unwrap();
        let idx_ms = t_idx.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(idx.notebooks.len(), 20);

        let nb_id = ws.notebooks[0].id.clone();
        let doc_id = ws.notebooks[0].documents[0].id.clone();

        let t_read = std::time::Instant::now();
        let _ = storage.read_document(&nb_id, &doc_id).unwrap();
        let read_ms = t_read.elapsed().as_secs_f64() * 1000.0;

        let t_save = std::time::Instant::now();
        storage.save_document(&nb_id, &doc_id, "Updated".into(), "# Updated\n\nFast!".into(), "2026-12-09T02:00:00Z".into()).unwrap();
        let save_ms = t_save.elapsed().as_secs_f64() * 1000.0;

        let t_search = std::time::Instant::now();
        let found = storage.search_documents("unique_bench_needle", 20, 0).unwrap();
        let search_ms = t_search.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(found.results.len(), 1);

        eprintln!(
            "[bench 1000-docs] legacy_load={legacy_load_ms:.2}ms vs o1_index={idx_ms:.2}ms ({:.1}x) | legacy_save={legacy_save_ms:.2}ms vs o1_save={save_ms:.2}ms ({:.1}x) | read_doc={read_ms:.2}ms | search={search_ms:.2}ms",
            legacy_load_ms / idx_ms.max(0.01),
            legacy_save_ms / save_ms.max(0.01),
        );
        assert_eq!(storage.read_document(&nb_id, &doc_id).unwrap().markdown, "# Updated\n\nFast!");
        assert!(save_ms < 200.0, "O(1) save took too long: {save_ms:.2}ms");
    }

    #[test]
    fn index_json_remains_1_8_8_compatible_across_o1_operations() {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Legacy188Index {
            version: u8,
            notebooks: Vec<NotebookIndex>,
            plugins: Vec<Plugin>,
            #[serde(default)]
            extensions: Option<ExtensionState>,
        }

        let (_dir, s) = store();
        let nb = id();
        let doc = id();
        s.mutate_vault(VaultOp::CreateNotebook { id: nb.clone(), name: "Compat".into(), cover: None }).unwrap();
        s.mutate_vault(VaultOp::CreateDocument {
            notebook_id: nb.clone(), id: doc.clone(), title: "Note".into(),
            markdown: "# Note".into(), updated_at: "2026-12-09T00:00:00Z".into(),
        }).unwrap();
        // Empty plugins must STILL serialize `"plugins":[]` for 1.8.8!
        let parsed_empty: Legacy188Index = serde_json::from_slice(&fs::read(s.root.join("index.json")).unwrap()).unwrap();
        assert_eq!(parsed_empty.version, 1);
        assert_eq!(parsed_empty.notebooks.len(), 1);
        assert!(parsed_empty.plugins.is_empty());

        // Save plugins + extension entry + save_document: 1.8.8 must still read everything directly from index.json
        let plugin = Plugin {
            manifest: PluginManifest {
                id: "notebook.daily-checkin".into(), name: "每日打卡".into(), version: "1.1.0".into(),
                description: Some("test".into()), api_version: 3, permissions: vec!["storage".into()],
                network_origins: vec![],
            },
            code: "".into(),
            files: BTreeMap::from([("main.js".into(), "export default {}".into())]),
            enabled: true, market: None,
        };
        s.mutate_vault(VaultOp::SavePlugins { plugins: vec![plugin], extensions: None }).unwrap();
        s.mutate_vault(VaultOp::PutExtensionEntry {
            entry: ExtensionEntry {
                plugin_id: "notebook.daily-checkin".into(), key: "k".into(),
                value: serde_json::json!({"ok": true}), updated_at: "2026-12-09T00:00:01Z".into(),
                device_id: id(), deleted: None,
            },
        }).unwrap();
        s.save_document(&nb, &doc, "Note 2".into(), "# Note 2".into(), "2026-12-09T00:00:02Z".into()).unwrap();

        let bytes_before = fs::read(s.root.join("index.json")).unwrap();
        let legacy: Legacy188Index = serde_json::from_slice(&bytes_before).unwrap();
        assert_eq!(legacy.plugins.len(), 1);
        assert_eq!(legacy.extensions.as_ref().unwrap().entries.len(), 1);
        assert_eq!(legacy.notebooks[0].documents[0].title, "Note 2");

        // load_vault_index must be a pure read and never mutate index.json
        let loaded = s.load_vault_index().unwrap();
        assert_eq!(loaded.plugins.len(), 1);
        assert_eq!(fs::read(s.root.join("index.json")).unwrap(), bytes_before);
    }
}
