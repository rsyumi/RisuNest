use super::{CaptureRegion, FAILED, OUTSIDE};
use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::AppHandle;
use tauri_plugin_ios_native::{IosNativeExt, ScreenCaptureRegion};

// The web view's points are CSS pixels, so the region needs no pixel ratio.
pub(super) async fn snapshot(app: &AppHandle, region: Option<CaptureRegion>, _pixel_ratio: f64) -> Result<Vec<u8>, String> {
    let region = region.map(|CaptureRegion { x, y, width, height }| ScreenCaptureRegion { x, y, width, height });
    let png = app.ios_native().screen_capture_snapshot(region).await
        .map_err(|error| if error.contains(OUTSIDE) { OUTSIDE } else { FAILED })?;
    STANDARD.decode(png).map_err(|_| FAILED.to_owned())
}
