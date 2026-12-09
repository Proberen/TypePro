use super::*;
use crate::{storage::{validate_extensions, Document, ExtensionState, Notebook, MAX_EXTENSIONS}, validate};
use base64::{engine::general_purpose::STANDARD, Engine};
use sha1::{Digest, Sha1};
use std::{collections::{BTreeMap, BTreeSet}, sync::Arc};
use tokio::sync::Semaphore;

const MANIFEST: &str = ".typepro/manifest.json";
const EXTENSIONS: &str = ".typepro/extensions.json";
const MAX_TOTAL: usize = 256 * 1024 * 1024;
const MAX_FILES: usize = 10_000;
const BLOB_CONCURRENCY: usize = 6;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    format: String, version: u8, notebooks: Vec<Book>, assets: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")] extensions: Option<String>,
    source: Source, synced_at: String,
}
#[derive(PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Book { id: String, name: String, #[serde(default, skip_serializing_if = "Option::is_none")] cover: Option<String>, documents: Vec<Doc> }
#[derive(PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Doc { id: String, title: String, updated_at: String, path: String, sha: String }
#[derive(Serialize, Deserialize)]
struct Checkpoint { head: String, snapshot: SyncSnapshot }
#[derive(Clone)]
struct Entry { sha: String, size: usize }

