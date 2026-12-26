use image::{codecs::jpeg::JpegEncoder, ImageFormat, Rgb, RgbImage};
use jpegli_encoder::{encode, EncodeOptions, PixelFormat};
use ssimulacra2::{compute_frame_ssimulacra2, ColorPrimaries, TransferCharacteristic};
use std::{env, time::Instant};

fn fixture(kind: &str, w: u32, h: u32) -> RgbImage {
    let mut seed = 13_u32;
    RgbImage::from_fn(w, h, |x, y| {
        let u = x as f32 / w as f32;
        let v = y as f32 / h as f32;
        let d = ((u - 0.5).powi(2) + (v - 0.55).powi(2)).sqrt();
        let light = 125.0 + 60.0 * (u * 7.0 + v * 4.0).sin() + 30.0 * (d * 26.0).cos();
        if kind == "lines" {
            if (x % 73 < 2 && y % 61 < 47) || (d * 41.0).fract() < 0.11 {
                return Rgb([30, 12, 178]);
            }
            if d < 0.25 || (x / 8 + y / 8) % 29 == 0 {
                return Rgb([247, 127, 99]);
            }
        }
        seed = seed.wrapping_mul(1664525).wrapping_add(1013904223);
        let grain = if kind == "grain" {
            (seed >> 24) as f32 / 8.0 - 16.0
        } else {
            0.0
        };
        Rgb([
            (light + grain) as u8,
            (v * 192.0 + grain) as u8,
            (u * 211.0 + grain) as u8,
        ])
    })
}

fn compress(codec: &str, img: &RgbImage, quality: u8) -> Vec<u8> {
    let (w, h) = img.dimensions();
    match codec {
        "image" => {
            let mut dst = vec![];
            JpegEncoder::new_with_quality(&mut dst, quality)
                .encode_image(img)
                .unwrap();
            dst
        }
        "webp" => webp::Encoder::from_rgb(img, w, h)
            .encode(quality as f32)
            .to_vec(),
        "444" | "420" | "444-opt" => {
            let mut opts = EncodeOptions::new(quality);
            opts.subsample_chroma = codec == "420";
            opts.optimize_huffman = codec == "444-opt";
            encode(img, w, h, PixelFormat::Rgb8, opts).unwrap()
        }
        _ => panic!("codec must be image, webp, 444, 420 or 444-opt"),
    }
}

fn rgb(img: &RgbImage) -> ssimulacra2::Rgb {
    let values = img
        .pixels()
        .map(|p| p.0.map(|c| f32::from(c) / 255.0))
        .collect();
    ssimulacra2::Rgb::new(
        values,
        img.width() as usize,
        img.height() as usize,
        TransferCharacteristic::SRGB,
        ColorPrimaries::BT709,
    )
    .unwrap()
}

fn main() {
    if let Some(codec) = env::args().nth(1) {
        // Run one process per codec to measure peak memory without the metric.
        let img = fixture("grain", 2048, 1536);
        let start = Instant::now();
        let size: usize = (0..24).map(|_| compress(&codec, &img, 85).len()).sum();
        println!(
            "{codec} {} bytes {:.2} ms/encode",
            size / 24,
            start.elapsed().as_secs_f64() * 1000.0 / 24.0
        );
        return;
    }
    println!("fixture,codec,quality,bytes,encode_ms,decode_ms,ssimulacra2");
    for kind in ["lines", "gradient", "grain"] {
        let img = fixture(kind, 640, 448);
        for codec in ["image", "webp", "444", "420", "444-opt"] {
            let fmt = if codec == "webp" {
                ImageFormat::WebP
            } else {
                ImageFormat::Jpeg
            };
            for q in [60, 70, 80, 85, 90, 95, 100] {
                let mut times = [(0.0, 0.0); 3];
                let mut bytes = 0;
                let mut decoded = RgbImage::default();
                for (enc, dec) in &mut times {
                    let start = Instant::now();
                    let data = compress(codec, &img, q);
                    *enc = start.elapsed().as_secs_f64() * 1000.0;
                    bytes = data.len();
                    let start = Instant::now();
                    decoded = image::load_from_memory_with_format(&data, fmt)
                        .unwrap()
                        .into_rgb8();
                    *dec = start.elapsed().as_secs_f64() * 1000.0;
                }
                times.sort_by(|a, b| a.0.total_cmp(&b.0));
                let enc = times[1].0;
                times.sort_by(|a, b| a.1.total_cmp(&b.1));
                let dec = times[1].1;
                let score = compute_frame_ssimulacra2(rgb(&img), rgb(&decoded)).unwrap();
                println!("{kind},{codec},{q},{bytes},{enc:.3},{dec:.3},{score:.3}");
            }
        }
    }
}
