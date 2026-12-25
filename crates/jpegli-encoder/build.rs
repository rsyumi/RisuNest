use std::{env, path::PathBuf};

fn main() {
    for path in ["native", "vendor", "CMakeLists.txt"] {
        println!("cargo:rerun-if-changed={path}");
    }
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let mut config = cmake::Config::new(".");
    config.profile("Release");
    match os.as_str() {
        "android" => {
            for var in ["NDK_HOME", "ANDROID_NDK_HOME"] {
                println!("cargo:rerun-if-env-changed={var}");
            }
            let ndk = PathBuf::from(
                env::var_os("NDK_HOME")
                    .or_else(|| env::var_os("ANDROID_NDK_HOME"))
                    .expect("Set NDK_HOME"),
            );
            let abi = match arch.as_str() {
                "aarch64" => "arm64-v8a",
                "arm" => "armeabi-v7a",
                "x86_64" => "x86_64",
                "x86" => "x86",
                _ => panic!("unsupported Android architecture: {arch}"),
            };
            config
                .define(
                    "CMAKE_TOOLCHAIN_FILE",
                    ndk.join("build/cmake/android.toolchain.cmake"),
                )
                .define("ANDROID_ABI", abi)
                .define("ANDROID_PLATFORM", "android-24")
                .define("ANDROID_STL", "c++_shared")
                .generator("Ninja");
        }
        "ios" => {
            let target = env::var("TARGET").unwrap();
            let simulator = target.ends_with("-sim") || arch == "x86_64";
            config.define(
                "CMAKE_OSX_SYSROOT",
                if simulator {
                    "iphonesimulator"
                } else {
                    "iphoneos"
                },
            );
        }
        _ => {}
    }
    let dst = config.build();
    println!(
        "cargo:rustc-link-search=native={}",
        dst.join("lib").display()
    );
    println!("cargo:rustc-link-lib=static=risunest_jpegli");
    match os.as_str() {
        "android" => println!("cargo:rustc-link-lib=c++_shared"),
        "macos" | "ios" => println!("cargo:rustc-link-lib=c++"),
        "windows" if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "msvc" => {}
        _ => println!("cargo:rustc-link-lib=stdc++"),
    }
}
