//! Device-local JSON records. Each record type keeps its original keychain service and Android plugin.
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::AppHandle;

#[cfg(all(typepro_native_qa, not(debug_assertions)))]
compile_error!("TypePro native QA requires debug assertions");

#[cfg(all(target_os = "macos", not(any(test, typepro_native_qa))))]
use security_framework::passwords as mac_passwords;
#[cfg(all(target_os = "macos", any(test, typepro_native_qa)))]
#[path = "../tests/support/memory_keychain.rs"]
mod mac_passwords;

#[derive(Clone, Serialize, Deserialize)]
pub struct Credentials {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at: Option<i64>,
    pub refresh_expires_at: Option<i64>,
}

#[derive(Serialize, Deserialize)]
pub struct Credential {
    pub origin: String,
    pub key: String,
}

#[derive(Clone, Copy)]
pub enum Namespace { Github, Plugin }

impl Namespace {
    fn select(self, github: &'static str, plugin: &'static str) -> &'static str {
        match self { Self::Github => github, Self::Plugin => plugin }
    }
}

impl DeviceSecret for Credentials { const STORE: Namespace = Namespace::Github; }
impl DeviceSecret for Credential { const STORE: Namespace = Namespace::Plugin; }

#[cfg(target_os = "android")]
struct Mobile<T>(tauri::plugin::PluginHandle<tauri::Wry>, std::marker::PhantomData<T>);

pub trait DeviceSecret: Serialize + DeserializeOwned + Send + Sync + 'static {
    const STORE: Namespace;

    fn init() -> tauri::plugin::TauriPlugin<tauri::Wry> {
        tauri::plugin::Builder::new(Self::STORE.select("notebook-github-secrets", "notebook-plugin-secrets"))
            .setup(|_app, _api| {
                #[cfg(target_os = "android")]
                {
                    use tauri::Manager;
                    let class = Self::STORE.select("GithubSecretsPlugin", "PluginSecretsPlugin");
                    let handle = _api.register_android_plugin("com.localnotes.notebook", class)?;
                    _app.manage(Mobile::<Self>(handle, std::marker::PhantomData));
                }
                Ok(())
            })
            .build()
    }

    #[cfg(target_os = "macos")]
    fn service() -> &'static str {
        Self::STORE.select("com.localnotes.notebook.github", "com.localnotes.notebook.plugins")
    }

    #[cfg(target_os = "android")]
    fn invoke<R: DeserializeOwned>(app: &AppHandle, command: &str, account: &str, value: Option<String>) -> Result<R, tauri::plugin::mobile::PluginInvokeError> {
        use tauri::Manager;
        app.state::<Mobile<Self>>().0.run_mobile_plugin(command, serde_json::json!({ "account": account, "value": value }))
    }

    fn load(_app: &AppHandle, account: &str) -> Result<Option<Self>, String> {
        let store = Self::STORE;
        #[cfg(target_os = "macos")]
        let bytes = match mac_passwords::get_generic_password(Self::service(), account) {
            Ok(bytes) => bytes,
            Err(e) if e.code() == -25300 => return Ok(None),
            Err(_) => return Err(store.select("无法读取 macOS 钥匙串中的 GitHub 凭据", "无法读取 macOS 钥匙串中的插件凭据").into()),
        };
        #[cfg(target_os = "android")]
        let bytes = {
            #[derive(Deserialize)]
            struct Reply { value: Option<String> }
            let reply: Reply = Self::invoke(_app, "loadSecret", account, None)
                .map_err(|_| store.select("无法读取 Android 安全存储中的 GitHub 凭据", "无法读取 Android 安全存储中的插件凭据"))?;
            let Some(value) = reply.value else { return Ok(None) };
            value.into_bytes()
        };
        #[cfg(any(target_os = "macos", target_os = "android"))]
        return serde_json::from_slice(&bytes).map(Some).map_err(|_| store.select("GitHub 安全凭据损坏，请重新连接", "插件凭据记录损坏，请重新配置").into());
        #[cfg(not(any(target_os = "macos", target_os = "android")))]
        Err(store.select("此平台暂不支持 GitHub 安全凭据存储", "此平台暂不支持插件安全凭据存储").into())
    }

    fn save(&self, _app: &AppHandle, account: &str) -> Result<(), String> {
        let store = Self::STORE;
        #[cfg(any(target_os = "macos", target_os = "android"))]
        let value = serde_json::to_string(self).map_err(|_| store.select("无法编码 GitHub 凭据", "无法编码插件凭据"))?;
        #[cfg(target_os = "macos")]
        return mac_passwords::set_generic_password(Self::service(), account, value.as_bytes())
            .map_err(|_| store.select("无法将 GitHub 凭据存入 macOS 钥匙串", "无法将插件凭据存入 macOS 钥匙串").into());
        #[cfg(target_os = "android")]
        return Self::invoke::<serde_json::Value>(_app, "saveSecret", account, Some(value)).map(|_| ())
            .map_err(|_| store.select("无法将 GitHub 凭据存入 Android 安全存储", "无法将插件凭据存入 Android 安全存储").into());
        #[cfg(not(any(target_os = "macos", target_os = "android")))]
        Err(store.select("此平台暂不支持 GitHub 安全凭据存储", "此平台暂不支持插件安全凭据存储").into())
    }

    fn remove(_app: &AppHandle, account: &str) -> Result<(), String> {
        #[cfg(target_os = "macos")]
        return match mac_passwords::delete_generic_password(Self::service(), account) {
            Ok(()) => Ok(()),
            Err(e) if e.code() == -25300 => Ok(()),
            Err(_) => Err(Self::STORE.select("无法从 macOS 钥匙串移除 GitHub 凭据", "无法移除 macOS 钥匙串中的插件凭据").into()),
        };
        #[cfg(target_os = "android")]
        return Self::invoke::<serde_json::Value>(_app, "removeSecret", account, None).map(|_| ())
            .map_err(|_| Self::STORE.select("无法移除 Android GitHub 凭据", "无法移除 Android 安全存储中的插件凭据").into());
        #[cfg(not(any(target_os = "macos", target_os = "android")))]
        Ok(())
    }
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn mac_credentials_replace_remove_and_isolate_the_same_account() {
    use mac_passwords::{delete_generic_password as remove, get_generic_password as load, set_generic_password as save};
    let account = "typepro-unit-test";
    let github = Credentials::service();
    let plugin = Credential::service();
    assert_eq!(load(github, account).unwrap_err().code(), -25300);
    save(github, account, b"first").unwrap();
    save(plugin, account, b"plugin").unwrap();
    save(github, account, b"replacement").unwrap();
    assert_eq!(load(github, account).unwrap(), b"replacement");
    remove(github, account).unwrap();
    assert_eq!(remove(github, account).unwrap_err().code(), -25300);
    assert_eq!(load(plugin, account).unwrap(), b"plugin");
    remove(plugin, account).unwrap();
}
