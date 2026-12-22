//! The native error dialog a desktop startup shows when the user has to repair
//! the data root before RisuNest can start.

use crate::app_paths::LinkRefusal;
use std::path::{Path, PathBuf};

/// A startup refusal the user can resolve.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Refusal {
    Link(LinkRefusal),
    /// Another instance holds the data root lock.
    InUse,
}

/// Managed only by the product entry, so a verification harness that builds
/// the app another way never waits on a dialog.
pub(crate) struct Enabled;

/// A setup error that also calls for the dialog. It reads as the original
/// error, so the diagnostic and the exit code stay the same.
#[derive(Debug)]
pub(crate) struct Refused {
    message: String,
    refusal: Refusal,
    path: PathBuf,
}

impl std::fmt::Display for Refused {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for Refused {}

impl Refused {
    pub(crate) fn show(&self) {
        show(self.refusal, &self.path);
    }
}

/// The data root lock's error, carrying the in-use dialog for the product entry.
pub(crate) fn lock_error<R: tauri::Runtime>(
    app: &impl tauri::Manager<R>,
    error: String,
    root: &Path,
) -> Box<dyn std::error::Error> {
    if error == crate::app_cleanup::DATA_ROOT_IN_USE && app.try_state::<Enabled>().is_some() {
        Box::new(Refused { message: error, refusal: Refusal::InUse, path: root.to_owned() })
    } else {
        error.into()
    }
}

struct Messages {
    title: &'static str,
    link: &'static str,
    folder: &'static str,
    missing: &'static str,
    network: &'static str,
    not_directory: &'static str,
    in_use: &'static str,
}

const EN: Messages = Messages {
    title: "RisuNest can't start",
    link: "Data folder link",
    folder: "Data folder",
    missing: "The folder the data folder link points to can't be found. Connect the drive it is on, or recreate the link.",
    network: "The data folder link points to a network location. Recreate the link to point to a folder on a local drive.",
    not_directory: "The data folder link points to something that isn't a folder. Recreate the link to point to a folder.",
    in_use: "RisuNest is already running with the same data folder. Close it, then start RisuNest again.",
};

const KO: Messages = Messages {
    title: "RisuNest를 시작할 수 없습니다",
    link: "데이터 폴더 링크",
    folder: "데이터 폴더",
    missing: "데이터 폴더 링크가 가리키는 폴더를 찾을 수 없습니다. 해당 폴더가 있는 드라이브를 연결하거나 링크를 다시 만드세요.",
    network: "데이터 폴더 링크가 네트워크 위치를 가리킵니다. 로컬 드라이브에 있는 폴더를 가리키도록 링크를 다시 만드세요.",
    not_directory: "데이터 폴더 링크가 폴더가 아닌 항목을 가리킵니다. 폴더를 가리키도록 링크를 다시 만드세요.",
    in_use: "같은 데이터 폴더를 사용하는 RisuNest가 이미 실행 중입니다. 실행 중인 RisuNest를 종료한 뒤 다시 실행하세요.",
};

const JA: Messages = Messages {
    title: "RisuNest を起動できません",
    link: "データフォルダーのリンク",
    folder: "データフォルダー",
    missing: "データフォルダーのリンク先が見つかりません。フォルダーがあるドライブを接続するか、リンクを作り直してください。",
    network: "データフォルダーのリンク先がネットワーク上にあります。ローカルドライブ上のフォルダーを指定してリンクを作り直してください。",
    not_directory: "データフォルダーのリンク先がフォルダーではありません。フォルダーを指定してリンクを作り直してください。",
    in_use: "同じデータフォルダーを使用する RisuNest がすでに起動しています。起動中の RisuNest を終了してから、もう一度起動してください。",
};

const ZH_HANS: Messages = Messages {
    title: "无法启动 RisuNest",
    link: "数据文件夹链接",
    folder: "数据文件夹",
    missing: "找不到数据文件夹链接指向的文件夹。请连接该文件夹所在的驱动器，或重新创建链接。",
    network: "数据文件夹链接指向网络位置。请重新创建链接，使其指向本地驱动器上的文件夹。",
    not_directory: "数据文件夹链接指向的不是文件夹。请重新创建链接，使其指向文件夹。",
    in_use: "已有一个 RisuNest 实例正在使用同一数据文件夹。请将其关闭，然后重新启动 RisuNest。",
};

const ZH_HANT: Messages = Messages {
    title: "無法啟動 RisuNest",
    link: "資料目錄連結",
    folder: "資料目錄",
    missing: "找不到資料目錄連結指向的資料夾。請連接該資料夾所在的磁碟機，或重新建立連結。",
    network: "資料目錄連結指向網路位置。請重新建立連結，將其指向本機磁碟機上的資料夾。",
    not_directory: "資料目錄連結指向的項目不是資料夾。請重新建立連結，將其指向資料夾。",
    in_use: "另一個 RisuNest 正在使用同一個資料目錄。請先關閉它，再重新啟動 RisuNest。",
};

const DE: Messages = Messages {
    title: "RisuNest kann nicht gestartet werden",
    link: "Verknüpfung zum Datenordner",
    folder: "Datenordner",
    missing: "Der verknüpfte Datenordner wurde nicht gefunden. Schließen Sie das Laufwerk mit dem Ordner an oder erstellen Sie die Verknüpfung neu.",
    network: "Die Verknüpfung zum Datenordner verweist auf einen Netzwerkpfad. Erstellen Sie die Verknüpfung neu und wählen Sie einen Ordner auf einem lokalen Laufwerk als Ziel.",
    not_directory: "Die Verknüpfung zum Datenordner verweist auf einen Eintrag, der kein Ordner ist. Erstellen Sie die Verknüpfung neu und wählen Sie einen Ordner als Ziel.",
    in_use: "RisuNest wird bereits mit demselben Datenordner ausgeführt. Schließen Sie RisuNest und starten Sie es erneut.",
};

const ES: Messages = Messages {
    title: "No se puede iniciar RisuNest",
    link: "Enlace a la carpeta de datos",
    folder: "Carpeta de datos",
    missing: "No se encuentra la carpeta de datos a la que apunta el enlace. Conecta la unidad que contiene la carpeta o vuelve a crear el enlace.",
    network: "El enlace a la carpeta de datos apunta a una ubicación de red. Vuelve a crear el enlace para que apunte a una carpeta de una unidad local.",
    not_directory: "El destino del enlace a la carpeta de datos no es una carpeta. Vuelve a crear el enlace para que apunte a una carpeta.",
    in_use: "RisuNest ya está usando la misma carpeta de datos. Cierra RisuNest y vuelve a iniciarlo.",
};

const VI: Messages = Messages {
    title: "Không thể khởi động RisuNest",
    link: "Liên kết đến thư mục dữ liệu",
    folder: "Thư mục dữ liệu",
    missing: "Không tìm thấy thư mục dữ liệu mà liên kết trỏ đến. Hãy kết nối ổ đĩa chứa thư mục đó hoặc tạo lại liên kết.",
    network: "Liên kết đến thư mục dữ liệu trỏ đến một vị trí trên mạng. Hãy tạo lại liên kết để trỏ đến một thư mục trên ổ đĩa cục bộ.",
    not_directory: "Đích của liên kết đến thư mục dữ liệu không phải là thư mục. Hãy tạo lại liên kết để trỏ đến một thư mục.",
    in_use: "RisuNest đang chạy và sử dụng cùng thư mục dữ liệu này. Hãy đóng RisuNest rồi khởi động lại ứng dụng.",
};

fn messages(locale: &str) -> &'static Messages {
    let locale = locale.to_ascii_lowercase();
    let mut parts = locale.split(['-', '_', '.', '@', ':']);
    match parts.next() {
        Some("ko") => &KO,
        Some("ja") => &JA,
        Some("zh") if matches!(parts.next(), Some("hant" | "tw" | "hk" | "mo")) => &ZH_HANT,
        Some("zh" | "cn") => &ZH_HANS,
        Some("de") => &DE,
        Some("es") => &ES,
        Some("vi") => &VI,
        _ => &EN,
    }
}

