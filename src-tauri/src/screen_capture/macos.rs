use super::{pixel_rect, NormalizedRegion, FAILED};
use block2::RcBlock;
use objc2::{class, msg_send, rc::{autoreleasepool, Retained}, runtime::{AnyObject, Bool}};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_foundation::{NSData, NSDictionary, NSError, NSPoint, NSRect, NSSize, NSString};
use std::cell::Cell;
use tauri::{AppHandle, Manager};

/// The snapshot's TIFF data, taken on the main thread and encoded on another.
struct Snapshot(Retained<NSData>);
// SAFETY: the data is immutable and nothing else holds it, so another thread may read it.
unsafe impl Send for Snapshot {}

pub(super) async fn snapshot(app: &AppHandle, region: Option<NormalizedRegion>) -> Result<Vec<u8>, String> {
    let window = app.get_webview_window("main").ok_or(FAILED)?;
    let (send, receive) = tokio::sync::oneshot::channel::<Snapshot>();
    // Every path that does not complete the snapshot drops `send`, which ends the wait below.
    window.with_webview(move |native| {
        let view = native.inner().cast::<AnyObject>();
        let send = Cell::new(Some(send));
        let block = RcBlock::new(move |image: *mut NSImage, error: *mut NSError| {
            let Some(send) = send.take() else { return };
            if !error.is_null() { return; }
            if let Some(tiff) = unsafe { image.as_ref() }.and_then(|image| image.TIFFRepresentation()) {
                let _ = send.send(Snapshot(tiff));
            }
        });
        unsafe {
            let configuration: Retained<AnyObject> = msg_send![class!(WKSnapshotConfiguration), new];
            if let Some(region) = region {
                // WKWebView is flipped, so y grows downwards as in the page. WebKit snaps the
                // rectangle to whole points, so it is mapped onto the bounds' whole points here.
                let bounds: NSRect = msg_send![view, bounds];
                let Some(rect) = pixel_rect(region, bounds.size.width.round() as u32, bounds.size.height.round() as u32) else { return };
                let rect = NSRect::new(NSPoint::new(bounds.origin.x + f64::from(rect.x), bounds.origin.y + f64::from(rect.y)),
                    NSSize::new(f64::from(rect.width), f64::from(rect.height)));
                let _: () = msg_send![&*configuration, setRect: rect];
            }
            let _: () = msg_send![&*configuration, setAfterScreenUpdates: Bool::YES];
            let _: () = msg_send![view, takeSnapshotWithConfiguration: &*configuration, completionHandler: &*block];
        }
    }).map_err(|_| FAILED.to_owned())?;
    let snapshot = receive.await.map_err(|_| FAILED)?;
    tauri::async_runtime::spawn_blocking(move || encode(snapshot)).await.map_err(|_| FAILED)?.ok_or_else(|| FAILED.to_owned())
}

/// PNG of the snapshot at its own pixel size, which keeps the backing scale.
fn encode(snapshot: Snapshot) -> Option<Vec<u8>> {
    autoreleasepool(|_| {
        let image = NSBitmapImageRep::imageRepWithData(&snapshot.0)?;
        if image.pixelsWide() <= 0 || image.pixelsHigh() <= 0 { return None; }
        let properties = NSDictionary::<NSString, AnyObject>::new();
        let png = unsafe { image.representationUsingType_properties(NSBitmapImageFileType::PNG, &properties) }?;
        Some(png.to_vec())
    })
}
