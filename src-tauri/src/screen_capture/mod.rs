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
/// The screen does not show the region. The page rounds its viewport's size, so it can place a
/// target past the far edge of the visible area, and on Android a generation running in the
/// background keeps the page visible.
pub(crate) const OUTSIDE: &str = "capture-outside";

/// A rectangle in CSS pixels of the webview's visible area, from its top left corner.
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub(crate) struct CaptureRegion {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// The whole visible area: the region from the origin without an end.
#[allow(dead_code)]
pub(crate) const WHOLE_AREA: CaptureRegion = CaptureRegion { x: 0.0, y: 0.0, width: f64::INFINITY, height: f64::INFINITY };

/// Rejects a region that is not finite, starts above or left of the visible area, or has no area,
/// and a pixel ratio that is not a finite positive number. A region past the far edges is cut there.
pub(crate) fn validate_region(region: CaptureRegion, pixel_ratio: f64) -> Result<CaptureRegion, &'static str> {
    let CaptureRegion { x, y, width, height } = region;
    let finite = [x, y, width, height, pixel_ratio].iter().all(|value| value.is_finite());
    if !finite || x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0 || pixel_ratio <= 0.0 {
        return Err(INVALID_REGION);
    }
    Ok(region)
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

/// Maps `region` onto an image of `width` x `height` pixels that shows `scale` pixels per CSS
/// pixel, with each edge on the nearest pixel edge inside the image, as the engine draws a box's
/// edges. A region narrower than a pixel keeps the pixel it rounds to; one that starts outside the
/// image has none, which is [`OUTSIDE`], and an empty image is [`FAILED`].
#[cfg(any(windows, target_os = "linux", target_os = "macos", test))]
pub(crate) fn pixel_rect(region: CaptureRegion, scale: f64, width: u32, height: u32) -> Result<PixelRect, &'static str> {
    let span = |start: f64, length: f64, size: u32| -> Result<(u32, u32), &'static str> {
        let limit = f64::from(size);
        if size == 0 { return Err(FAILED); }
        if start * scale >= limit { return Err(OUTSIDE); }
        // One rounding of one product: dividing by a viewport size first moves edges by a pixel.
        let edge = |css: f64| (css * scale).round().min(limit) as u32;
        let (low, high) = (edge(start), edge(start + length));
        Ok(if high > low { (low, high - low) } else { (low.min(size - 1), 1) })
    };
    let (x, width) = span(region.x, region.width, width)?;
    let (y, height) = span(region.y, region.height, height)?;
    Ok(PixelRect { x, y, width, height })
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