fn notice(locale: &str, refusal: Refusal, path: &Path) -> Option<(&'static str, String)> {
    let text = messages(locale);
    let (body, label) = match refusal {
        Refusal::Link(LinkRefusal::TargetMissing) => (text.missing, text.link),
        Refusal::Link(LinkRefusal::NetworkTarget) => (text.network, text.link),
        Refusal::Link(LinkRefusal::NotDirectory) => (text.not_directory, text.link),
        Refusal::Link(LinkRefusal::NoPlainPath) => return None,
        Refusal::InUse => (text.in_use, text.folder),
    };
    Some((text.title, format!("{body}\n\n{label}: {}", path.display())))
}

/// Waits until the user closes the dialog.
pub(crate) fn show(refusal: Refusal, path: &Path) {
    if let Some((title, message)) = notice(&system_locale(), refusal, path) {
        alert(title, &message);
    }
}

#[cfg(windows)]
fn system_locale() -> String {
    // SAFETY: takes no arguments and returns the user's display language.
    locale_name(unsafe { windows_sys::Win32::Globalization::GetUserDefaultUILanguage() })
}

#[cfg(windows)]
fn locale_name(language: u16) -> String {
    let mut name = [0u16; 85]; // LOCALE_NAME_MAX_LENGTH
    // SAFETY: the LANGID uses the default sort order and the buffer holds the supplied length.
    let length = unsafe {
        windows_sys::Win32::Globalization::LCIDToLocaleName(
            language.into(), name.as_mut_ptr(), name.len() as i32, 0,
        )
    };
    // A successful result includes the terminating NUL.
    String::from_utf16_lossy(&name[..(length as usize).saturating_sub(1)])
}

