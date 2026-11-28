use super::{NormalizedRegion, FAILED};
use base64::{engine::general_purpose::STANDARD, Engine};
use tauri::AppHandle;
use tauri_plugin_ios_native::{IosNativeExt, ScreenCaptureRegion};

pub(super) async fn snapshot(app: &AppHandle, region: Option<NormalizedRegion>) -> Result<Vec<u8>, String> {
    let region = region.map(|NormalizedRegion { x, y, width, height }| ScreenCaptureRegion { x, y, width, height });
    let png = app.ios_native().screen_capture_snapshot(region).await.map_err(|_| FAILED)?;
    STANDARD.decode(png).map_err(|_| FAILED.to_owned())
}
