//! PNG snapshots of the main webview's visible area for the `risunestCaptureScreen` plugin method.

use serde::Deserialize;
use tauri::AppHandle;

#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "ios")]
mod ios;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(windows)]
mod windows;

#[cfg(target_os = "android")]
use android as platform;
#[cfg(target_os = "ios")]
use ios as platform;
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(windows)]
use windows as platform;

pub(crate) const INVALID_REGION: &str = "capture-invalid-region";
#[allow(dead_code)]
pub(crate) const UNSUPPORTED: &str = "capture-unsupported";
#[allow(dead_code)]
pub(crate) const FAILED: &str = "capture-failed";

/// A rectangle in fractions of the webview's visible area.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub(crate) struct NormalizedRegion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// Fractions computed by the host may pass 1 by a rounding step.
const EDGE_TOLERANCE: f64 = 1e-6;

/// Rejects a region that is not finite, has no area, or reaches outside the visible area, and
/// clamps one that passes an edge only by rounding.
pub(crate) fn validate_region(region: NormalizedRegion) -> Result<NormalizedRegion, &'static str> {
    let NormalizedRegion { x, y, width, height } = region;
    let finite = [x, y, width, height].iter().all(|value| value.is_finite());
    if !finite || x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0
        || x + width > 1.0 + EDGE_TOLERANCE || y + height > 1.0 + EDGE_TOLERANCE {
        return Err(INVALID_REGION);
    }
    let (width, height) = (width.min(1.0 - x), height.min(1.0 - y));
    if width <= 0.0 || height <= 0.0 {
        return Err(INVALID_REGION);
    }
    Ok(NormalizedRegion { x, y, width, height })
}

/// A rectangle of whole pixels inside an image.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PixelRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// Maps `region` onto an image of `width` x `height` pixels with each edge on the nearest pixel
/// edge, or `None` for an empty image. A region narrower than a pixel keeps the pixel it rounds to.
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub(crate) fn pixel_rect(region: NormalizedRegion, width: u32, height: u32) -> Option<PixelRect> {
    let span = |start: f64, length: f64, size: u32| -> Option<(u32, u32)> {
        if size == 0 { return None; }
        let edge = |fraction: f64| ((fraction * f64::from(size)).round() as u32).min(size);
        let (low, high) = (edge(start), edge(start + length));
        Some(if high > low { (low, high - low) } else { (low.min(size - 1), 1) })
    };
    let (x, width) = span(region.x, region.width, width)?;
    let (y, height) = span(region.y, region.height, height)?;
    Some(PixelRect { x, y, width, height })
}

/// Copies `rect` out of image rows that start `stride` bytes apart, as tightly packed rows.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn copy_rows(data: &[u8], stride: usize, rect: PixelRect, pixel_bytes: usize) -> Option<Vec<u8>> {
    let (start, length) = (rect.x as usize * pixel_bytes, rect.width as usize * pixel_bytes);
    let mut rows = Vec::with_capacity(length * rect.height as usize);
    for row in rect.y as usize..(rect.y + rect.height) as usize {
        let offset = row.checked_mul(stride)?.checked_add(start)?;
        rows.extend_from_slice(data.get(offset..offset.checked_add(length)?)?);
    }
    Some(rows)
}

/// Turns Cairo pixels, native-endian `0xAARRGGBB` words with the color premultiplied by alpha,
/// into straight RGBA bytes in place. `opaque` is Cairo's RGB24, whose alpha byte is unused.
#[cfg(any(target_os = "linux", test))]
pub(crate) fn cairo_to_rgba(pixels: &mut [u8], opaque: bool) {
    for pixel in pixels.chunks_exact_mut(4) {
        let word = u32::from_ne_bytes([pixel[0], pixel[1], pixel[2], pixel[3]]);
        let alpha = if opaque { 255 } else { word >> 24 };
        let straight = |channel: u32| if alpha == 0 { 0 } else { ((channel * 255 + alpha / 2) / alpha).min(255) as u8 };
        pixel.copy_from_slice(&[straight((word >> 16) & 255), straight((word >> 8) & 255), straight(word & 255), alpha as u8]);
    }
}

