mod app_downloads;
mod app_installer;
mod app_updates;
mod device_secrets;
mod github;
mod net;
mod plugin_market;
mod plugin_services;
mod storage;
mod transfer;
mod validate;

use device_secrets::{Credential, Credentials, DeviceSecret};
use github::{
    Authorization, AuthorizationPoll, Github, GithubStatus, PublishResult, ReadRemoteResult,
    RepositoryPreparation, SyncSnapshot, SyncWorkspace,
};
use std::sync::{Arc, RwLock};
use storage::{
    Asset, Document, NotebookLocation, SearchResult, Storage, TransferFile, VaultIndex, VaultOp,
    Workspace,
};
use tauri::{AppHandle, Manager, State, WebviewWindow};

type Response<T> = Result<T, String>;
struct Store(Arc<RwLock<Storage>>);
struct Service<T>(Result<T, String>);
impl<T> Service<T> {
    fn get(&self) -> Response<&T> { self.0.as_ref().map_err(Clone::clone) }
}

fn require_main(window: &WebviewWindow) -> Response<()> {
    if window.label() != "main" { return Err("窗口无权访问此操作".into()); }
    Ok(())
}

async fn write_store<T: Send + 'static>(
    w: &WebviewWindow, s: &State<'_, Store>, op: impl FnOnce(&Storage) -> Response<T> + Send + 'static,
) -> Response<T> {
    require_main(w)?;
    let store = Arc::clone(&s.0);
    tauri::async_runtime::spawn_blocking(move || {
        let guard = store.write().map_err(|_| "存储暂时不可用，请重启应用".to_string())?;
        // Replay an interrupted workspace save before accepting any newer document.
        guard.recover()?;
        op(&guard)
    }).await.map_err(|e| e.to_string())?
}

async fn read_store<T: Send + 'static>(
    w: &WebviewWindow, s: &State<'_, Store>, op: impl FnOnce(&Storage) -> Response<T> + Send + 'static,
) -> Response<T> {
    require_main(w)?;
    let store = Arc::clone(&s.0);
    tauri::async_runtime::spawn_blocking(move || {
        let reader = store.read().map_err(|_| "存储暂时不可用，请重启应用".to_string())?;
        if !reader.needs_recovery() { return op(&reader); }
        drop(reader);
        let guard = store.write().map_err(|_| "存储暂时不可用，请重启应用".to_string())?;
        guard.recover()?;
        op(&guard)
    }).await.map_err(|e| e.to_string())?
}

fn raw_body(req: &tauri::ipc::Request<'_>, err: &str) -> Response<Vec<u8>> {
    match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => Ok(b.clone()),
        tauri::ipc::InvokeBody::Json(_) => Err(err.into()),
    }
}

fn header_str(req: &tauri::ipc::Request<'_>, key: &str) -> Option<String> {
    req.headers().get(key).and_then(|v| v.to_str().ok()).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn percent_decode(input: &str) -> String {
    let b = input.as_bytes();
    let (mut out, mut i) = (Vec::with_capacity(b.len()), 0);
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Some(val) = std::str::from_utf8(&b[i + 1..i + 3]).ok().and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(val); i += 3; continue;
            }
        }
        out.push(b[i]); i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| input.to_string())
}

// --- O(1) Vault & Storage Commands ---