#[derive(Deserialize)]
struct GhOwner { login: String }
#[derive(Deserialize)]
struct GhRepo { id: u64, name: String, private: bool, #[serde(default)] archived: bool, default_branch: String, owner: GhOwner }
#[derive(Deserialize)]
struct GhInstallPerms { contents: Option<String> }
#[derive(Deserialize)]
struct GhInstallation { id: u64, app_slug: Option<String>, repository_selection: Option<String>, account: Option<GhOwner>, permissions: Option<GhInstallPerms> }
#[derive(Deserialize)]
struct GhInstallationsResp { installations: Vec<GhInstallation> }
#[derive(Deserialize)]
struct GhReposResp { repositories: Vec<GhRepo> }
#[derive(Deserialize)]
struct GhTreeItem { path: String, #[serde(rename = "type")] kind: String, mode: String, sha: String, size: Option<u64> }
#[derive(Deserialize)]
struct GhTree { #[serde(default)] truncated: bool, tree: Vec<GhTreeItem> }

fn sha(value: &str) -> Result<()> {
    if !validate::valid_sha1(value) { return Err("GitHub 返回了无效的文件标识（仅支持 SHA-1 仓库）".into()); }
    Ok(())
}
fn id(value: &str) -> Result<()> { validate::valid_id(value).map_err(|_| "无效的同步笔记标识".into()) }

fn valid_file(value: &str) -> bool {
    if value == MANIFEST || value == EXTENSIONS || validate::is_asset_path(value) { return true; }
    let mut p = value.split('/');
    matches!((p.next(), p.next(), p.next(), p.next()),
        (Some("notebooks"), Some(nb), Some(doc), None) if id(nb).is_ok() && doc.strip_suffix(".md").is_some_and(|s| id(s).is_ok()))
}

fn blob_sha(bytes: &[u8]) -> String {
    let mut h = Sha1::new();
    h.update(format!("blob {}\0", bytes.len()).as_bytes());
    h.update(bytes);
    format!("{:x}", h.finalize())
}

fn validate_snapshot(s: &SyncSnapshot) -> Result<()> {
    if s.format != "typepro-github" || s.version != 1 || s.notebooks.len() > 1000
        || s.source.name.trim().is_empty() || s.source.name.len() > 256
        || s.source.platform.trim().is_empty() || s.source.platform.len() > 64
        || s.source.name.chars().chain(s.source.platform.chars()).any(char::is_control)
        || id(&s.source.device_id).is_err() || s.synced_at.len() > 128 || !s.synced_at.ends_with('Z')
        || chrono::DateTime::parse_from_rfc3339(&s.synced_at).is_err()
    { return Err("不支持的 TypePro 同步数据".into()); }
    if let Some(ext) = &s.extensions { validate_extensions(ext)?; }
    let (mut ids, mut count, mut total) = (BTreeSet::new(), 0usize, 0usize);
    for book in &s.notebooks {
        id(&book.id)?;
        if book.name.len() > 1024 || !ids.insert(&book.id) { return Err("笔记名称过长或标识重复".into()); }
        for doc in &book.documents {
            id(&doc.id)?;
            count += 1; total = total.saturating_add(doc.markdown.len());
            if !ids.insert(&doc.id) || doc.title.len() > 1024 || doc.updated_at.len() > 128 || doc.markdown.len() > 16 * 1024 * 1024 {
                return Err("同步文档无效或超过容量限制".into());
            }
        }
    }
    if count > 5000 || total > MAX_TOTAL { return Err("笔记库超过同步容量限制".into()); }
    Ok(())
}

fn validate_asset_references(snapshot: &SyncSnapshot, paths: &BTreeSet<&str>) -> Result<()> {
    for book in &snapshot.notebooks {
        if let Some(cover) = validate::cover_asset(book.cover.as_deref()).map_err(|_| "同步封面路径无效".to_string())? {
            if !paths.contains(&cover[6..]) { return Err("同步清单缺少笔记封面附件".into()); }
        }
        for doc in &book.documents {
            for r in validate::find_asset_references(&doc.markdown) {
                if !paths.contains(&r[6..]) { return Err("同步清单缺少文档引用的附件".into()); }
            }
        }
    }
    Ok(())
}

async fn fetch_blob(cache_dir: PathBuf, owner: String, token: String, entry: Entry) -> Result<Vec<u8>> {
    let cache = cache_dir.join("blobs").join(&entry.sha);
    if fs::metadata(&cache).is_ok_and(|m| m.len() == entry.size as u64) {
        let bytes = fs::read(&cache).map_err(|_| "无法读取同步文件缓存")?;
        if blob_sha(&bytes) == entry.sha { return Ok(bytes); }
    }
    let (status, val) = http::request(&token, Method::GET, &["repos", &owner, REPOSITORY, "git", "blobs", &entry.sha], None, &[]).await?;
    let val = http::success(status, val)?;
    if val.get("encoding").and_then(Value::as_str) != Some("base64") { return Err("GitHub 文件编码无效".into()); }
    let compact: String = text(&val, "content")?.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = STANDARD.decode(compact).map_err(|_| "GitHub 文件编码无效")?;
    if bytes.len() != entry.size || blob_sha(&bytes) != entry.sha { return Err("GitHub 文件完整性检查失败".into()); }
    write_bytes(&cache, &bytes)?;
    Ok(bytes)
}

impl Github {
    fn cache_root(&self, config: &Config) -> Result<PathBuf> {
        let account = config.account.as_ref().ok_or("AUTH_REQUIRED:请先连接 GitHub")?;
        if !valid_login(&account.login) { return Err("无效的 GitHub 账号".into()); }
        let repo = Self::repository(config)?;
        let rid = config.repository_id.ok_or("INSTALLATION_REQUIRED:请重新检查笔记仓库连接")?;
        Ok(self.root.join("repositories").join(&config.client_id).join(account.login.to_ascii_lowercase())
            .join(REPOSITORY).join(rid.to_string()).join(blob_sha(repo.default_branch.as_bytes())))
    }
    fn installed_url(config: &Config) -> String { format!("https://github.com/apps/{}/installations/new", config.app_slug) }
    fn repository(config: &Config) -> Result<&Repository> {
        let repo = config.repository.as_ref().ok_or("INSTALLATION_REQUIRED:请先准备笔记仓库")?;
        if repo.name != REPOSITORY || !config.account.as_ref().is_some_and(|a| a.login.eq_ignore_ascii_case(&repo.owner)) {
            return Err("笔记仓库必须属于当前 GitHub 账号".into());
        }
        Ok(repo)
    }
    async fn verify_repository(&self, app: &AppHandle, config: &Config, token: &str, repo: &Repository) -> Result<()> {
        let raw = self.api(app, config, token, Method::GET, &["repos", &repo.owner, REPOSITORY], None).await?;
        let info: GhRepo = serde_json::from_value(raw).map_err(|_| "PRIVATE_REPOSITORY_REQUIRED:仅支持当前账号下未归档的私有 typepro-notes 仓库")?;
        if !info.private || info.archived || !info.owner.login.eq_ignore_ascii_case(&repo.owner) || info.name != REPOSITORY {
            return Err("PRIVATE_REPOSITORY_REQUIRED:仅支持当前账号下未归档的私有 typepro-notes 仓库".into());
        }
        if config.repository_id.is_some_and(|id| info.id != id) || info.default_branch != repo.default_branch {
            return Err("REPOSITORY_CHANGED:仓库或默认分支已改变，请重新检查笔记仓库连接".into());
        }
        Ok(())
    }
    async fn installed(&self, app: &AppHandle, config: &Config, token: &str) -> Result<bool> {
        let resp: GhInstallationsResp = serde_json::from_value(
            self.api(app, config, token, Method::GET, &["user", "installations"], None).await?,
        ).map_err(|_| "GitHub 安装信息不完整")?;
        let matches_account = |login: &str| config.account.as_ref().is_some_and(|a| a.login.eq_ignore_ascii_case(login));
        let Some(inst) = resp.installations.into_iter().find(|i| {
            i.app_slug.as_deref() == Some(&config.app_slug) && i.account.as_ref().is_some_and(|a| matches_account(&a.login))
        }) else { return Ok(false); };
        if inst.repository_selection.as_deref() != Some("selected") || inst.permissions.and_then(|p| p.contents).as_deref() != Some("write") {
            return Ok(false);
        }
        let repos: GhReposResp = serde_json::from_value(
            self.api(app, config, token, Method::GET, &["user", "installations", &inst.id.to_string(), "repositories"], None).await?,
        ).map_err(|_| "GitHub 安装仓库信息不完整")?;
        Ok(repos.repositories.len() == 1 && repos.repositories[0].name == REPOSITORY && matches_account(&repos.repositories[0].owner.login))
    }
    async fn ready_context(&self, app: &AppHandle) -> Result<(u64, Config, String)> {
        let generation = self.cancellation.load(Ordering::SeqCst);
        let config = self.inner.lock().await.config.clone();
        let token = self.token(app, &config).await?;
        let repo = Self::repository(&config)?;
        self.verify_repository(app, &config, &token, repo).await?;
        if !self.installed(app, &config, &token).await? {
            return Err("INSTALLATION_REQUIRED:请只将私有 typepro-notes 仓库授权给 TypePro".into());
        }
        Ok((generation, config, token))
    }
    pub async fn prepare_repository(&self, app: &AppHandle) -> Result<RepositoryPreparation> {
        let mut inner = self.inner.lock().await;
        let token = self.token(app, &inner.config).await?;
        let account = inner.config.account.clone().ok_or("AUTH_REQUIRED:请先连接 GitHub")?;
        let (status, mut value) = self.raw_api(app, &inner.config, &token, Method::GET, &["repos", &account.login, REPOSITORY], None).await?;
        if status == reqwest::StatusCode::NOT_FOUND {
            let (created, body) = self.raw_api(app, &inner.config, &token, Method::POST, &["user", "repos"], Some(&json!({
                "name": REPOSITORY, "private": true, "auto_init": true,
                "description": "TypePro private notes", "has_issues": false, "has_projects": false, "has_wiki": false
            }))).await?;
            if created.is_success() { value = body; }
            else if matches!(created.as_u16(), 403 | 404 | 422) {
                return Ok(RepositoryPreparation { status: "installation_required".into(), installation_url: Some(Self::installed_url(&inner.config)), state: self.state(app, &inner.config)? });
            } else { http::success(created, body)?; }
        } else { http::success(status, value.clone())?; }
        let info: GhRepo = serde_json::from_value(value).map_err(|_| "GitHub 仓库信息无效")?;
        if !info.private { return Err("PRIVATE_REPOSITORY_REQUIRED:已存在的 typepro-notes 不是私有仓库，请先在 GitHub 检查仓库设置".into()); }
        if info.default_branch.is_empty() || info.default_branch.len() > 255 || info.default_branch.chars().any(char::is_control) {
            return Err("GitHub 默认分支无效".into());
        }
        let repo = Repository { url: format!("https://github.com/{}/{}", account.login, REPOSITORY), owner: account.login, name: REPOSITORY.into(), default_branch: info.default_branch };
        if inner.config.repository_id != Some(info.id) || inner.config.repository.as_ref().is_some_and(|p| p.default_branch != repo.default_branch) {
            inner.config.last_synced_at = None; inner.config.last_source = None;
        }
        inner.config.repository_id = Some(info.id);
        self.verify_repository(app, &inner.config, &token, &repo).await?;
        inner.config.repository = Some(repo);
        self.save_config(&inner.config)?;
        let installed = self.installed(app, &inner.config, &token).await?;
        Ok(RepositoryPreparation {
            status: if installed { "ready" } else { "installation_required" }.into(),
            installation_url: (!installed).then(|| Self::installed_url(&inner.config)),
            state: self.state(app, &inner.config)?,
        })
    }
    async fn head(&self, app: &AppHandle, config: &Config, token: &str, repo: &Repository) -> Result<String> {
        let v = self.api(app, config, token, Method::GET, &["repos", &repo.owner, REPOSITORY, "git", "ref", "heads", &repo.default_branch], None).await?;
        let r = v.get("object").and_then(|o| o.get("sha")).and_then(Value::as_str).ok_or("GitHub 分支标识无效")?;
        sha(r)?; Ok(r.into())
    }
    async fn tree(&self, app: &AppHandle, config: &Config, token: &str, repo: &Repository, head: &str) -> Result<(String, BTreeMap<String, Entry>)> {
        let commit = self.api(app, config, token, Method::GET, &["repos", &repo.owner, REPOSITORY, "git", "commits", head], None).await?;
        let tree_sha = commit.get("tree").and_then(|t| t.get("sha")).and_then(Value::as_str).ok_or("GitHub 文件树无效")?.to_owned();
        sha(&tree_sha)?;
        let (status, val) = self.raw_api_query(app, config, token, Method::GET, &["repos", &repo.owner, REPOSITORY, "git", "trees", &tree_sha], None, &[("recursive", "1")]).await?;
        let parsed: GhTree = serde_json::from_value(http::success(status, val)?).map_err(|_| "GitHub 文件树不完整")?;
        if parsed.truncated { return Err("GitHub 文件树超过同步容量限制，未覆盖任何本地笔记".into()); }
        let (mut entries, mut total) = (BTreeMap::new(), 0usize);
        for file in parsed.tree {
            if !valid_file(&file.path) { continue; }
            if file.kind != "blob" || file.mode != "100644" { return Err("同步文件不能使用目录、符号链接或可执行模式".into()); }
            sha(&file.sha)?;
            let size = file.size.ok_or("GitHub 文件大小无效")?;
            let limit = match file.path.as_str() {
                MANIFEST => 8 * 1024 * 1024, EXTENSIONS => MAX_EXTENSIONS,
                p if validate::is_asset_path(p) => 32 * 1024 * 1024, _ => 16 * 1024 * 1024,
            };
            if size > limit as u64 { return Err("GitHub 文件超过同步容量限制".into()); }
            total = total.saturating_add(size as usize);
            if entries.insert(file.path, Entry { sha: file.sha, size: size as usize }).is_some() { return Err("GitHub 文件树存在重复路径".into()); }
            if entries.len() > MAX_FILES || total > MAX_TOTAL { return Err("GitHub 笔记库超过容量限制".into()); }
        }
        Ok((tree_sha, entries))
    }
    async fn fetch_blobs_parallel(&self, config: &Config, token: &str, repo: &Repository, generation: u64, items: Vec<(String, Entry)>) -> Result<BTreeMap<String, Vec<u8>>> {
        let (cache_dir, sem) = (self.cache_root(config)?, Arc::new(Semaphore::new(BLOB_CONCURRENCY)));
        let handles: Vec<_> = items.into_iter().map(|(path, entry)| {
            let (permit, cd, owner, tok) = (Arc::clone(&sem), cache_dir.clone(), repo.owner.clone(), token.to_owned());
            (path, tauri::async_runtime::spawn(async move {
                let _g = permit.acquire_owned().await.map_err(|_| "同步任务已取消".to_string())?;
                fetch_blob(cd, owner, tok, entry).await
            }))
        }).collect();
        let mut out = BTreeMap::new();
        for (path, h) in handles {
            self.check_cancelled(generation)?;
            out.insert(path, h.await.map_err(|_| "同步任务异常中止".to_string())??);
        }
        Ok(out)
    }
    pub async fn read_remote(&self, app: &AppHandle) -> Result<RemoteRead> {
        let (generation, config, token) = self.ready_context(app).await?;
        let repo = Self::repository(&config)?;
        let head = self.head(app, &config, &token, repo).await?;
        let base = read_json::<Checkpoint>(&self.cache_root(&config)?.join("base.json"), MAX_TOTAL as u64 + 32 * 1024 * 1024)?.map(|c| c.snapshot);
        let (_, files) = self.tree(app, &config, &token, repo, &head).await?;
        let Some(entry) = files.get(MANIFEST) else {
            self.check_cancelled(generation)?;
            return Ok(RemoteRead { wire: ReadRemoteResult { head, base, remote: None }, assets: vec![] });
        };
        let manifest: Manifest = serde_json::from_slice(&fetch_blob(self.cache_root(&config)?, repo.owner.clone(), token.clone(), entry.clone()).await?)
            .map_err(|_| "远端 TypePro 清单无效，未覆盖任何本地笔记")?;
        let (mut needed, mut referenced) = (Vec::new(), BTreeSet::from([MANIFEST.to_owned()]));
        for book in &manifest.notebooks {
            id(&book.id)?;
            for doc in &book.documents {
                id(&doc.id)?;
                if doc.path != format!("notebooks/{}/{}.md", book.id, doc.id) || !referenced.insert(doc.path.clone()) { return Err("远端文档路径无效或重复".into()); }
                let e = files.get(&doc.path).ok_or("远端清单引用的文档不存在")?;
                if doc.sha != e.sha { return Err("远端文档与清单不一致".into()); }
                needed.push((doc.path.clone(), e.clone()));
            }
        }
        for (path, expected) in &manifest.assets {
            if !validate::is_asset_path(path) || !referenced.insert(path.clone()) { return Err("远端附件路径无效".into()); }
            let e = files.get(path).ok_or("远端清单引用的附件不存在")?;
            if &e.sha != expected { return Err("远端附件与清单不一致".into()); }
            needed.push((path.clone(), e.clone()));
        }
        if let Some(expected) = &manifest.extensions {
            let e = files.get(EXTENSIONS).ok_or("远端插件数据不存在")?;
            if &e.sha != expected { return Err("远端插件数据与清单不一致".into()); }
            needed.push((EXTENSIONS.to_owned(), e.clone()));
        }
        let mut blobs = self.fetch_blobs_parallel(&config, &token, repo, generation, needed).await?;
        let mut notebooks = Vec::new();
        for book in manifest.notebooks {
            let mut documents = Vec::new();
            for doc in book.documents {
                let markdown = String::from_utf8(blobs.remove(&doc.path).ok_or("远端文档读取缺失")?).map_err(|_| "远端 Markdown 不是 UTF-8")?;
                documents.push(Document { id: doc.id, title: doc.title, markdown, updated_at: doc.updated_at });
            }
            notebooks.push(Notebook { id: book.id, name: book.name, cover: book.cover, documents });
        }
        let mut assets = Vec::new();
        for (path, _) in manifest.assets { assets.push(SyncFile { bytes: blobs.remove(&path).ok_or("远端附件读取缺失")?, path }); }
        let extensions = if manifest.extensions.is_some() {
            let state: ExtensionState = serde_json::from_slice(&blobs.remove(EXTENSIONS).ok_or("远端插件数据缺失")?).map_err(|_| "远端插件数据无效，未覆盖本地数据")?;
            validate_extensions(&state)?; Some(state)
        } else { None };
        let snapshot = SyncSnapshot { format: manifest.format, version: manifest.version, notebooks, extensions, source: manifest.source, synced_at: manifest.synced_at };
        validate_snapshot(&snapshot)?;
        validate_asset_references(&snapshot, &assets.iter().map(|a| a.path.as_str()).collect())?;
        Ok(RemoteRead { wire: ReadRemoteResult { head, base, remote: Some(snapshot) }, assets })
    }
    pub async fn publish(&self, app: &AppHandle, expected_head: String, workspace: SyncWorkspace, files: Vec<SyncFile>) -> Result<PublishResult> {
        sha(&expected_head)?;
        let (generation, config, token) = self.ready_context(app).await?;
        let repo = Self::repository(&config)?;
        if self.head(app, &config, &token, repo).await? != expected_head { return Err("REMOTE_CHANGED:远端已更新，请重新同步".into()); }
        let snapshot = SyncSnapshot {
            format: "typepro-github".into(), version: workspace.version, notebooks: workspace.notebooks, extensions: workspace.extensions,
            source: Source { device_id: config.device_id.clone(), name: config.device_name.clone(), platform: if cfg!(target_os = "android") { "android" } else { "macos" }.into() },
            synced_at: chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true),
        };
        validate_snapshot(&snapshot)?;
        let (mut content, mut total) = (BTreeMap::new(), 0usize);
        for file in files {
            if !valid_file(&file.path) || file.path == MANIFEST || file.path == EXTENSIONS || content.contains_key(&file.path) || file.bytes.len() > 32 * 1024 * 1024 {
                return Err("无效的同步文件".into());
            }
            total = total.saturating_add(file.bytes.len());
            content.insert(file.path, file.bytes);
        }
        if content.len() + 1 > MAX_FILES || total > MAX_TOTAL { return Err("笔记库超过同步容量限制".into()); }
        validate_asset_references(&snapshot, &content.keys().map(String::as_str).collect())?;
        let mut books = Vec::new();
        for book in &snapshot.notebooks {
            let mut documents = Vec::new();
            for doc in &book.documents {
                let path = format!("notebooks/{}/{}.md", book.id, doc.id);
                if content.get(&path).map(Vec::as_slice) != Some(doc.markdown.as_bytes()) { return Err("同步正文与本地快照不一致，请重试".into()); }
                documents.push(Doc { id: doc.id.clone(), title: doc.title.clone(), updated_at: doc.updated_at.clone(), path, sha: blob_sha(doc.markdown.as_bytes()) });
            }
            books.push(Book { id: book.id.clone(), name: book.name.clone(), cover: book.cover.clone(), documents });
        }
        let extension_hash = if let Some(ext) = &snapshot.extensions {
            let bytes = serde_json::to_vec(ext).map_err(|_| "无法生成插件同步文件")?;
            let hash = blob_sha(&bytes); total = total.saturating_add(bytes.len());
            content.insert(EXTENSIONS.into(), bytes); Some(hash)
        } else { None };
        let assets = content.iter().filter(|(p, _)| validate::is_asset_path(p)).map(|(p, b)| (p.clone(), blob_sha(b))).collect();
        let manifest = Manifest { format: snapshot.format.clone(), version: snapshot.version, notebooks: books, assets, extensions: extension_hash, source: snapshot.source.clone(), synced_at: snapshot.synced_at.clone() };
        let manifest_bytes = serde_json::to_vec_pretty(&manifest).map_err(|_| "无法生成同步清单")?;
        if content.len() + 1 > MAX_FILES || manifest_bytes.len() > 8 * 1024 * 1024 || total.saturating_add(manifest_bytes.len()) > MAX_TOTAL {
            return Err("笔记清单超过同步容量限制".into());
        }
        content.insert(MANIFEST.into(), manifest_bytes);
        let (base_tree, existing) = self.tree(app, &config, &token, repo, &expected_head).await?;
        let previous = if let Some(entry) = existing.get(MANIFEST) {
            let prev: Manifest = serde_json::from_slice(&fetch_blob(self.cache_root(&config)?, repo.owner.clone(), token.clone(), entry.clone()).await?)
                .map_err(|_| "远端 TypePro 清单无效，停止上传")?;
            if prev.format != "typepro-github" || prev.version != 1 { return Err("不支持的远端 TypePro 清单版本".into()); }
            let owned = prev.notebooks.iter().flat_map(|b| b.documents.iter().map(|d| (d.path.as_str(), &d.sha)))
                .chain(prev.assets.iter().map(|(p, h)| (p.as_str(), h))).chain(prev.extensions.iter().map(|h| (EXTENSIONS, h)));
            for (path, exp) in owned {
                if !valid_file(path) || !existing.get(path).is_some_and(|e| &e.sha == exp) { return Err("远端文件与 TypePro 清单不一致，未覆盖任何远端内容".into()); }
            }
            if prev.notebooks == manifest.notebooks && prev.assets == manifest.assets && prev.extensions == manifest.extensions {
                let unchanged = SyncSnapshot { source: prev.source, synced_at: prev.synced_at, ..snapshot };
                validate_snapshot(&unchanged)?; self.check_cancelled(generation)?;
                return Ok(PublishResult { head: expected_head, snapshot: unchanged });
            }
            Some(prev)
        } else { None };

