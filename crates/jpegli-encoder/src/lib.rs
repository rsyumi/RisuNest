//! Encode packed, already oriented 8-bit pixels into ordinary sequential JPEG.

use std::ffi::c_void;

/// Maximum side supported by the bundled jmorecfg.h.
pub const MAX_DIMENSION: u32 = 65_500;

#[derive(Clone, Copy)]
pub enum PixelFormat {
    Gray8,
    Rgb8,
}

#[derive(Clone, Copy)]
pub struct EncodeOptions {
    pub quality: u8,
    pub max_output_bytes: Option<usize>,
    pub subsample_chroma: bool,
    /// Allow a second pass on images small enough to buffer entropy tokens.
    pub optimize_huffman: bool,
}

impl EncodeOptions {
    pub fn new(quality: u8) -> Self {
        Self {
            quality,
            max_output_bytes: None,
            subsample_chroma: false,
            optimize_huffman: true,
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum EncodeError {
    InvalidInput,
    OutputTooLarge,
    EncodingFailed,
}

unsafe extern "C" {
    fn risunest_encode_jpeg(
        pixels: *const u8,
        width: u32,
        height: u32,
        channels: u8,
        quality: u8,
        subsample: bool,
        optimize: bool,
        context: *mut c_void,
        write: unsafe extern "C" fn(*mut c_void, *const u8, usize) -> bool,
    ) -> bool;
}

struct Output {
    bytes: Vec<u8>,
    remaining: usize,
    error: EncodeError,
}

unsafe extern "C" fn append(context: *mut c_void, data: *const u8, len: usize) -> bool {
    // SAFETY: the compressor calls synchronously with a unique Output and a
    // disjoint, initialized slice of its destination buffer for this call.
    let output = unsafe { &mut *context.cast::<Output>() };
    if len > output.remaining {
        output.error = EncodeError::OutputTooLarge;
        return false;
    }
    if output.bytes.try_reserve(len).is_err() {
        return false;
    }
    output
        .bytes
        .extend_from_slice(unsafe { std::slice::from_raw_parts(data, len) });
    output.remaining -= len;
    true
}

pub fn encode(
    pixels: &[u8],
    width: u32,
    height: u32,
    format: PixelFormat,
    options: EncodeOptions,
) -> Result<Vec<u8>, EncodeError> {
    let channels = match format {
        PixelFormat::Gray8 => 1,
        PixelFormat::Rgb8 => 3,
    };
    if !(1..=MAX_DIMENSION).contains(&width)
        || !(1..=MAX_DIMENSION).contains(&height)
        || !(1..=100).contains(&options.quality)
        || u64::from(width) * u64::from(height) * u64::from(channels) != pixels.len() as u64
    {
        return Err(EncodeError::InvalidInput);
    }
    let mut output = Output {
        bytes: Vec::new(),
        remaining: options.max_output_bytes.unwrap_or(usize::MAX),
        error: EncodeError::EncodingFailed,
    };
    // Above the measured 2048 x 1536 workload, stream rows instead of
    // retaining variable-length tokens for the entire image.
    let optimize = options.optimize_huffman && u64::from(width) * u64::from(height) <= 2048 * 1536;
    // SAFETY: dimensions match the borrowed slice. Neither pointer outlives
    // this call, which only reads the pixels and reports errors by status.
    let ok = unsafe {
        risunest_encode_jpeg(
            pixels.as_ptr(),
            width,
            height,
            channels,
            options.quality,
            options.subsample_chroma,
            optimize,
            (&mut output as *mut Output).cast(),
            append,
        )
    };
    if ok {
        Ok(output.bytes)
    } else {
        Err(output.error)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_encoding_preserves_alternating_single_pixel_color_lines() {
        let pixels = [224, 18, 42, 16, 46, 225].repeat(32 * 16);
        let encoded = encode(&pixels, 32, 32, PixelFormat::Rgb8, EncodeOptions::new(95)).unwrap();
        let decoded = image::load_from_memory(&encoded).unwrap().into_rgb8();
        for (actual, expected) in decoded.as_raw().iter().zip(pixels) {
            assert!(actual.abs_diff(expected) < 20);
        }
    }

    #[test]
    fn output_limit_is_inclusive_and_a_failed_encode_does_not_poison_the_next() {
        let pixels: Vec<_> = (0..256 * 256 * 3)
            .map(|i: u32| i.wrapping_mul(2654435761).rotate_left(i % 23) as u8)
            .collect();
        for optimize_huffman in [false, true] {
            let compress = |max_output_bytes| {
                encode(
                    &pixels,
                    256,
                    256,
                    PixelFormat::Rgb8,
                    EncodeOptions {
                        max_output_bytes,
                        optimize_huffman,
                        ..EncodeOptions::new(90)
                    },
                )
            };
            let encoded = compress(None).unwrap();
            for limit in [1, encoded.len() - 1] {
                assert_eq!(
                    compress(Some(limit)).unwrap_err(),
                    EncodeError::OutputTooLarge
                );
            }
            assert_eq!(compress(Some(encoded.len())).unwrap(), encoded);
            let decoded = image::load_from_memory(&encoded).unwrap();
            assert_eq!(decoded.to_rgb8().dimensions(), (256, 256));
        }
    }

    #[test]
    fn grayscale_stays_single_channel_and_bad_input_is_rejected() {
        let gray = |data: &[u8], quality| {
            encode(data, 17, 3, PixelFormat::Gray8, EncodeOptions::new(quality))
        };
        assert_eq!(gray(&[0; 50], 80).unwrap_err(), EncodeError::InvalidInput);
        assert_eq!(gray(&[0; 51], 101).unwrap_err(), EncodeError::InvalidInput);
        let decoded = image::load_from_memory(&gray(&[147; 51], 100).unwrap()).unwrap();
        assert_eq!(decoded.color(), image::ColorType::L8);
        assert!(decoded.as_bytes().iter().all(|p| p.abs_diff(147) <= 1));
    }
}