#[tauri::command]
async fn load_vault_index(w: WebviewWindow, s: State<'_, Store>) -> Response<VaultIndex> {
    read_store(&w, &s, |st| st.load_vault_index()).await
}
#[tauri::command]
async fn read_document(w: WebviewWindow, s: State<'_, Store>, notebook_id: String, document_id: String) -> Response<Document> {
    read_store(&w, &s, move |st| st.read_document(&notebook_id, &document_id)).await
}
#[tauri::command]
async fn save_document(w: WebviewWindow, s: State<'_, Store>, notebook_id: String, document_id: String, title: String, markdown: String, updated_at: String) -> Response<()> {
    write_store(&w, &s, move |st| st.save_document(&notebook_id, &document_id, title, markdown, updated_at)).await
}
#[tauri::command]
async fn mutate_vault(w: WebviewWindow, s: State<'_, Store>, op: VaultOp) -> Response<VaultIndex> {
    write_store(&w, &s, move |st| st.mutate_vault(op)).await
}
#[tauri::command]
async fn search_documents(w: WebviewWindow, s: State<'_, Store>, query: String, limit: Option<usize>, offset: Option<usize>) -> Response<SearchResult> {
    read_store(&w, &s, move |st| st.search_documents(&query, limit.unwrap_or(30), offset.unwrap_or(0))).await
}
#[tauri::command]
async fn load_workspace(w: WebviewWindow, s: State<'_, Store>) -> Response<Workspace> {
    read_store(&w, &s, |st| st.load()).await
}
#[tauri::command]
async fn save_workspace(w: WebviewWindow, s: State<'_, Store>, workspace: Workspace) -> Response<()> {
    write_store(&w, &s, move |st| st.save(&workspace)).await
}
#[tauri::command]
async fn import_bundle(w: WebviewWindow, s: State<'_, Store>, request: tauri::ipc::Request<'_>) -> Response<VaultIndex> {
    let name = header_str(&request, "x-file-name").map(|v| percent_decode(&v)).unwrap_or_else(|| "导入文档.md".into());
    let notebook_id = header_str(&request, "x-notebook-id");
    let bytes = raw_body(&request, "导入请求必须为原始二进制")?;
    write_store(&w, &s, move |st| { st.import(&name, &bytes, notebook_id.as_deref())?; st.load_vault_index() }).await
}
#[tauri::command]
async fn export_bundle(w: WebviewWindow, s: State<'_, Store>, notebook_id: Option<String>, document_id: Option<String>) -> Response<TransferFile> {
    read_store(&w, &s, move |st| st.export(notebook_id.as_deref(), document_id.as_deref())).await
}
#[tauri::command]
async fn export_markdown(w: WebviewWindow, s: State<'_, Store>, notebook_id: String, document_id: String) -> Response<TransferFile> {
    read_store(&w, &s, move |st| st.export_markdown(&notebook_id, &document_id)).await
}
#[tauri::command]
async fn save_asset(w: WebviewWindow, s: State<'_, Store>, request: tauri::ipc::Request<'_>) -> Response<Asset> {
    let name = header_str(&request, "x-file-name").map(|v| percent_decode(&v)).unwrap_or_else(|| "asset.bin".into());
    let bytes = raw_body(&request, "附件上传必须为原始二进制")?;
    write_store(&w, &s, move |st| st.save_asset_protocol(&name, &bytes)).await
}
#[tauri::command]
async fn resolve_asset(w: WebviewWindow, s: State<'_, Store>, path: String) -> Response<String> {
    read_store(&w, &s, move |st| st.resolve_asset(&path)).await
}
#[tauri::command]
async fn get_storage_path(w: WebviewWindow, s: State<'_, Store>) -> Response<String> {
    read_store(&w, &s, |st| Ok(st.root.to_string_lossy().into_owned())).await
}
#[tauri::command]
async fn get_notebook_location(w: WebviewWindow, s: State<'_, Store>, notebook_id: String) -> Response<NotebookLocation> {
    read_store(&w, &s, move |st| st.get_notebook_location(&notebook_id)).await
}
#[tauri::command]
async fn set_notebook_location(w: WebviewWindow, s: State<'_, Store>, notebook_id: String, path: Option<String>) -> Response<NotebookLocation> {
    write_store(&w, &s, move |st| st.set_notebook_location(&notebook_id, path.as_deref())).await
}

// --- GitHub Sync Commands ---

#[tauri::command]
async fn github_status(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>) -> Response<GithubStatus> {
    require_main(&w)?; gh.get()?.status(&app).await
}
#[tauri::command]
async fn github_configure(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>, client_id: String, app_slug: String, interval_minutes: u16, device_name: String) -> Response<GithubStatus> {
    require_main(&w)?; gh.get()?.configure(&app, client_id, app_slug, interval_minutes, device_name).await
}
#[tauri::command]
async fn github_start_authorization(w: WebviewWindow, gh: State<'_, Service<Github>>) -> Response<Authorization> {
    require_main(&w)?; gh.get()?.start_authorization().await
}
#[tauri::command]
async fn github_poll_authorization(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>) -> Response<AuthorizationPoll> {
    require_main(&w)?; gh.get()?.poll_authorization(&app).await
}
#[tauri::command]
async fn github_cancel_authorization(w: WebviewWindow, gh: State<'_, Service<Github>>) -> Response<()> {
    require_main(&w)?; gh.get()?.cancel_authorization().await; Ok(())
}
#[tauri::command]
async fn github_prepare_repository(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>) -> Response<RepositoryPreparation> {
    require_main(&w)?; gh.get()?.prepare_repository(&app).await
}
#[tauri::command]
async fn github_read_remote(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>, store: State<'_, Store>) -> Response<ReadRemoteResult> {
    require_main(&w)?;
    let read = gh.get()?.read_remote(&app).await?;
    let assets = read.assets;
    write_store(&w, &store, move |s| s.import_sync_assets(&assets)).await?;
    Ok(read.wire)
}
#[tauri::command]
async fn github_publish(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>, store: State<'_, Store>, expected_head: String, workspace: SyncWorkspace) -> Response<PublishResult> {
    require_main(&w)?;
    let ws = workspace.as_workspace();
    let files = read_store(&w, &store, move |s| s.export_sync_files(&ws)).await?;
    gh.get()?.publish(&app, expected_head, workspace, files).await
}
#[tauri::command]
async fn github_checkpoint(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>, head: String, snapshot: SyncSnapshot) -> Response<()> {
    require_main(&w)?; gh.get()?.checkpoint(&app, head, snapshot).await
}
#[tauri::command]
async fn github_disconnect(w: WebviewWindow, app: AppHandle, gh: State<'_, Service<Github>>) -> Response<GithubStatus> {
    require_main(&w)?; gh.get()?.disconnect(&app).await
}

