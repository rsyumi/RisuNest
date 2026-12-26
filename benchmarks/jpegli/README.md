# JPEG encoder comparison

Run from the repository root with the same C++ toolchain as the app.

```sh
cargo run --release --locked --manifest-path benchmarks/jpegli/Cargo.toml
cargo run --release --locked --manifest-path benchmarks/jpegli/Cargo.toml -- 444-opt
```

The first command writes CSV for synthetic colored lines, a gradient and a seeded grain pattern. Each sample reports encoded bytes, median encode and decode time over three runs, and SSIMULACRA2 against the source. Compare bytes at similar scores within the same fixture. A quality number alone does not give equal visual fidelity across codecs.

The second command encodes a 2048 × 1536 image 24 times without decoding or scoring. Run one process per codec when measuring peak memory and observe the executable separately from Cargo.

| Argument | Encoder |
| --- | --- |
| `image` | Rust image JPEG |
| `webp` | libwebp lossy |
| `444` | JPEGli 4:4:4 with fixed Huffman tables |
| `420` | JPEGli 4:2:0 with fixed Huffman tables |
| `444-opt` | JPEGli 4:4:4 with the app's bounded Huffman optimization |

The product uses 4:4:4 for color JPEGs. See the [encoder limits](../../crates/jpegli-encoder/README.md) for the optimized pass and streaming fallback. Synthetic inputs do not predict compression across a user's entire library.
