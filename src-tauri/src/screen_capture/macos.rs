use super::{pixel_rect, NormalizedRegion, FAILED};
use block2::RcBlock;
use objc2::{class, msg_send, rc::{autoreleasepool, Retained}, runtime::{AnyObject, Bool, Sel}, sel};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
use objc2_foundation::{NSData, NSDictionary, NSEdgeInsets, NSError, NSPoint, NSRect, NSSize, NSString};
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
            // The snapshot rectangle is in the page viewport's points, y growing downwards, and the
            // viewport is the bounds less the insets WebKit keeps for a title bar over the page.
            // WebKit snaps the rectangle to whole points, so the region is mapped onto whole points.
            let bounds: NSRect = msg_send![view, bounds];
            let insets = obscured_insets(view);
            let width = (bounds.size.width - insets.left - insets.right).round();
            let height = (bounds.size.height - insets.top - insets.bottom).round();
            if !(width >= 1.0 && height >= 1.0) { return; }
            let whole = NormalizedRegion { x: 0.0, y: 0.0, width: 1.0, height: 1.0 };
            let Some(rect) = pixel_rect(region.unwrap_or(whole), width as u32, height as u32) else { return };
            let rect = NSRect::new(NSPoint::new(f64::from(rect.x), f64::from(rect.y)),
                NSSize::new(f64::from(rect.width), f64::from(rect.height)));
            let _: () = msg_send![&*configuration, setRect: rect];
            let _: () = msg_send![&*configuration, setAfterScreenUpdates: Bool::YES];
            let _: () = msg_send![view, takeSnapshotWithConfiguration: &*configuration, completionHandler: &*block];
        }
    }).map_err(|_| FAILED.to_owned())?;
    let snapshot = receive.await.map_err(|_| FAILED)?;
    tauri::async_runtime::spawn_blocking(move || encode(snapshot)).await.map_err(|_| FAILED)?.ok_or_else(|| FAILED.to_owned())
}

/// The insets between the view's bounds and the page viewport. A full-size content window, which
/// Tauri creates, has WebKit keep the title bar's height above the page.
unsafe fn obscured_insets(view: *mut AnyObject) -> NSEdgeInsets {
    let responds = |name: Sel| -> bool {
        let answer: Bool = msg_send![view, respondsToSelector: name];
        answer.as_bool()
    };
    // Public from macOS 26; earlier WebKit has only the private accessors.
    if responds(sel!(obscuredContentInsets)) { return msg_send![view, obscuredContentInsets]; }
    if responds(sel!(_obscuredContentInsets)) { return msg_send![view, _obscuredContentInsets]; }
    let top: f64 = if responds(sel!(_topContentInset)) { msg_send![view, _topContentInset] } else { 0.0 };
    NSEdgeInsets { top, left: 0.0, bottom: 0.0, right: 0.0 }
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
