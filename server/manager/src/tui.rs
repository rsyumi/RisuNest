mod backups;
use crate::data_dir::DataDir;
use crate::{
    client::Client,
    platform,
    terminal::{registration_qr, safe_text},
    Result,
};
use crossterm::{
    cursor,
    event::{self, Event, KeyCode, KeyEventKind, KeyModifiers},
    execute,
    style::{Color, ResetColor, SetBackgroundColor, SetForegroundColor},
    terminal::{self, Clear, ClearType},
};
use serde_json::{json, Value};
use std::{
    io::{self, IsTerminal, Write},
    path::Path,
};

fn capable() -> bool {
    io::stdin().is_terminal()
        && io::stdout().is_terminal()
        && std::env::var("TERM").is_ok_and(|v| v != "dumb")
        || cfg!(windows)
            && io::stdin().is_terminal()
            && io::stdout().is_terminal()
            && std::env::var("TERM").unwrap_or_default() != "dumb"
}
fn clear() {
    if capable() {
        let _ = execute!(io::stdout(), Clear(ClearType::All), cursor::MoveTo(0, 0));
    }
}
fn input(label: &str, default: &str) -> Result<String> {
    print!(
        "{label}{}: ",
        if default.is_empty() {
            String::new()
        } else {
            format!(" [{}]", safe_text(default))
        }
    );
    io::stdout().flush().map_err(|_| "terminal-write-failed")?;
    let mut value = String::new();
    if io::stdin()
        .read_line(&mut value)
        .map_err(|_| "terminal-read-failed")?
        == 0
    {
        return Err("terminal-closed".into());
    }
    Ok(if value.trim().is_empty() {
        default.to_owned()
    } else {
        value.trim().to_owned()
    })
}
fn fixed_endpoint_default(status: &Value) -> &str {
    if status["connectionState"]["mode"] == "managed" {
        ""
    } else {
        status["connection"]["endpoint"].as_str().unwrap_or("")
    }
}
fn fixed_endpoint(value: String) -> Result<String> {
    if value.trim().is_empty() {
        Err("fixed-endpoint-required".into())
    } else {
        Ok(value)
    }
}
fn pause() -> Result<()> {
    input("Enter를 누르면 돌아갑니다", "").map(|_| ())
}
pub(crate) fn begin_management_activity(root: &Path) -> Result<crate::update::ActivityGuard> {
    let _lock = crate::update::try_lock(root)?;
    if root.join("manager-update/transaction.json").exists() {
        return Err("update-recovery-required".into());
    }
    crate::update::ActivityGuard::start(root)
}
struct Raw;
struct Screen;
impl Drop for Screen {
    fn drop(&mut self) {
        let _ = execute!(io::stdout(), ResetColor, terminal::LeaveAlternateScreen);
    }
}
impl Drop for Raw {
    fn drop(&mut self) {
        let _ = terminal::disable_raw_mode();
    }
}

