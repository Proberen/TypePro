package com.localnotes.notebook

import android.app.Activity
import android.net.Uri
import android.provider.OpenableColumns
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class TransferArgs {
    lateinit var uri: String
    var filePath: String = ""
}

/** Uses only access already granted by Android's system document picker. */
@TauriPlugin
class TransferPlugin(private val activity: Activity) : Plugin(activity) {
    private fun contentUri(value: String): Uri {
        val uri = Uri.parse(value)
        require(uri.scheme == "content" && !uri.authority.isNullOrEmpty()) { "Invalid content URI" }
        return uri
    }

    @Command
    fun writeTransfer(invoke: Invoke) {
        Thread({
            try {
                val args = invoke.parseArgs(TransferArgs::class.java)
                val cacheRoot = activity.cacheDir.canonicalFile
                val source = File(args.filePath).canonicalFile
                require(source.parentFile == cacheRoot && source.isFile && source.length() <= 128L * 1024 * 1024) {
                    "Invalid transfer source"
                }
                source.inputStream().use { input ->
                    activity.contentResolver.openOutputStream(contentUri(args.uri), "wt")?.use { output ->
                        input.copyTo(output, 64 * 1024)
                        output.flush()
                    } ?: throw IllegalStateException("Cannot open destination")
                }
                invoke.resolve(JSObject())
            } catch (error: Exception) {
                invoke.reject(error.message ?: "Cannot export file")
            }
        }, "notebook-export").start()
    }

    @Command
    fun getName(invoke: Invoke) {
        try {
            val args = invoke.parseArgs(TransferArgs::class.java)
            val uri = contentUri(args.uri)
            var name = "导入文档.md"
            activity.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
                if (cursor.moveToFirst()) {
                    val column = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (column >= 0) name = cursor.getString(column) ?: name
                }
            }
            val result = JSObject()
            result.put("name", name)
            invoke.resolve(result)
        } catch (error: Exception) {
            invoke.reject(error.message ?: "Cannot read file name")
        }
    }
}
