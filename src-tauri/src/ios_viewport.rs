use core_foundation::{
    base::{CFTypeRef, TCFType},
    number::CFNumber,
    string::{CFString, CFStringRef},
};
use serde::{Deserialize, Serialize};
use std::ffi::c_void;

const KEY: &str = "RisuNestIOSViewport";

unsafe extern "C" {
    static kCFPreferencesCurrentApplication: CFStringRef;
    fn CFPreferencesGetAppIntegerValue(key: CFStringRef, app: CFStringRef, valid: *mut u8) -> isize;
    fn CFPreferencesSetAppValue(key: CFStringRef, value: CFTypeRef, app: CFStringRef);
    fn CFPreferencesAppSynchronize(app: CFStringRef) -> u8;
    fn risunest_install_pinch_zoom(view: *mut c_void);
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ViewportPreferences {
    prevent_focus_zoom: bool,
    allow_pinch_zoom: bool,
}

#[tauri::command]
pub(crate) fn ios_viewport_preferences() -> ViewportPreferences {
    let key = CFString::new(KEY);
    // Store both options together so startup always reads a coherent pair.
    let mut valid = 0;
    let value = unsafe {
        CFPreferencesGetAppIntegerValue(
            key.as_concrete_TypeRef(),
            kCFPreferencesCurrentApplication,
            &mut valid,
        )
    };
    ViewportPreferences {
        prevent_focus_zoom: matches!(value, 1 | 3),
        allow_pinch_zoom: valid != 0 && matches!(value, 0 | 1),
    }
}

#[tauri::command]
pub(crate) fn ios_set_viewport_preferences(preferences: ViewportPreferences) -> Result<(), String> {
    let key = CFString::new(KEY);
    let value = CFNumber::from(
        i32::from(preferences.prevent_focus_zoom) | (i32::from(!preferences.allow_pinch_zoom) << 1),
    );
    unsafe {
        let app = kCFPreferencesCurrentApplication;
        CFPreferencesSetAppValue(key.as_concrete_TypeRef(), value.as_CFTypeRef(), app);
        if CFPreferencesAppSynchronize(app) == 0 {
            return Err("Could not save iOS viewport preferences.".into());
        }
    }
    Ok(())
}

impl ViewportPreferences {
    pub(crate) fn configure(&self, builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
        if self.prevent_focus_zoom {
            builder.append_invoke_initialization_script(include_str!("ios_viewport.js"))
        } else {
            builder
        }
    }

    pub(crate) fn install_pinch_zoom(&self, webview: &tauri::Webview) {
        if self.prevent_focus_zoom && self.allow_pinch_zoom {
            if let Err(error) = webview.with_webview(|native| unsafe {
                risunest_install_pinch_zoom(native.inner());
            }) {
                crate::nlog!("error", "Could not install iOS pinch zoom: {error}");
            }
        }
    }
}
