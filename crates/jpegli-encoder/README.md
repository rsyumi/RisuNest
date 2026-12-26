# Native JPEG encoder

The app uses [Google JPEGli](https://github.com/google/jpegli) to encode opaque JPEG inlays and portraits that need conversion for appended CharX JPEG exports. It writes sequential JPEG, with full chroma resolution for color images. The app passes through existing JPEG portraits when possible. Inlays use the previous encoder for sides between 65,501 and 65,535 pixels.

## Building

Install CMake 3.16 or later and a C++17 compiler. On Windows, Visual Studio's C++ CMake tools also work. For Android, set `NDK_HOME` or `ANDROID_NDK_HOME` to the project NDK. Put CMake and Ninja on PATH or install the Android SDK CMake package and set `ANDROID_HOME` to the SDK directory. For Apple targets, select the Xcode toolchain before building.

The Tauri app enables `static-msvc-runtime` to match its Windows runtime linkage. Standalone builds follow Rust's `crt-static` target feature by default.

Run `cargo test --manifest-path crates/jpegli-encoder/Cargo.toml --release --locked` from the repository root. Cargo builds the bundled sources as a static library. No native source download or preinstalled JPEG library is required.

## Updating the bundled sources

1. In `vendor.py`, update the JPEGli revision and the matching Highway and libjpeg-turbo revisions from upstream's `deps.sh`. Review the archive hashes, file selections, license terms, encoder source list, and generated header settings against the new revisions.
2. With Python 3, run `python crates/jpegli-encoder/vendor.py` from the root. To use local archives, pass a directory containing `jpegli.tar.gz`, `highway.tar.gz` and `libjpeg-turbo.tar.gz`. Remove obsolete files identified during review. Include the regenerated [notices](../../public/licenses/jpegli.txt) with the source changes.
3. Run the encoder tests, native image and CharX tests, and [comparison](../../benchmarks/jpegli/README.md). Check the native link and C++ runtime packaging for affected targets.

The C++ layer owns the compressor and handles encoder errors before returning to Rust. Keep exception handling enabled for all sources in the target. On MSVC, use `/EHs` so callbacks can propagate errors through JPEGli's C entry points. Rust owns the output vector and rejects chunks beyond the caller's limit.

The encoder tries optimized Huffman tables for images up to 16,777,216 pixels. The optimized pass limits JPEGli's memory pools to 32 MiB. This excludes the input pixels and encoded output. On a native encoding error it discards the partial result and retries once with fixed tables. Larger images use fixed tables directly. Output limits and write failures are final.
