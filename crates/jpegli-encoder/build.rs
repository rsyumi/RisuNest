use std::{env, path::PathBuf};

fn add_android_sdk_tools(config: &mut cmake::Config) {
    for var in ["ANDROID_HOME", "ANDROID_SDK_ROOT", "PATH"] {
        println!("cargo:rerun-if-env-changed={var}");
    }
    let Some(sdk) = env::var_os("ANDROID_HOME").or_else(|| env::var_os("ANDROID_SDK_ROOT")) else {
        return;
    };
    let Ok(packages) = PathBuf::from(sdk).join("cmake").read_dir() else {
        return;
    };
    let tools = packages.flatten().filter_map(|entry| {
        let version = entry
            .file_name()
            .to_str()?
            .split('.')
            .map(str::parse::<u32>)
            .collect::<Result<Vec<_>, _>>()
            .ok()?;
        let bin = entry.path().join("bin");
        ["cmake", "ninja"]
            .iter()
            .all(|name| {
                bin.join(format!("{name}{}", env::consts::EXE_SUFFIX))
                    .is_file()
            })
            .then_some((version, bin))
    });
    if let Some((_, bin)) = tools.max() {
        // Prefer the caller's toolchain and keep the SDK fallback local to CMake.
        let path = env::var_os("PATH").unwrap_or_default();
        if let Ok(path) = env::join_paths(env::split_paths(&path).chain([bin])) {
            config.env("PATH", path);
        }
    }
}

fn main() {
    for path in ["native", "vendor", "CMakeLists.txt"] {
        println!("cargo:rerun-if-changed={path}");
    }
    let os = env::var("CARGO_CFG_TARGET_OS").unwrap();
    let arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap();
    let mut config = cmake::Config::new(".");
    config.profile("Release");
    match os.as_str() {
        "windows" if env::var("CARGO_CFG_TARGET_ENV").unwrap() == "msvc" => {
            // Tauri statically links the VC runtime even without Rust's crt-static flag.
            let static_crt = cfg!(feature = "static-msvc-runtime")
                || env::var("CARGO_CFG_TARGET_FEATURE")
                    .unwrap_or_default()
                    .split(',')
                    .any(|feature| feature == "crt-static");
            if static_crt {
                config
                    .static_crt(true)
                    .define("CMAKE_MSVC_RUNTIME_LIBRARY", "MultiThreaded");
            }
        }
        "android" => {
            add_android_sdk_tools(&mut config);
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
