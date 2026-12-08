# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile
# Native startup looks up this inherited method by its exact JNI name and return type.
-keep class com.localnotes.notebook.TauriActivity {
    public app.tauri.plugin.PluginManager getPluginManager();
}
# Tauri registers this app-local plugin and parses its arguments reflectively.
-keep class com.localnotes.notebook.TransferPlugin { *; }
-keep class com.localnotes.notebook.TransferArgs { *; }
-keep class com.localnotes.notebook.GithubSecretsPlugin { *; }
-keep class com.localnotes.notebook.SecretArgs { *; }
