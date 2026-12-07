package com.localnotes.notebook

import android.app.Activity
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.Plugin

@TauriPlugin
class PluginSecretsPlugin(activity: Activity) : Plugin(activity) {
    private val store = SecretStore(activity, "typepro.plugin.credentials.v1", "typepro_plugin_secure")

    @Command
    fun saveSecret(invoke: Invoke) = store.save(invoke, "Cannot save plugin credential securely")

    @Command
    fun loadSecret(invoke: Invoke) = store.load(invoke, "Cannot read plugin credential securely; enter the key again")

    @Command
    fun removeSecret(invoke: Invoke) = store.remove(invoke, "Cannot remove plugin credential")
}
