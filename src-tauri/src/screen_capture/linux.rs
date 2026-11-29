use super::{cairo_to_rgba, copy_rows, encode_png, pixel_rect, CaptureRegion, FAILED, WHOLE_AREA};
use gtk::cairo;
use tauri::{AppHandle, Manager};
use webkit2gtk::{SnapshotOptions, SnapshotRegion, WebViewExt};

/// Pixels in Cairo's layout, copied off the surface.
struct Pixels { data: Vec<u8>, width: u32, height: u32, opaque: bool }

pub(super) async fn snapshot(app: &AppHandle, region: Option<CaptureRegion>, pixel_ratio: f64) -> Result<Vec<u8>, String> {
    let window = app.get_webview_window("main").ok_or(FAILED)?;
    let (send, receive) = tokio::sync::oneshot::channel();
    window.with_webview(move |native| {
        native.inner().snapshot(SnapshotRegion::Visible, SnapshotOptions::NONE, None::<&gtk::gio::Cancellable>, move |result| {
            let _ = send.send(result.map_err(|_| FAILED).and_then(|surface| read_pixels(surface, region.unwrap_or(WHOLE_AREA), pixel_ratio)));
        });
    }).map_err(|_| FAILED.to_owned())?;
    let mut pixels = receive.await.map_err(|_| FAILED)??;
    tauri::async_runtime::spawn_blocking(move || {
        cairo_to_rgba(&mut pixels.data, pixels.opaque);
        encode_png(&pixels.data, pixels.width, pixels.height, png::ColorType::Rgba)
    }).await.map_err(|_| FAILED)?.map_err(str::to_owned)
}

/// Copies `region` of the snapshot on the main thread, which owns the surface.
fn read_pixels(surface: cairo::Surface, region: CaptureRegion, pixel_ratio: f64) -> Result<Pixels, &'static str> {
    let image = cairo::ImageSurface::try_from(surface).map_err(|_| FAILED)?;
    let opaque = match image.format() {
        cairo::Format::ARgb32 => false,
        cairo::Format::Rgb24 => true,
        _ => return Err(FAILED),
    };
    // Width and height count the surface's pixels, at the page's device pixel ratio; its device
    // scale only maps user space onto them.
    let size = |pixels: i32| u32::try_from(pixels).map_err(|_| FAILED);
    let rect = pixel_rect(region, pixel_ratio, size(image.width())?, size(image.height())?)?;
    let stride = usize::try_from(image.stride()).map_err(|_| FAILED)?;
    let mut data = None;
    image.with_data(|bytes| data = copy_rows(bytes, stride, rect, 4)).map_err(|_| FAILED)?;
    Ok(Pixels { data: data.ok_or(FAILED)?, width: rect.width, height: rect.height, opaque })
}