fn choose(title: &str, items: &[String]) -> Result<Option<usize>> {
    if !capable() {
        println!("\n{title}");
        for (i, item) in items.iter().enumerate() {
            println!("{}. {}", i + 1, safe_text(item));
        }
        loop {
            let value = input("번호 선택 (0: 뒤로)", "")?;
            if value == "0" {
                return Ok(None);
            }
            if let Ok(index) = value.parse::<usize>() {
                if index > 0 && index <= items.len() {
                    return Ok(Some(index - 1));
                }
            }
            println!("목록에 있는 번호를 입력하세요.");
        }
    }
    terminal::enable_raw_mode().map_err(|_| "terminal-raw-mode-failed")?;
    let _raw = Raw;
    let mut index = 0;
    loop {
        execute!(io::stdout(), Clear(ClearType::All), cursor::MoveTo(0, 0))
            .map_err(|_| "terminal-write-failed")?;
        print!(
            "{}\r\n\r\n",
            title
                .lines()
                .map(safe_text)
                .collect::<Vec<_>>()
                .join("\r\n")
        );
        for (i, item) in items.iter().enumerate() {
            print!(
                "{} {}. {}\r\n",
                if i == index { "›" } else { " " },
                i + 1,
                safe_text(item)
            );
        }
        print!("\r\n↑↓ 이동 · 번호 선택 · Enter 확인 · Esc 뒤로\r\n");
        io::stdout().flush().map_err(|_| "terminal-write-failed")?;
        match event::read().map_err(|_| "terminal-read-failed")? {
            Event::Key(key) if key.kind != KeyEventKind::Release => match key.code {
                KeyCode::Up => index = (index + items.len() - 1) % items.len(),
                KeyCode::Down => index = (index + 1) % items.len(),
                KeyCode::Enter => return Ok(Some(index)),
                KeyCode::Esc | KeyCode::Char('0') => return Ok(None),
                KeyCode::Char('c') if key.modifiers.contains(KeyModifiers::CONTROL) => {
                    return Ok(None)
                }
                KeyCode::Char(c) => {
                    if let Some(n) = c.to_digit(10) {
                        if n > 0 && n as usize <= items.len() {
                            return Ok(Some(n as usize - 1));
                        }
                    }
                }
                _ => (),
            },
            _ => (),
        }
    }
}
fn menu(title: &str, items: &[&str]) -> Result<Option<usize>> {
    choose(
        title,
        &items.iter().map(|s| s.to_string()).collect::<Vec<_>>(),
    )
}
fn text(value: &Value) -> String {
    value
        .as_str()
        .map(safe_text)
        .unwrap_or_else(|| "조회할 수 없음".into())
}
pub fn bytes(value: &Value) -> String {
    let Some(n) = value.as_u64() else {
        return "측정 중".into();
    };
    if n >= 1024 * 1024 * 1024 {
        format!("{:.2} GiB", n as f64 / (1024.0 * 1024.0 * 1024.0))
    } else if n >= 1024 * 1024 {
        format!("{:.1} MiB", n as f64 / (1024.0 * 1024.0))
    } else {
        format!("{n} B")
    }
}
pub fn error_message(code: &str) -> &str {
    match code {
        "server-updating"=>"서버 업데이트가 끝난 뒤 다시 시도하세요.",
        "absolute-backup-dir-required"=>"백업 폴더의 절대 경로를 입력하세요.",
        "backup-settings-damaged"=>"백업 설정을 읽을 수 없어 기본값을 표시합니다. 백업 폴더와 설정을 확인한 뒤 저장하세요.",
        "backup-in-progress"=>"백업이 진행 중입니다. 끝난 뒤 다시 시도하세요.",
        "backup-folder-unavailable"=>"백업 폴더를 사용할 수 없습니다. 폴더 경로와 드라이브 연결을 확인하세요.",
        "backup-folder-overlaps-data"=>"서버 데이터 폴더 안이나 서버 데이터 폴더를 포함하는 폴더는 백업 폴더로 사용할 수 없습니다.",
        "backup-disk-full"=>"백업 폴더의 드라이브 공간이 부족합니다. 최대 개수나 최대 용량을 줄이거나 오래된 백업을 삭제하거나 다른 폴더를 선택하세요.",
        "backup-server-stopped"=>"서버를 시작한 뒤 다시 시도하세요.",
        "backup-limit-required"=>"최대 개수나 최대 용량 중 하나 이상을 입력하세요.",
        "invalid-backup-settings"=>"백업 간격(1~720시간)과 최대 개수, 최대 용량을 확인하세요.",
        "backup-larger-than-limit"=>"가장 최근 백업만으로 최대 용량을 넘습니다. 최대 용량을 늘리세요.",
        "backup-source-object-missing"=>"서버 데이터의 일부 파일을 찾을 수 없어 백업하지 못했습니다.",
        "backup-snapshot-unreadable"=>"읽을 수 없는 백업이 있어 사용하지 않는 파일을 삭제하지 못했습니다. 해당 백업을 삭제하세요.",
        "invalid-backup"=>"백업이 손상되어 복원할 수 없습니다. 다른 백업을 선택하세요.",
        "corrupt-backup-metadata"=>"백업이 손상되어 복원할 수 없습니다. 다른 백업을 선택하세요.",
        "corrupt-backup-object"=>"백업이 손상되어 복원할 수 없습니다. 다른 백업을 선택하세요.",
        "backup-not-found"=>"백업을 찾을 수 없습니다. 목록을 새로 확인하세요.",
        "removal-unowned-backup-files"=>"백업 폴더에 별도로 저장한 파일이 있습니다. 해당 파일을 다른 폴더로 옮긴 뒤 다시 시도하세요.",
        "backup-unsupported"=>"서버를 업데이트한 뒤 사용할 수 있습니다.",
        "update-recovery-schedule-mismatch" => "관리 앱을 다시 실행한 뒤 업데이트를 다시 확인하세요.",
        "manager-restart-required" => "관리 앱을 다시 실행한 뒤 다시 시도하세요.",
        "removal-unowned-profile-files" => "관리 앱 데이터 폴더에 별도로 저장한 파일이 있습니다. 해당 파일을 다른 폴더로 옮긴 뒤 다시 시도하세요.",
        "data-dir-busy" => "다른 서버가 같은 데이터 폴더를 사용하고 있습니다. 해당 서버를 종료한 뒤 다시 시도하세요.",
        "incompatible-store" => "서버 데이터 형식이 현재 버전과 호환되지 않습니다.",
        "unsafe-storage-path" => "데이터 폴더에 링크가 포함되어 있습니다. 데이터 폴더 경로를 확인하세요.",
        "data-dir-link-target-missing" => "데이터 폴더 링크가 가리키는 폴더를 찾을 수 없습니다. 해당 폴더가 있는 드라이브를 연결하거나 링크를 다시 만드세요.",
        "data-dir-link-network" => "데이터 폴더 링크가 네트워크 위치를 가리킵니다. 로컬 드라이브에 있는 폴더를 가리키도록 링크를 다시 만드세요.",
        "data-dir-link-not-directory" => "데이터 폴더 링크가 폴더가 아닌 항목을 가리킵니다. 폴더를 가리키도록 링크를 다시 만드세요.",
        "removal-data-dir-changed" => "데이터 폴더가 제거를 시작할 때와 다른 폴더로 바뀌었습니다. 데이터 폴더 링크를 원래 폴더로 되돌리거나 현재 폴더를 다른 위치로 옮긴 뒤 다시 시도하세요.",
        "not-initialized" => "서버 데이터가 초기화되지 않았습니다. 서버 설치 상태를 확인하세요.",
        "managed-registration-needs-directory" => "임시 주소로 기기를 등록하려면 주소 레지스트리를 사용하세요.",
        "directory-unreachable" => "레지스트리 서버에 연결하지 못했습니다. 네트워크와 레지스트리 서버 주소를 확인하세요.",
        "directory-unavailable" => "레지스트리 서버를 사용할 수 없습니다. 잠시 후 다시 시도하세요.",
        "directory-full" => "레지스트리 서버의 저장 공간이 부족합니다. 잠시 후 다시 시도하세요.",
        "directory-rejected" => "레지스트리 서버가 게시 요청을 거부했습니다. 연결 설정을 확인하세요.",
        "directory-record-owned" => "다른 서버가 사용 중인 등록 정보입니다. 연결 설정을 확인하세요.",
        "directory-admission-limited" => "레지스트리 서버의 요청 한도를 초과했습니다. 잠시 후 다시 시도하세요.",

        "invalid-network-settings" => "바인딩 IP 주소와 포트(1~65535)를 확인하세요.",
        "listen-address-in-use" => "주소와 포트를 이미 사용 중입니다. 네트워크 설정에서 포트를 변경하세요.",
        "listen-address-unavailable" => "이 컴퓨터에 없는 IP 주소입니다. 네트워크 설정을 확인하세요.",
        "listen-permission-denied" => "설정한 주소와 포트에서 서버를 실행할 권한이 없습니다.",
        "tunnel-exited" => "cloudflared가 종료되었습니다. 출력 내용을 확인하세요.",
        "tunnel-start-failed" => "cloudflared를 실행하지 못했습니다. 실행 파일과 출력 내용을 확인하세요.",
        "tunnel-readiness-timeout" => "90초 안에 임시 주소 연결을 완료하지 못했습니다.",
        "management-stale-state" => "서버 상태가 변경되었습니다. 새로 확인한 뒤 다시 시도하세요.",
        "registration-already-issued" => "이미 발급한 요청입니다. 기기 목록을 확인하세요. 등록 링크를 잃었다면 해당 기기를 해제한 뒤 다시 등록하세요.",
        "management-response-incomplete" => "응답을 끝까지 받지 못했습니다. 다시 등록하기 전에 기기 목록을 확인하세요.",
        "public-endpoint-not-ready" => "서버 주소가 준비되지 않았습니다. 연결 설정을 확인하세요.",
        "fixed-endpoint-required" => "고정 주소를 입력하세요.",
        "invalid-device-name" => "기기 이름을 확인하세요. 1~80자이며 제어 문자는 사용할 수 없습니다.",
        "management-unauthorized" => "관리 인증 정보를 확인할 수 없습니다. 서버에 다시 연결하세요.",
        _ => "작업을 완료하지 못했습니다. 서버 상태와 설정을 확인하세요.",
    }
}
fn overview(value: &Value) {
    println!("서버 실행 중 · 실행 시간 {}초", value["uptimeSeconds"]);
    let endpoint = if value["connectionState"]["mode"] == "managed" {
        &value["tunnel"]["endpoint"]
    } else {
        &value["connection"]["endpoint"]
    };
    println!("서버 주소: {}", text(endpoint));
    println!(
        "서버 파일 용량: {}",
        if !value["storage"]["error"].is_null() && value["storage"]["totalBytes"].is_null() {
            "측정할 수 없음".into()
        } else {
            bytes(&value["storage"]["totalBytes"])
        }
    );
    println!(
        "드라이브 남은 공간: {}",
        bytes(&value["storage"]["availableBytes"])
    );
    if !value["storage"]["error"].is_null() {
        println!("용량을 새로 확인하지 못했습니다.");
        if !value["storage"]["measuredAt"].is_null() {
            println!("마지막 측정값을 표시합니다.");
        }
    }
    let count = value["devices"]
        .as_array()
        .map(|d| d.iter().filter(|d| d["revoked"] == false).count())
        .unwrap_or(0);
    println!("등록된 기기: {count}");
    println!("현재 수신 주소: {}", text(&value["listener"]));
    tunnel_diagnostics(value);
}

