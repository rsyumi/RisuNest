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
}

/// PNG bytes of exactly `region` of the main webview's visible area, or of the whole area without one.
#[tauri::command]
pub(crate) async fn screen_capture_snapshot(
    app: AppHandle,
    region: Option<NormalizedRegion>,
) -> Result<tauri::ipc::Response, String> {
    let region = region.map(validate_region).transpose().map_err(str::to_owned)?;
    platform::snapshot(&app, region).await.map(tauri::ipc::Response::new)
}
