fn main() {
    println!("cargo:rustc-check-cfg=cfg(typepro_native_qa)");
    println!("cargo:rerun-if-env-changed=TYPEPRO_NATIVE_QA");
    let qa = std::env::var("TYPEPRO_NATIVE_QA").as_deref() == Ok("1");
    if qa || std::env::var_os("CARGO_CFG_TYPEPRO_NATIVE_QA").is_some() {
        assert_eq!(std::env::var("PROFILE").as_deref(), Ok("debug"), "TypePro native QA requires the debug profile");
        assert_eq!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("macos"), "TypePro native QA requires macOS");
        println!("cargo:rustc-cfg=typepro_native_qa");
    }
    tauri_build::build();
    // Android 15+ devices can use 16 KB pages; NDK r27 still defaults to 4 KB.
    let target = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let arch = std::env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();
    if target == "android" && matches!(arch.as_str(), "aarch64" | "x86_64") {
        println!("cargo:rustc-link-arg=-Wl,-z,max-page-size=16384");
    }
}