fn tunnel_diagnostics(value: &Value) {
    if let Some(error) = value["tunnel"]["error"].as_str() {
        println!(
            "임시 주소 오류: {} ({})",
            error_message(error),
            safe_text(error)
        );
    }
    if let Some(logs) = value["tunnel"]["logs"].as_array() {
        for line in logs.iter().filter_map(Value::as_str) {
            println!("{}", safe_text(line));
        }
    }
}

async fn register(client: &Client, status: &Value) -> Result<()> {
    clear();
    let name = input("등록할 기기의 이름", "")?;
    let request =
        risunest_sync_server::management::discovery::request_id().map_err(|e| e.code.to_owned())?;
    let issued = client
        .mutate(
            "devices",
            json!({"revision":status["revision"],"name":name,"requestId":request}),
        )
        .await?;
    let uri = issued["uri"]
        .as_str()
        .ok_or("invalid-management-response")?;
    clear();
    println!("기기 등록 링크\n\n{uri}\n");
    let (columns, rows) = terminal::size().unwrap_or((0, 0));
    let unicode = cfg!(windows)
        || ["LC_ALL", "LC_CTYPE", "LANG"]
            .iter()
            .filter_map(|k| std::env::var(k).ok())
            .any(|v| v.to_ascii_lowercase().replace('-', "").contains("utf8"));
    if let Some(qr) = registration_qr(uri, capable() && unicode, columns, rows) {
        execute!(
            io::stdout(),
            SetForegroundColor(Color::Black),
            SetBackgroundColor(Color::White)
        )
        .map_err(|_| "terminal-write-failed")?;
        print!("{qr}");
        execute!(io::stdout(), ResetColor).map_err(|_| "terminal-write-failed")?;
    }
    println!("등록할 기기의 RisuNest 앱에서 이 링크를 사용하세요.\n등록 링크는 이때만 발급합니다. 잃어버렸다면 기기를 해제한 뒤 다시 등록하세요.");
    pause()?;
    clear();
    Ok(())
}

