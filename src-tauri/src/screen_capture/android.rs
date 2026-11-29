use super::{CaptureRegion, FAILED, OUTSIDE, WHOLE_AREA};
use jni::objects::{JByteArray, JObject, JValue};
use std::collections::HashMap;
use std::sync::{atomic::{AtomicU64, Ordering}, Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager};
use tokio::sync::oneshot;

type Reply = oneshot::Sender<Option<Vec<u8>>>;
static REQUESTS: OnceLock<Mutex<HashMap<u64, Reply>>> = OnceLock::new();
static NEXT_REQUEST: AtomicU64 = AtomicU64::new(1);
// The activity answers within its own deadline; this one only ends a request whose answer was lost.
const REPLY_TIMEOUT: Duration = Duration::from_secs(15);

fn requests() -> &'static Mutex<HashMap<u64, Reply>> { REQUESTS.get_or_init(Mutex::default) }

fn finish(id: u64, png: Option<Vec<u8>>) {
    if let Ok(mut pending) = requests().lock() {
        if let Some(sender) = pending.remove(&id) { let _ = sender.send(png); }
    }
}

struct PendingRequest(u64);
impl Drop for PendingRequest {
    fn drop(&mut self) {
        if let Ok(mut pending) = requests().lock() { pending.remove(&self.0); }
    }
}

pub(super) async fn snapshot(app: &AppHandle, region: Option<CaptureRegion>, pixel_ratio: f64) -> Result<Vec<u8>, String> {
    let window = app.get_webview_window("main").ok_or_else(|| FAILED.to_owned())?;
    let CaptureRegion { x, y, width, height } = region.unwrap_or(WHOLE_AREA);
    let id = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    let (sender, receiver) = oneshot::channel();
    requests().lock().map_err(|_| FAILED.to_owned())?.insert(id, sender);
    let _pending = PendingRequest(id);
    window.with_webview(move |native| {
        native.jni_handle().exec(move |env, activity, webview| {
            if activity.is_null() || webview.is_null() {
                finish(id, None);
                return;
            }
            let dispatched = env.call_method(activity, "screenCaptureCommand", "(JLandroid/webkit/WebView;DDDDD)V", &[
                JValue::Long(id as i64), JValue::Object(webview),
                JValue::Double(x), JValue::Double(y), JValue::Double(width), JValue::Double(height),
                JValue::Double(pixel_ratio),
            ]);
            if dispatched.is_err() {
                let _ = env.exception_clear();
                finish(id, None);
            }
        });
    }).map_err(|_| FAILED.to_owned())?;
    match tokio::time::timeout(REPLY_TIMEOUT, receiver).await {
        Ok(Ok(Some(png))) if !png.is_empty() => Ok(png),
        // The view's answer for a region that starts past its far edge.
        Ok(Ok(Some(_))) => Err(OUTSIDE.to_owned()),
        _ => Err(FAILED.to_owned()),
    }
}

#[no_mangle]
#[allow(non_snake_case)]
pub extern "system" fn Java_io_github_rsyumi_risunest_MainActivity_screenCaptureReply(
    env: jni::JNIEnv,
    _activity: JObject,
    id: jni::sys::jlong,
    png: JByteArray,
) {
    let png = if png.is_null() { None } else { env.convert_byte_array(&png).ok() };
    finish(id as u64, png);
}