#[cfg(target_os = "macos")]
fn system_locale() -> String {
    objc2_foundation::NSLocale::preferredLanguages()
        .firstObject()
        .map(|language| language.to_string())
        .unwrap_or_default()
}

#[cfg(target_os = "linux")]
fn system_locale() -> String {
    ["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"]
        .iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()))
        .unwrap_or_default()
}

#[cfg(windows)]
fn alert(title: &str, message: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_ICONERROR, MB_OK, MB_SETFOREGROUND};
    let wide = |text: &str| text.encode_utf16().chain(std::iter::once(0)).collect::<Vec<u16>>();
    let (title, message) = (wide(title), wide(message));
    // SAFETY: both strings are NUL-terminated UTF-16 that outlive the call.
    unsafe { MessageBoxW(std::ptr::null_mut(), message.as_ptr(), title.as_ptr(), MB_OK | MB_ICONERROR | MB_SETFOREGROUND) };
}

#[cfg(target_os = "macos")]
fn alert(title: &str, message: &str) {
    use objc2_app_kit::{NSAlert, NSAlertStyle, NSApplication, NSApplicationActivationPolicy};
    use objc2_foundation::NSString;
    let Some(main_thread) = objc2::MainThreadMarker::new() else { return };
    let app = NSApplication::sharedApplication(main_thread);
    // Before the event loop exists an unbundled process cannot show a window.
    if app.activationPolicy() == NSApplicationActivationPolicy::Prohibited {
        app.setActivationPolicy(NSApplicationActivationPolicy::Accessory);
    }
    #[allow(deprecated)]
    app.activateIgnoringOtherApps(true);
    let alert = NSAlert::new(main_thread);
    alert.setAlertStyle(NSAlertStyle::Critical);
    alert.setMessageText(&NSString::from_str(title));
    alert.setInformativeText(&NSString::from_str(message));
    alert.runModal();
}

#[cfg(target_os = "linux")]
fn alert(title: &str, message: &str) {
    use gtk::prelude::*;
    // No display to show it on.
    if gtk::init().is_err() { return; }
    let dialog = gtk::MessageDialog::new(
        None::<&gtk::Window>,
        gtk::DialogFlags::MODAL,
        gtk::MessageType::Error,
        gtk::ButtonsType::Ok,
        title,
    );
    dialog.set_title("RisuNest");
    dialog.set_secondary_text(Some(message));
    dialog.run();
    dialog.close();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_dialog_uses_the_display_language_and_identifies_the_affected_path() {
        let path = Path::new("data");
        for (locale, expected) in [
            ("ko_KR.UTF-8", KO), ("en-US", EN), ("ja:en", JA), ("de-AT", DE),
            ("es-MX", ES), ("vi_VN", VI), ("zh", ZH_HANS), ("zh_CN", ZH_HANS),
            ("zh-Hans-TW", ZH_HANS), ("ZH-HANT-CN", ZH_HANT), ("zh-TW", ZH_HANT),
            ("zh_HK.UTF-8", ZH_HANT), ("zh-MO", ZH_HANT), ("fr", EN), ("", EN),
        ] {
            for (refusal, body, label) in [
                (Refusal::InUse, expected.in_use, expected.folder),
                (Refusal::Link(LinkRefusal::TargetMissing), expected.missing, expected.link),
                (Refusal::Link(LinkRefusal::NetworkTarget), expected.network, expected.link),
                (Refusal::Link(LinkRefusal::NotDirectory), expected.not_directory, expected.link),
            ] {
                assert_eq!(
                    notice(locale, refusal, path),
                    Some((expected.title, format!("{body}\n\n{label}: data"))),
                    "{locale}"
                );
            }
        }
        assert_eq!(notice("ko", Refusal::Link(LinkRefusal::NoPlainPath), path), None);
    }

    #[cfg(windows)]
    #[test]
    fn windows_display_languages_distinguish_chinese_regions() {
        for (language, expected) in [
            (0x0404, ZH_HANT), (0x0804, ZH_HANS), (0x0c04, ZH_HANT),
            (0x1004, ZH_HANS), (0x1404, ZH_HANT),
        ] {
            assert_eq!(messages(&locale_name(language)).title, expected.title, "{language:x}");
        }
    }
}