async fn devices(root: &Path, client: &Client, status: &Value) -> Result<()> {
    match menu("기기", &["새 기기 등록", "기기 해제"])? {
        Some(0) => {
            let _activity = begin_management_activity(root)?;
            register(client, status).await?;
        }
        Some(1) => {
            let _activity = begin_management_activity(root)?;
            let devices: Vec<_> = status["devices"]
                .as_array()
                .ok_or("invalid-management-response")?
                .iter()
                .filter(|d| d["revoked"] == false)
                .collect();
            if devices.is_empty() {
                println!("등록된 기기가 없습니다.");
                pause()?;
                return Ok(());
            }
            let items = devices
                .iter()
                .map(|d| format!("{} ({})", text(&d["name"]), text(&d["id"])))
                .collect::<Vec<_>>();
            if let Some(index) = choose("해제할 기기", &items)? {
                clear();
                println!("해제한 기기는 다시 등록하기 전까지 연결할 수 없습니다.\n라이브러리의 대화와 파일은 삭제되지 않습니다.");
                if input("해제하려면 '해제' 입력", "")? == "해제" {
                    client
                        .mutate(
                            &format!(
                                "devices/{}/revoke",
                                devices[index]["id"]
                                    .as_str()
                                    .ok_or("invalid-management-response")?
                            ),
                            json!({"revision":status["revision"]}),
                        )
                        .await?;
                }
            }
        }
        _ => (),
    }
    Ok(())
}

