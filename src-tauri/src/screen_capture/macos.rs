use super::{NormalizedRegion, UNSUPPORTED};
use tauri::AppHandle;

pub(super) async fn snapshot(_app: &AppHandle, _region: Option<NormalizedRegion>) -> Result<Vec<u8>, String> {
    Err(UNSUPPORTED.to_owned())
}
