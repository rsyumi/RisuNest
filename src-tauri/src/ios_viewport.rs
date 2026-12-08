use core_foundation::{
    base::{CFTypeRef, TCFType},
    number::CFNumber,
    string::{CFString, CFStringRef},
};
use serde::{Deserialize, Serialize};

const KEY: &str = "RisuNestIOSViewport";
const PREVENT_FOCUS_ZOOM: isize = 1;
const DISABLE_PINCH_ZOOM: isize = 2;
const EXPERIMENTAL_PAGE_ZOOM: isize = 4;
const PAGE_ZOOM_SHIFT: u32 = 3;
const MIN_PAGE_ZOOM_PERCENT: u8 = 50;
const MAX_PAGE_ZOOM_PERCENT: u8 = 100;

unsafe extern "C" {
    static kCFPreferencesCurrentApplication: CFStringRef;
    fn CFPreferencesGetAppIntegerValue(key: CFStringRef, app: CFStringRef, valid: *mut u8) -> isize;
    fn CFPreferencesSetAppValue(key: CFStringRef, value: CFTypeRef, app: CFStringRef);
    fn CFPreferencesAppSynchronize(app: CFStringRef) -> u8;
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ViewportPreferences {
    prevent_focus_zoom: bool,
    allow_pinch_zoom: bool,
    experimental_page_zoom: bool,
    page_zoom_percent: u8,
}

#[tauri::command]
pub(crate) fn ios_viewport_preferences() -> ViewportPreferences {
    let key = CFString::new(KEY);
    let value = unsafe {
        CFPreferencesGetAppIntegerValue(
            key.as_concrete_TypeRef(),
            kCFPreferencesCurrentApplication,
            std::ptr::null_mut(),
        )
    };
    ViewportPreferences::decode(value)
}

#[tauri::command]
pub(crate) fn ios_set_viewport_preferences(preferences: ViewportPreferences) -> Result<(), String> {
    let key = CFString::new(KEY);
    let value = CFNumber::from(preferences.encode() as i32);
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
    fn decode(value: isize) -> Self {
        let value = value.max(0);
        let percent = u8::try_from(value >> PAGE_ZOOM_SHIFT).ok();
        Self {
            prevent_focus_zoom: value & PREVENT_FOCUS_ZOOM != 0,
            allow_pinch_zoom: value & DISABLE_PINCH_ZOOM == 0,
            experimental_page_zoom: value & EXPERIMENTAL_PAGE_ZOOM != 0,
            page_zoom_percent: percent
                .filter(|percent| (MIN_PAGE_ZOOM_PERCENT..=MAX_PAGE_ZOOM_PERCENT).contains(percent))
                .unwrap_or(MAX_PAGE_ZOOM_PERCENT),
        }
    }

    fn encode(&self) -> isize {
        // Keep the original two preference bits and store the page scale above the flags.
        isize::from(self.prevent_focus_zoom) * PREVENT_FOCUS_ZOOM
            | isize::from(!self.allow_pinch_zoom) * DISABLE_PINCH_ZOOM
            | isize::from(self.experimental_page_zoom) * EXPERIMENTAL_PAGE_ZOOM
            | (isize::from(self.page_zoom_percent.clamp(MIN_PAGE_ZOOM_PERCENT, MAX_PAGE_ZOOM_PERCENT))
                << PAGE_ZOOM_SHIFT)
    }

    pub(crate) fn configure(&self, builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
        wry::set_ios_ignores_viewport_scale_limits(self.prevent_focus_zoom && self.allow_pinch_zoom);
        if self.prevent_focus_zoom {
            builder.append_invoke_initialization_script(include_str!("ios_viewport.js"))
        } else {
            builder
        }
    }

    pub(crate) fn apply_page_zoom(&self, webview: &tauri::Webview) {
        if self.experimental_page_zoom {
            if let Err(error) = webview.set_zoom(f64::from(self.page_zoom_percent) / 100.0) {
                crate::nlog!("error", "Could not set iOS page zoom: {error}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ViewportPreferences;

    #[test]
    fn viewport_preferences_keep_defaults_and_bound_the_saved_page_zoom() {
        let defaults = ViewportPreferences::decode(0);
        assert!(!defaults.prevent_focus_zoom);
        assert!(defaults.allow_pinch_zoom);
        assert!(!defaults.experimental_page_zoom);
        assert_eq!(defaults.page_zoom_percent, 100);

        let mut preferences = ViewportPreferences::decode(3);
        preferences.experimental_page_zoom = true;
        preferences.page_zoom_percent = 49;
        let saved = ViewportPreferences::decode(preferences.encode());
        assert!(saved.prevent_focus_zoom);
        assert!(!saved.allow_pinch_zoom);
        assert!(saved.experimental_page_zoom);
        assert_eq!(saved.page_zoom_percent, 50);

        preferences.page_zoom_percent = 101;
        assert_eq!(ViewportPreferences::decode(preferences.encode()).page_zoom_percent, 100);
    }
}
