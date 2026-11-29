use super::{crop_png, CaptureRegion, FAILED};
use ::windows::Win32::{Foundation::{E_FAIL, HGLOBAL}, System::Com::{IStream, StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET}};
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;
use webview2_com::{CapturePreviewCompletedHandler, Microsoft::Web::WebView2::Win32::{ICoreWebView2Controller, COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG}};

pub(super) async fn snapshot(app: &AppHandle, region: Option<CaptureRegion>, pixel_ratio: f64) -> Result<Vec<u8>, String> {
    let window = app.get_webview_window("main").ok_or(FAILED)?;
    let (send, receive) = oneshot::channel();
    // Every path that does not complete the capture drops `send`, which ends the wait below.
    window.with_webview(move |native| { let _ = unsafe { capture_preview(&native.controller(), send) }; })
        .map_err(|_| FAILED.to_owned())?;
    let png = receive.await.ok().flatten().ok_or(FAILED)?;
    let Some(region) = region else { return Ok(png) };
    // CapturePreview draws the page at its device pixel ratio.
    tauri::async_runtime::spawn_blocking(move || crop_png(&png, region, pixel_ratio)).await.map_err(|_| FAILED)?.map_err(str::to_owned)
}

unsafe fn capture_preview(controller: &ICoreWebView2Controller, send: oneshot::Sender<Option<Vec<u8>>>) -> ::windows::core::Result<()> {
    let view = controller.CoreWebView2()?;
    let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
    let written = stream.clone();
    let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
        let _ = send.send(result.and_then(|_| unsafe { stream_bytes(&written) }).ok());
        Ok(())
    }));
    view.CapturePreview(COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, &stream, &handler)
}

/// Everything written to `stream`, wherever its position is.
unsafe fn stream_bytes(stream: &IStream) -> ::windows::core::Result<Vec<u8>> {
    let mut length = 0u64;
    stream.Seek(0, STREAM_SEEK_END, Some(&mut length as *mut u64))?;
    stream.Seek(0, STREAM_SEEK_SET, None)?;
    let mut bytes = vec![0u8; usize::try_from(length).map_err(|_| ::windows::core::Error::from(E_FAIL))?];
    let mut filled = 0;
    while filled < bytes.len() {
        let mut read = 0u32;
        let wanted = u32::try_from(bytes.len() - filled).unwrap_or(u32::MAX);
        stream.Read(bytes[filled..].as_mut_ptr().cast(), wanted, Some(&mut read as *mut u32)).ok()?;
        if read == 0 { return Err(E_FAIL.into()); }
        filled += read as usize;
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_whole_stream_after_it_was_written() {
        let written: Vec<u8> = (0..70_000u32).map(|index| index as u8).collect();
        unsafe {
            let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true).unwrap();
            stream.Write(written.as_ptr().cast(), written.len() as u32, None).ok().unwrap();
            assert_eq!(stream_bytes(&stream).unwrap(), written);
        }
    }
}