async fn connection(root: &Path, client: &Client, status: &Value, executable: &Path) -> Result<()> {
    let action = menu(
        "연결",
        &[
            "연결 정보 조회",
            "주소 설정",
            "임시 주소 시작",
            "임시 주소 중지",
            "임시 주소 다시 시작",
            "레지스트리 다시 게시",
        ],
    )?;
    match action {
        Some(0) => {
            clear();
            let c = &status["connection"];
            println!(
                "서버 주소: {}\n현재 임시 주소: {}\n레지스트리 서버 주소: {}\n현재 UUID: {}",
                text(&c["endpoint"]),
                text(&status["tunnel"]["endpoint"]),
                text(&c["registryUrl"]),
                c["uuid"]
                    .as_str()
                    .map(safe_text)
                    .unwrap_or("아직 발급되지 않음".into())
            );
            tunnel_diagnostics(status);
            pause()?;
        }
        Some(1) => {
            let _activity = begin_management_activity(root)?;
            let Some(mode) = menu("연결 방식", &["고정 주소", "임시 주소 (Cloudflare Tunnel)"])?
            else {
                return Ok(());
            };
            clear();
            let c = &status["connection"];
            let endpoint = if mode == 0 {
                Some(fixed_endpoint(input(
                    "고정 주소",
                    fixed_endpoint_default(status),
                )?)?)
            } else {
                None
            };
            let cloudflared = if mode == 1 {
                Some(input(
                    "cloudflared 실행 파일",
                    c["cloudflared"].as_str().unwrap_or(
                        &executable
                            .with_file_name(if cfg!(windows) {
                                "cloudflared.exe"
                            } else {
                                "cloudflared"
                            })
                            .to_string_lossy(),
                    ),
                )?)
            } else {
                None
            };
            let Some(registry_mode) = menu(
                "주소 레지스트리",
                &["주소 입력", "기본 주소 사용", "사용 안 함"],
            )?
            else {
                return Ok(());
            };
            let registry = if registry_mode == 0 {
                println!("이미 등록한 기기의 레지스트리 주소는 자동으로 바뀌지 않습니다.");
                Some(input(
                    "레지스트리 서버 주소",
                    c["registryUrl"]
                        .as_str()
                        .or(status["defaultRegistryUrl"].as_str())
                        .unwrap_or(""),
                )?)
            } else if registry_mode == 1 {
                Some(
                    status["defaultRegistryUrl"]
                        .as_str()
                        .ok_or("default-registry-unavailable")?
                        .to_owned(),
                )
            } else {
                None
            };
            if menu("연결 설정을 적용하시겠습니까?", &["적용", "취소"])? != Some(0)
            {
                return Ok(());
            }
            client.mutate("connection",json!({"revision":status["revision"],"options":{"endpoint":endpoint,"cloudflared":cloudflared,"registryUrl":registry}})).await?;
        }
        Some(index @ 2..=5) => {
            let _activity = begin_management_activity(root)?;
            let path = [
                "tunnel/start",
                "tunnel/stop",
                "tunnel/restart",
                "registry/repost",
            ][index - 2];
            client
                .mutate(path, json!({"revision":status["revision"]}))
                .await?;
        }
        _ => (),
    }
    Ok(())
}