/// Cuts `region` out of a PNG that shows `scale` pixels per CSS pixel, decoding only the rows down
/// to its bottom edge.
#[cfg(any(windows, test))]
pub(crate) fn crop_png(source: &[u8], region: CaptureRegion, scale: f64) -> Result<Vec<u8>, &'static str> {
    let mut decoder = png::Decoder::new(std::io::Cursor::new(source));
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    let mut reader = decoder.read_info().map_err(|_| FAILED)?;
    let info = reader.info();
    // Rows of an interlaced image arrive by pass, not in order.
    if info.interlaced { return Err(FAILED); }
    let rect = pixel_rect(region, scale, info.width, info.height)?;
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

    fn region(x: f64, y: f64, width: f64, height: f64) -> CaptureRegion {
        CaptureRegion { x, y, width, height }
    }

    #[test]
    fn accepts_regions_with_area_from_the_visible_area_and_a_positive_pixel_ratio() {
        assert_eq!(validate_region(region(0.0, 0.0, 1280.0, 720.0), 1.0), Ok(region(0.0, 0.0, 1280.0, 720.0)));
        assert_eq!(validate_region(region(117.5, 330.25, 0.2, 5000.0), 2.75), Ok(region(117.5, 330.25, 0.2, 5000.0)));
    }

    #[test]
    fn rejects_regions_above_or_left_of_the_visible_area_or_without_area_and_bad_pixel_ratios() {
        for (rejected, ratio) in [
            (region(-0.1, 0.0, 10.0, 10.0), 1.0),
            (region(0.0, -0.1, 10.0, 10.0), 1.0),
            (region(0.0, 0.0, 0.0, 10.0), 1.0),
            (region(0.0, 0.0, 10.0, -10.0), 1.0),
            (region(f64::NAN, 0.0, 10.0, 10.0), 1.0),
            (region(0.0, 0.0, f64::INFINITY, 10.0), 1.0),
            (region(0.0, 0.0, 10.0, 10.0), 0.0),
            (region(0.0, 0.0, 10.0, 10.0), f64::NAN),
        ] {
            assert_eq!(validate_region(rejected, ratio), Err(INVALID_REGION), "{rejected:?} at {ratio}");
        }
    }

    fn rect(x: u32, y: u32, width: u32, height: u32) -> PixelRect {
        PixelRect { x, y, width, height }
    }

    #[test]
    fn maps_regions_onto_the_pixel_edges_the_engine_draws() {
        assert_eq!(pixel_rect(WHOLE_AREA, 1.0, 1920, 1080), Ok(rect(0, 0, 1920, 1080)));
        assert_eq!(pixel_rect(region(480.0, 540.0, 960.0, 270.0), 1.0, 1920, 1080), Ok(rect(480, 540, 960, 270)));
        // A 1080 x 2088 pixel webview at 2.75, which the page measures as 393 x 760 CSS pixels.
        let (x, y) = (322.0 / 2.75, 908.0 / 2.75);
        assert_eq!(pixel_rect(region(x, y, 160.0, 100.0), 2.75, 1080, 2088), Ok(rect(322, 908, 440, 275)));
        assert_eq!(pixel_rect(region(320.0, 700.0, 73.0, 60.0), 2.75, 1080, 2088), Ok(rect(880, 1925, 200, 163)));
        // At 1.5 an odd CSS pixel edge falls halfway between pixels, and the engine draws from the next one.
        assert_eq!(pixel_rect(region(1587.0, 0.0, 120.0, 10.0), 1.5, 2561, 1370), Ok(rect(2381, 0, 180, 15)));
        // A visible hairline narrower than a pixel still gets one, also at the far edge.
        assert_eq!(pixel_rect(region(500.0, 2.5, 0.4, 5.0), 1.0, 1000, 10), Ok(rect(500, 3, 1, 5)));
        assert_eq!(pixel_rect(region(999.8, 0.0, 0.2, 0.1), 1.0, 1000, 10), Ok(rect(999, 0, 1, 1)));
        // The page's viewport, 393 x 760 CSS pixels, runs past this one's last pixel row.
        assert_eq!(pixel_rect(region(40.0, 759.5, 40.0, 0.5), 2.75, 1080, 2088), Err(OUTSIDE));
        assert_eq!(pixel_rect(region(1000.0, 0.0, 10.0, 10.0), 1.0, 1000, 10), Err(OUTSIDE));
        assert_eq!(pixel_rect(WHOLE_AREA, 1.0, 0, 0), Err(FAILED));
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
            let cropped = crop_png(&source, region(1.0, 1.5, 2.0, 1.0), 2.0).unwrap();
            let expected: Vec<u8> = (3..5u8).flat_map(|y| (2..6u8).flat_map(move |x| [x, y, 200, 255][..samples].to_vec())).collect();
            assert_eq!(decode(&cropped), (4, 2, color, expected), "{color:?}");
        }
        let source = encode_png(&numbered(8, 6, 4), 8, 6, png::ColorType::Rgba).unwrap();
        let column: Vec<u8> = (3..6u8).flat_map(|y| [4, y, 200, 255]).collect();
        assert_eq!(decode(&crop_png(&source, region(2.0, 1.5, 0.02, 1.5), 2.0).unwrap()), (1, 3, png::ColorType::Rgba, column));
        assert_eq!(crop_png(&source, region(4.0, 0.0, 1.0, 1.0), 2.0), Err(OUTSIDE));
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

/// PNG bytes of exactly `region` of the main webview's visible area, or of the whole area without
/// one. `pixel_ratio` is the page's device pixel ratio: the image's pixels per CSS pixel.
#[tauri::command]
pub(crate) async fn screen_capture_snapshot(
    app: AppHandle,
    region: Option<CaptureRegion>,
    pixel_ratio: f64,
) -> Result<tauri::ipc::Response, String> {
    let region = region.map(|region| validate_region(region, pixel_ratio)).transpose().map_err(str::to_owned)?;
    Box::pin(platform::snapshot(&app, region, pixel_ratio)).await.map(tauri::ipc::Response::new)
}