/// Encodes 8-bit pixels as PNG, favoring speed over size: the host decodes and re-encodes them.
#[cfg(any(windows, target_os = "linux", test))]
pub(crate) fn encode_png(pixels: &[u8], width: u32, height: u32, color: png::ColorType) -> Result<Vec<u8>, &'static str> {
    let mut output = Vec::new();
    let mut encoder = png::Encoder::new(&mut output, width, height);
    encoder.set_color(color);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fastest);
    let mut writer = encoder.write_header().map_err(|_| FAILED)?;
    writer.write_image_data(pixels).map_err(|_| FAILED)?;
    writer.finish().map_err(|_| FAILED)?;
    Ok(output)
}

/// Cuts `region` out of a PNG, decoding only the rows down to its bottom edge.
#[cfg(any(windows, test))]
pub(crate) fn crop_png(source: &[u8], region: NormalizedRegion) -> Result<Vec<u8>, &'static str> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(source));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|_| FAILED)?;
    let info = reader.info();
    // Rows of an interlaced image arrive by pass, not in order.
    if info.interlaced { return Err(FAILED); }
    let rect = pixel_rect(region, info.width, info.height).ok_or(FAILED)?;
    let (color, _) = reader.output_color_type();
    let (start, length) = (rect.x as usize * color.samples(), rect.width as usize * color.samples());
    let mut rows = Vec::with_capacity(length * rect.height as usize);
    for row in 0..rect.y + rect.height {
        let data = reader.next_row().map_err(|_| FAILED)?.ok_or(FAILED)?;
        if row >= rect.y { rows.extend_from_slice(data.data().get(start..start + length).ok_or(FAILED)?); }
    }
    encode_png(&rows, rect.width, rect.height, color)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn region(x: f64, y: f64, width: f64, height: f64) -> NormalizedRegion {
        NormalizedRegion { x, y, width, height }
    }

    #[test]
    fn accepts_regions_inside_the_visible_area_and_clamps_rounding_overshoot() {
        assert_eq!(validate_region(region(0.0, 0.0, 1.0, 1.0)), Ok(region(0.0, 0.0, 1.0, 1.0)));
        assert_eq!(validate_region(region(0.25, 0.5, 0.5, 0.5)), Ok(region(0.25, 0.5, 0.5, 0.5)));
        assert_eq!(validate_region(region(0.5, 0.5, 0.5 + 1e-9, 0.5)), Ok(region(0.5, 0.5, 0.5, 0.5)));
    }

    #[test]
    fn rejects_regions_outside_the_visible_area_or_without_area() {
        for rejected in [
            region(-0.1, 0.0, 0.5, 0.5),
            region(0.0, -0.1, 0.5, 0.5),
            region(0.6, 0.0, 0.5, 0.5),
            region(0.0, 0.6, 0.5, 0.5),
            region(0.0, 0.0, 0.0, 0.5),
            region(0.0, 0.0, 0.5, -0.5),
            region(1.0, 0.0, 1e-7, 0.5),
            region(f64::NAN, 0.0, 0.5, 0.5),
            region(0.0, 0.0, f64::INFINITY, 0.5),
        ] {
            assert_eq!(validate_region(rejected), Err(INVALID_REGION), "{rejected:?}");
        }
    }

    fn rect(x: u32, y: u32, width: u32, height: u32) -> PixelRect {
        PixelRect { x, y, width, height }
    }

    #[test]
    fn maps_regions_onto_the_nearest_pixel_edges() {
        assert_eq!(pixel_rect(region(0.0, 0.0, 1.0, 1.0), 1920, 1080), Some(rect(0, 0, 1920, 1080)));
        assert_eq!(pixel_rect(region(0.25, 0.5, 0.5, 0.25), 1920, 1080), Some(rect(480, 540, 960, 270)));
        // CSS pixels divided by the viewport size come back a little off whole device pixels.
        let (x, width) = (21.0 / 1000.0 - 1e-12, 100.0 / 1000.0 + 1e-12);
        assert_eq!(pixel_rect(region(x, 0.0, width, 1.0), 1000, 10), Some(rect(21, 0, 100, 10)));
        // A visible hairline narrower than a pixel still gets one, also at the far edge.
        assert_eq!(pixel_rect(region(0.5, 0.25, 0.0004, 0.5), 1000, 10), Some(rect(500, 3, 1, 5)));
        assert_eq!(pixel_rect(region(0.9998, 0.0, 0.0002, 0.0001), 1000, 10), Some(rect(999, 0, 1, 1)));
        assert_eq!(pixel_rect(region(0.0, 0.0, 1.0, 1.0), 0, 0), None);
    }

    /// An image whose every pixel encodes its own position.
    fn numbered(width: u32, height: u32, samples: usize) -> Vec<u8> {
        (0..height).flat_map(|y| (0..width).flat_map(move |x| [x as u8, y as u8, 200, 255][..samples].to_vec())).collect()
    }

    fn decode(png: &[u8]) -> (u32, u32, png::ColorType, Vec<u8>) {
        let mut reader = png::Decoder::new(std::io::Cursor::new(png)).read_info().unwrap();
        let mut pixels = vec![0; reader.output_buffer_size().unwrap()];
        let frame = reader.next_frame(&mut pixels).unwrap();
        pixels.truncate(frame.buffer_size());
        (frame.width, frame.height, frame.color_type, pixels)
    }

    #[test]
    fn crops_a_png_to_the_region_in_its_own_color_type() {
        for (color, samples) in [(png::ColorType::Rgba, 4), (png::ColorType::Rgb, 3)] {
            let source = encode_png(&numbered(8, 6, samples), 8, 6, color).unwrap();
            let cropped = crop_png(&source, region(0.25, 0.5, 0.5, 1.0 / 3.0)).unwrap();
            let expected: Vec<u8> = (3..5u8).flat_map(|y| (2..6u8).flat_map(move |x| [x, y, 200, 255][..samples].to_vec())).collect();
            assert_eq!(decode(&cropped), (4, 2, color, expected), "{color:?}");
        }
        let source = encode_png(&numbered(8, 6, 4), 8, 6, png::ColorType::Rgba).unwrap();
        let column: Vec<u8> = (3..6u8).flat_map(|y| [4, y, 200, 255]).collect();
        assert_eq!(decode(&crop_png(&source, region(0.5, 0.5, 0.01, 0.5)).unwrap()), (1, 3, png::ColorType::Rgba, column));
    }

    #[test]
    fn copies_a_rectangle_out_of_padded_rows() {
        let stride = 3 * 4 + 4;
        let data: Vec<u8> = (0..4 * stride).map(|index| index as u8).collect();
        let expected: Vec<u8> = [stride + 4..stride + 12, 2 * stride + 4..2 * stride + 12].into_iter().flatten().map(|index| index as u8).collect();
        assert_eq!(copy_rows(&data, stride, rect(1, 1, 2, 2), 4), Some(expected));
        assert_eq!(copy_rows(&data, stride, rect(1, 3, 2, 2), 4), None);
    }

    #[test]
    fn turns_premultiplied_cairo_pixels_into_straight_rgba() {
        let word = |a: u32, r: u32, g: u32, b: u32| (a << 24 | r << 16 | g << 8 | b).to_ne_bytes();
        let mut pixels: Vec<u8> = [word(255, 10, 20, 30), word(128, 64, 32, 128), word(0, 0, 0, 0)].concat();
        cairo_to_rgba(&mut pixels, false);
        assert_eq!(pixels, [10, 20, 30, 255, 128, 64, 255, 128, 0, 0, 0, 0]);
        let mut pixels = word(0, 10, 20, 30).to_vec();
        cairo_to_rgba(&mut pixels, true);
        assert_eq!(pixels, [10, 20, 30, 255]);
    }
}

/// PNG bytes of exactly `region` of the main webview's visible area, or of the whole area without one.
#[tauri::command]
pub(crate) async fn screen_capture_snapshot(
    app: AppHandle,
    region: Option<NormalizedRegion>,
) -> Result<tauri::ipc::Response, String> {
    let region = region.map(validate_region).transpose().map_err(str::to_owned)?;
    Box::pin(platform::snapshot(&app, region)).await.map(tauri::ipc::Response::new)
}