fn network_settings(root: &Path, status: Option<&Value>) -> Result<()> {
    use risunest_sync_server::config::NetworkSettings;
    let _activity = begin_management_activity(root)?;
    let mut settings = NetworkSettings::load(root).map_err(|e| e.code.to_owned())?;
    clear();
    if let Some(status) = status {
        println!("현재 수신 주소: {}", text(&status["listener"]));
    }
    println!("저장된 수신 주소: {}", settings.socket());
    settings.address = input("바인딩 주소", &settings.address.to_string())?
        .parse()
        .map_err(|_| "invalid-network-settings")?;
    settings.port = input("포트", &settings.port.to_string())?
        .parse()
        .map_err(|_| "invalid-network-settings")?;
    settings.save(root).map_err(|e| e.code.to_owned())?;
    println!("네트워크 설정을 저장했습니다. 다음 서버 시작부터 적용됩니다.");
    pause()
}

pub async fn run(data: &DataDir, executable: &Path) -> Result<()> {
    crate::update::discard_ended_files(data, executable);
    let root = data.storage();
    let _screen = if capable() {
        execute!(io::stdout(), terminal::EnterAlternateScreen)
            .map_err(|_| "terminal-write-failed")?;
        Some(Screen)
    } else {
        None
    };
    let client = Client::new(root.to_owned())?;
    loop {
        let status = client.status().await;
        let version = status
            .as_ref()
            .ok()
            .map(|status| text(&status["version"]))
            .unwrap_or_else(|| "조회할 수 없음".into());
        let title = format!(
            "RisuNest 동기화 서버 · 버전 {version} · {}",
            if status.is_ok() {
                "연결됨"
            } else {
                "연결 안 됨"
            }
        );
        let Some(action) = menu(
            &title,
            &[
                "개요",
                "기기",
                "연결",
                "실행 설정",
                "네트워크 설정",
                "백업",
                "RisuNest Sync 제거",
            ],
        )?
        else {
            break;
        };
        // A link that went away or changed while the console was open is not used.
        let result = if let Err(error) = crate::data_dir::unchanged(data) {
            Err(error)
        } else if action == 5 {
            backups::menu_loop(data, executable).await
        } else if action == 6 {
            let Some(choice) = menu(
                "RisuNest Sync 제거",
                &["서버 데이터 보존", "서버 데이터 삭제"],
            )?
            else {
                continue;
            };
            let backups = if risunest_sync_server::store::backup::has_backups(root).unwrap_or(false)
            {
                let Some(choice) = menu("백업", &["백업 보존", "백업 삭제"])? else {
                    continue;
                };
                choice == 1
            } else {
                false
            };
            println!("프로그램과 실행 등록을 제거합니다. 연결된 기기의 동기화가 멈춥니다.");
            if input("제거하려면 '제거' 입력", "")? != "제거" {
                continue;
            }
            crate::removal::execute(
                &crate::data_dir::DataLocation::Usable(data.clone()),
                executable,
                choice == 1,
                backups,
            )
            .await?;
            return Ok(());
        } else if action == 4 {
            network_settings(root, status.as_ref().ok())
        } else if action == 3 {
            match menu(
                "실행 설정",
                &[
                    "서버 시작",
                    "서버 중지",
                    "로그인 시 서버 자동 실행 등록",
                    "자동 실행 해제",
                    "자동 실행 상태 조회",
                    "업데이트 설정",
                ],
            )? {
                Some(0) => {
                    let _activity = begin_management_activity(root)?;
                    if status.is_ok() {
                        Ok(())
                    } else {
                        platform::start(data, executable)?;
                        let mut ready = false;
                        for _ in 0..50 {
                            if client.status().await.is_ok() {
                                ready = true;
                                break;
                            }
                            if platform::startup_error(root).is_some() {
                                break;
                            }
                            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                        }
                        if ready {
                            Ok(())
                        } else {
                            Err(platform::startup_error(root)
                                .unwrap_or_else(|| "server-not-ready".into()))
                        }
                    }
                }
                Some(1) => {
                    let _activity = begin_management_activity(root)?;
                    match &status {
                        Ok(s) => {
                            println!("서버를 중지하면 기기 동기화가 멈춥니다.");
                            if input("중지하려면 '중지' 입력", "")? == "중지" {
                                client
                                    .mutate("shutdown", json!({"revision":s["revision"]}))
                                    .await
                                    .map(|_| ())
                            } else {
                                Ok(())
                            }
                        }
                        Err(e) => Err(e.clone()),
                    }
                }
                Some(2) => crate::update::set_autostart(
                    data,
                    &platform::manager_executable()?,
                    executable,
                    true,
                )
                .map(|_| ()),
                Some(3) => crate::update::set_autostart(
                    data,
                    &platform::manager_executable()?,
                    executable,
                    false,
                )
                .map(|_| ()),
                Some(4) => {
                    let state = platform::startup(data, executable, "status")?;
                    println!(
                        "자동 실행: {}",
                        if state.enabled {
                            "사용"
                        } else {
                            "사용 안 함"
                        }
                    );
                    pause()
                }
                Some(5) => {
                    let current = crate::update::load_settings(root)?;
                    let update_status = crate::update::load_status(root)?;
                    clear();
                    println!(
                        "현재 업데이트 정책: {}\n업데이트 상태: {:?}\n대상 버전: {}\n마지막 결과: {}\n",
                        match current.policy {
                            crate::update::UpdatePolicy::Automatic => "자동 적용",
                            crate::update::UpdatePolicy::Notify => "알림",
                            crate::update::UpdatePolicy::Off => "사용 안 함",
                        },
                        update_status.phase,
                        update_status.target_version.as_deref().map(safe_text).unwrap_or_else(|| "없음".into()),
                        update_status.reason.as_deref().map(safe_text).unwrap_or_else(|| "없음".into()),
                    );
                    let Some(policy) = menu(
                        "업데이트 정책",
                        &["안전할 때 자동 적용", "새 버전만 알림", "예약 확인 끄기"],
                    )?
                    else {
                        continue;
                    };
                    let policy = [
                        crate::update::UpdatePolicy::Automatic,
                        crate::update::UpdatePolicy::Notify,
                        crate::update::UpdatePolicy::Off,
                    ][policy];
                    let manager = platform::manager_executable()?;
                    crate::update::set_policy(data, &manager, executable, policy)?;
                    println!(
                        "업데이트 정책: {}",
                        match policy {
                            crate::update::UpdatePolicy::Automatic => "자동 적용",
                            crate::update::UpdatePolicy::Notify => "알림",
                            crate::update::UpdatePolicy::Off => "사용 안 함",
                        }
                    );
                    if current.policy != policy {
                        println!("예약 실행 설정을 함께 변경했습니다.");
                    }
                    pause()
                }
                _ => Ok(()),
            }
        } else {
            match status {
                Ok(status) => match action {
                    0 => {
                        clear();
                        overview(&status);
                        pause()
                    }
                    1 => devices(root, &client, &status).await,
                    2 => connection(root, &client, &status, executable).await,
                    _ => Ok(()),
                },
                Err(e) => Err(e),
            }
        };
        if let Err(error) = result {
            println!("{} ({})", error_message(&error), safe_text(&error));
            pause()?;
        }
    }
    clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_data_directory_link_refusal_has_its_own_message() {
        let messages = [
            "data-dir-link-target-missing",
            "data-dir-link-network",
            "data-dir-link-not-directory",
            "unsafe-storage-path",
            "synthetic-unknown-code",
        ]
        .map(error_message);
        let distinct = messages
            .iter()
            .collect::<std::collections::HashSet<_>>()
            .len();
        assert_eq!(distinct, messages.len());
    }

    #[test]
    fn management_input_blocks_updates_only_until_the_action_finishes() {
        let root = tempfile::tempdir().unwrap();
        assert!(!crate::update::has_active_activity(root.path()).unwrap());
        let activity = begin_management_activity(root.path()).unwrap();
        assert!(crate::update::has_active_activity(root.path()).unwrap());
        drop(activity);
        assert!(!crate::update::has_active_activity(root.path()).unwrap());
    }

    #[test]
    fn management_input_cannot_start_during_update_or_interrupted_recovery() {
        let root = tempfile::tempdir().unwrap();
        let lock = crate::update::try_lock(root.path()).unwrap();
        assert!(
            matches!(begin_management_activity(root.path()), Err(error) if error == "update-already-running")
        );
        drop(lock);
        std::fs::write(root.path().join("manager-update/transaction.json"), "{}").unwrap();
        assert!(
            matches!(begin_management_activity(root.path()), Err(error) if error == "update-recovery-required")
        );
        assert!(!crate::update::has_active_activity(root.path()).unwrap());
    }

    #[test]
    fn managed_tunnel_address_is_not_a_fixed_address_default() {
        let status = json!({
            "connectionState": {"mode": "managed"},
            "connection": {"endpoint": "https://synthetic.trycloudflare.com"}
        });
        assert_eq!(fixed_endpoint_default(&status), "");
        assert_eq!(
            fixed_endpoint(String::new()).unwrap_err(),
            "fixed-endpoint-required"
        );
    }

    #[test]
    fn fixed_address_remains_the_fixed_address_default() {
        let status = json!({
            "connectionState": {"mode": "fixed"},
            "connection": {"endpoint": "https://sync.example.com"}
        });
        assert_eq!(fixed_endpoint_default(&status), "https://sync.example.com");
    }
}