        let (cache_dir, sem) = (self.cache_root(&config)?, Arc::new(Semaphore::new(BLOB_CONCURRENCY)));
        let uploads: Vec<_> = content.iter().filter_map(|(path, bytes)| {
            let hash = blob_sha(bytes);
            if existing.get(path).is_some_and(|e| e.sha == hash) { return None; }
            let (permit, owner, tok, cd, path, bytes) = (Arc::clone(&sem), repo.owner.clone(), token.clone(), cache_dir.clone(), path.clone(), bytes.clone());
            Some(tauri::async_runtime::spawn(async move {
                let _g = permit.acquire_owned().await.map_err(|_| "同步任务已取消".to_string())?;
                let (st, val) = http::request(&tok, Method::POST, &["repos", &owner, REPOSITORY, "git", "blobs"], Some(&json!({"content": STANDARD.encode(&bytes), "encoding": "base64"})), &[]).await?;
                if text(&http::success(st, val)?, "sha")? != hash { return Err("GitHub 上传文件完整性检查失败".into()); }
                write_bytes(&cd.join("blobs").join(&hash), &bytes)?;
                Ok::<Value, String>(json!({"path": path, "mode":"100644", "type":"blob", "sha": hash}))
            }))
        }).collect();
        let mut changes = Vec::with_capacity(uploads.len());
        for h in uploads { self.check_cancelled(generation)?; changes.push(h.await.map_err(|_| "同步上传异常中止".to_string())??); }
        if let Some(prev) = previous {
            for path in prev.notebooks.iter().flat_map(|b| b.documents.iter().map(|d| d.path.clone()))
                .chain(prev.assets.into_keys()).chain(prev.extensions.map(|_| EXTENSIONS.to_owned()))
            {
                if !valid_file(&path) { return Err("远端 TypePro 清单路径无效".into()); }
                if !content.contains_key(&path) && existing.contains_key(&path) {
                    changes.push(json!({"path": path, "mode":"100644", "type":"blob", "sha": Value::Null}));
                }
            }
        }
        self.check_cancelled(generation)?;
        let tree = self.api(app, &config, &token, Method::POST, &["repos", &repo.owner, REPOSITORY, "git", "trees"], Some(&json!({"base_tree": base_tree, "tree": changes}))).await?;
        let tree_sha = text(&tree, "sha")?; sha(tree_sha)?;
        let commit = self.api(app, &config, &token, Method::POST, &["repos", &repo.owner, REPOSITORY, "git", "commits"], Some(&json!({"message": format!("TypePro sync · {}", config.device_name), "tree": tree_sha, "parents": [expected_head]}))).await?;
        let new_head = text(&commit, "sha")?.to_owned(); sha(&new_head)?;
        self.check_cancelled(generation)?;
        self.api(app, &config, &token, Method::PATCH, &["repos", &repo.owner, REPOSITORY, "git", "refs", "heads", &repo.default_branch], Some(&json!({"sha": new_head, "force": false}))).await?;
        Ok(PublishResult { head: new_head, snapshot })
    }
    pub async fn checkpoint(&self, app: &AppHandle, head: String, snapshot: SyncSnapshot) -> Result<()> {
        sha(&head)?; validate_snapshot(&snapshot)?;
        let mut inner = self.inner.lock().await;
        if Credentials::load(app, &inner.config.client_id)?.is_none() { return Err("AUTH_REQUIRED:请先连接 GitHub".into()); }
        Self::repository(&inner.config)?;
        write_json(&self.cache_root(&inner.config)?.join("base.json"), &Checkpoint { head, snapshot: snapshot.clone() })?;
        inner.config.last_synced_at = Some(chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
        inner.config.last_source = Some(snapshot.source);
        self.save_config(&inner.config)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn git_blob_integrity_and_path_boundary() {
        assert_eq!(blob_sha(b"hello\n"), "ce013625030ba8dba906f756967f9e9ca394464a");
        assert!(valid_file("notebooks/11111111-1111-4111-8111-111111111111/22222222-2222-4222-8222-222222222222.md"));
        assert!(valid_file("assets/11111111-1111-4111-8111-111111111111.png"));
        for invalid in ["../../secret", "assets/../../secret", ".github/workflows/x.yml", "notebooks/x.md", "assets/not-a-uuid.png"] {
            assert!(!valid_file(invalid));
        }
        assert!(sha("../../secret").is_err());
    }
    fn snapshot() -> SyncSnapshot {
        SyncSnapshot {
            format: "typepro-github".into(), version: 1,
            notebooks: vec![Notebook {
                id: "11111111-1111-4111-8111-111111111111".into(), name: "笔记".into(), cover: Some("preset:0".into()),
                documents: vec![Document {
                    id: "22222222-2222-4222-8222-222222222222".into(), title: "文档".into(),
                    markdown: "![图](../../assets/33333333-3333-4333-8333-333333333333.png)".into(), updated_at: "2026-10-21T00:00:00Z".into(),
                }],
            }],
            extensions: None,
            source: Source { device_id: "44444444-4444-4444-8444-444444444444".into(), name: "Mac".into(), platform: "macos".into() },
            synced_at: "2026-10-21T00:00:00Z".into(),
        }
    }
    #[test]
    fn missing_referenced_images_are_rejected_before_import() {
        let mut snapshot = snapshot();
        validate_snapshot(&snapshot).unwrap();
        assert!(validate_asset_references(&snapshot, &BTreeSet::new()).is_err());
        let assets = BTreeSet::from(["assets/33333333-3333-4333-8333-333333333333.png"]);
        validate_asset_references(&snapshot, &assets).unwrap();
        snapshot.notebooks[0].cover = Some("../../assets/55555555-5555-4555-8555-555555555555.png".into());
        assert!(validate_asset_references(&snapshot, &assets).is_err());
        snapshot.notebooks[0].cover = Some("../../secret".into());
        assert!(validate_asset_references(&snapshot, &assets).is_err());
    }
    #[test]
    fn account_repository_and_branch_have_separate_merge_bases() {
        let directory = tempfile::tempdir().unwrap();
        let github = Github::new(directory.path().to_path_buf()).unwrap();
        let mut config = Config::default();
        config.account = Some(Account { login: "owner".into(), avatar_url: String::new() });
        config.repository = Some(Repository { owner: "owner".into(), name: REPOSITORY.into(), url: String::new(), default_branch: "main".into() });
        config.repository_id = Some(100);
        let initial = github.cache_root(&config).unwrap();
        config.repository_id = Some(101);
        assert_ne!(github.cache_root(&config).unwrap(), initial);
        config.repository_id = Some(100);
        config.repository.as_mut().unwrap().default_branch = "other/branch".into();
        assert_ne!(github.cache_root(&config).unwrap(), initial);
        config.repository.as_mut().unwrap().default_branch = "main".into();
        config.account.as_mut().unwrap().login = "other".into();
        config.repository.as_mut().unwrap().owner = "other".into();
        assert_ne!(github.cache_root(&config).unwrap(), initial);
    }
}