// --- Plugin Market & App Update Commands ---

#[tauri::command]
async fn plugin_market_catalog(w: WebviewWindow, m: State<'_, plugin_market::Market>) -> Response<plugin_market::Catalog> {
    require_main(&w)?; m.catalog().await
}
#[tauri::command]
async fn plugin_market_download(w: WebviewWindow, m: State<'_, plugin_market::Market>, id: String, version: String, sha256: String) -> Response<tauri::ipc::Response> {
    require_main(&w)?; Ok(tauri::ipc::Response::new(m.download(&id, &version, &sha256).await?))
}
#[tauri::command]
async fn plugin_market_restore(w: WebviewWindow, m: State<'_, plugin_market::Market>, entry: plugin_market::CatalogPlugin) -> Response<tauri::ipc::Response> {
    require_main(&w)?; Ok(tauri::ipc::Response::new(m.restore(entry).await?))
}
#[tauri::command]
async fn app_check_updates(w: WebviewWindow, u: State<'_, app_updates::Updater>) -> Response<app_updates::UpdateCheck> {
    require_main(&w)?; u.check().await
}
#[tauri::command]
async fn app_download_update(w: WebviewWindow, d: State<'_, Service<Arc<app_downloads::Downloads>>>, version: String) -> Response<app_downloads::DownloadState> {
    require_main(&w)?; d.get()?.start(version)
}
#[tauri::command]
async fn app_update_download_status(w: WebviewWindow, d: State<'_, Service<Arc<app_downloads::Downloads>>>) -> Response<app_downloads::DownloadState> {
    require_main(&w)?; d.get()?.status()
}
#[tauri::command]
async fn app_cancel_update_download(w: WebviewWindow, d: State<'_, Service<Arc<app_downloads::Downloads>>>) -> Response<app_downloads::DownloadState> {
    require_main(&w)?; d.get()?.cancel()
}
#[tauri::command]
async fn app_open_update_installer(app: AppHandle, w: WebviewWindow, d: State<'_, Service<Arc<app_downloads::Downloads>>>) -> Response<()> {
    require_main(&w)?; d.get()?.open(&app).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(transfer::init())
        .plugin(app_installer::init())
        .plugin(Credentials::init())
        .plugin(Credential::init())
        .manage(plugin_services::PluginServices::new())
        .manage(plugin_market::Market)
        .manage(app_updates::Updater)
        .register_uri_scheme_protocol("typepro-asset", |ctx, req| {
            let name = req.uri().path().trim_start_matches('/');
            let resp = (|| -> Response<(Vec<u8>, &'static str)> {
                let store = ctx.app_handle().state::<Store>();
                let guard = store.0.read().map_err(|_| "存储不可用".to_string())?;
                guard.read_asset_raw(name)
            })();
            match resp {
                Ok((bytes, mime)) => tauri::http::Response::builder()
                    .status(200)
                    .header("Content-Type", mime)
                    .header("Cache-Control", "public, max-age=31536000, immutable")
                    .body(bytes).unwrap(),
                Err(_) => tauri::http::Response::builder().status(404).body(Vec::new()).unwrap(),
            }
        })
        .setup(|app| {
            let data = app.path().app_data_dir()?;
            app.manage(Service(Github::new(data.join("github-sync"))));
            let downloads = app.path().app_cache_dir().map_err(|e| e.to_string())
                .and_then(|p| app_downloads::Downloads::new(p.join("updates"))).map(Arc::new);
            app.manage(Service(downloads));
            let root = data.join("workspace");
            std::fs::create_dir_all(&root)?;
            app.manage(Store(Arc::new(RwLock::new(Storage::new(root)))));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            app_check_updates, app_download_update, app_update_download_status, app_cancel_update_download, app_open_update_installer,
            plugin_market_catalog, plugin_market_download, plugin_market_restore,
            plugin_services::plugin_session_start, plugin_services::plugin_session_stop,
            plugin_services::plugin_network_request, plugin_services::plugin_network_cancel,
            plugin_services::plugin_secret_configure, plugin_services::plugin_secret_status, plugin_services::plugin_secret_remove,
            github_status, github_configure, github_start_authorization, github_poll_authorization, github_cancel_authorization,
            github_prepare_repository, github_read_remote, github_publish, github_checkpoint, github_disconnect,
            load_vault_index, read_document, save_document, mutate_vault, search_documents,
            load_workspace, save_workspace, import_bundle, export_bundle, export_markdown,
            save_asset, resolve_asset, get_storage_path, get_notebook_location, set_notebook_location,
            transfer::write_transfer_uri, transfer::get_transfer_name
        ])
        .build(tauri::generate_context!())
        .expect("无法启动笔记")
        .run(|app, event| {
            #[cfg(desktop)]
            if let tauri::RunEvent::ExitRequested { api, .. } = event {
                if let Some(window) = app.get_webview_window("main") {
                    api.prevent_exit();
                    let _ = window.close();
                }
            }
            #[cfg(mobile)]
            let _ = (app, event);
        });
}
