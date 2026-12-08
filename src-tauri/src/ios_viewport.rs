use core_foundation::{
    base::{CFTypeRef, TCFType},
    number::CFNumber,
    string::{CFString, CFStringRef},
};
use serde::{Deserialize, Serialize};

const KEY: &str = "RisuNestIOSViewport";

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
}

#[tauri::command]
pub(crate) fn ios_viewport_preferences() -> ViewportPreferences {
    let key = CFString::new(KEY);
    // Store both options together so startup always reads a coherent pair.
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
    fn decode(value: isize) -> Self {
        // Earlier builds stored experimental settings above the two viewport flags.
        let flags = value.max(0) & 0b11;
        Self {
            prevent_focus_zoom: matches!(flags, 1 | 3),
            allow_pinch_zoom: !matches!(flags, 2 | 3),
        }
    }

    pub(crate) fn configure(&self, builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
        wry::set_ios_ignores_viewport_scale_limits(self.prevent_focus_zoom && self.allow_pinch_zoom);
        if self.prevent_focus_zoom {
            builder.append_invoke_initialization_script(include_str!("ios_viewport.js"))
        } else {
            builder
        }
    }
}

#[cfg(test)]
mod tests {
    use super::ViewportPreferences;

    #[test]
    fn viewport_preferences_preserve_flags_from_earlier_builds() {
        let defaults = ViewportPreferences::decode(0);
        assert!(!defaults.prevent_focus_zoom);
        assert!(defaults.allow_pinch_zoom);

        let saved = ViewportPreferences::decode((50 << 3) | 0b111);
        assert!(saved.prevent_focus_zoom);
        assert!(!saved.allow_pinch_zoom);
    }
}
