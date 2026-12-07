package com.localnotes.notebook

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@TauriPlugin
class GithubSecretsPlugin(activity: Activity) : Plugin(activity) {
    private val store = SecretStore(activity, "typepro.github.credentials.v1", "typepro_github_secure")

    @Command
    fun saveSecret(invoke: Invoke) = store.save(invoke, "Cannot save GitHub credentials securely")

    @Command
    fun loadSecret(invoke: Invoke) = store.load(invoke, "Cannot read GitHub credentials securely; reconnect GitHub")

    @Command
    fun removeSecret(invoke: Invoke) = store.remove(invoke, "Cannot remove GitHub credentials")
}
