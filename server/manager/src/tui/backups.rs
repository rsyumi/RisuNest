use super::*;
use chrono::{DateTime, Local};
use risunest_sync_server::store::backup::{
    inspect_backup, request, Action, BackupSettings, Change,
};
fn time(value: &Value) -> String {
    value
        .as_i64()
        .and_then(|t| DateTime::from_timestamp(t, 0))
        .map(|d| {
            d.with_timezone(&Local)
                .format("%Y. %m. %d. %H:%M:%S")
                .to_string()
        })
        .unwrap_or_else(|| "없음".into())
}
fn label(row: &Value) -> String {
    let kind = match row["trigger"].as_str() {
        Some("scheduled") => "자동",
        Some("manual") => "수동",
        _ => "읽을 수 없음",
    };
    format!(
        "{} · {kind} · {}",
        if row["createdAt"].is_null() {
            text(&row["id"])
        } else {
            time(&row["createdAt"])
        },
        bytes(&row["bytes"])
    )
}
async fn settings(root: &Path, status: &Value) -> Result<()> {
    let mut settings: BackupSettings = serde_json::from_value(status["settings"].clone())
        .map_err(|_| "invalid-backup-settings")?;
    let count = settings
        .max_count
        .map(|n| n.to_string())
        .unwrap_or("제한 없음".into());
    let size = settings
        .max_bytes
        .map(|n| (n as f64 / 1073741824.0).to_string())
        .unwrap_or("제한 없음".into());
    let folder = text(&status["folder"]);
    let items = [
        format!(
            "자동 백업: {}",
            if settings.enabled {
                "사용"
            } else {
                "사용 안 함"
            }
        ),
        format!("백업 폴더: {folder}"),
        format!("백업 간격(시간): {}", settings.interval_hours),
        format!("최대 개수: {count}"),
        format!("최대 용량(GiB): {size}"),
    ];
    let Some(field) = choose("자동 백업 설정", &items)? else {
        return Ok(());
    };
    let value = match field {
        0 => {
            let Some(n) = menu("자동 백업", &["사용", "사용 안 함"])? else {
                return Ok(());
            };
            (n == 0).to_string()
        }
        1 => input(
            "백업 폴더 (기본 폴더로 변경하려면 '기본 폴더' 입력)",
            &folder,
        )?,
        2 => input("백업 간격(시간)", &settings.interval_hours.to_string())?,
        3 => input("최대 개수 또는 제한 없음", &count)?,
        _ => input("최대 용량(GiB) 또는 제한 없음", &size)?,
    };
    let options = [
        "--enabled",
        "--folder",
        "--interval-hours",
        "--max-count",
        "--max-size-gib",
    ];
    let args = if field == 1 && value == "기본 폴더" {
        vec!["--default-folder"]
    } else {
        vec![
            options[field],
            if field >= 3 && value == "제한 없음" {
                "none"
            } else {
                &value
            },
        ]
    };
    settings = settings.options(&args).map_err(|e| e.code.to_owned())?;
    let _activity = begin_management_activity(root)?;
    let mut confirmed = None;
    loop {
        let result = request(
            root,
            Action::Edit(Change::Settings {
                settings: settings.clone(),
                confirmed,
            }),
        )
        .await?;
        let Some(n) = result["deleteCount"].as_u64() else {
            break;
        };
        println!(
            "오래된 백업을 삭제하시겠습니까?\n설정을 저장하면 오래된 백업 {n}개를 삭제합니다."
        );
        if input("저장하려면 '저장' 입력", "")? != "저장" {
            break;
        }
        confirmed = Some(n as usize);
    }
    Ok(())
}
async fn restore(data: &DataDir, exe: &Path, status: &Value, path: &Path) -> Result<()> {
    let info = inspect_backup(path).map_err(|e| e.code.to_owned())?;
    println!("이 백업으로 복원하시겠습니까?\n서버 데이터를 {} 백업으로 교체하며, 서버가 실행 중일 경우 중지한 뒤 다시 시작합니다.",time(&info["createdAt"]));
    if info["libraryId"] != status["libraryId"] {
        println!("다른 라이브러리의 백업입니다. 복원하면 서버의 라이브러리가 이 백업의 라이브러리로 바뀝니다.");
    }
    println!("등록된 모든 기기의 등록이 해제됩니다. 각 기기를 다시 등록하면 기기의 데이터가 서버 데이터로 교체되며, 백업 이후 변경한 내용은 사라집니다.\n백업이 필요한 경우 먼저 지금 백업을 실행하세요.");
    if input("복원하려면 '복원' 입력", "")? == "복원" {
        crate::backup::restore(data, exe, path.to_owned()).await?;
        println!("복원했습니다. 각 기기를 다시 등록하세요.");
        pause()?;
    }
    Ok(())
}
async fn snapshots(data: &DataDir, exe: &Path, status: &Value) -> Result<()> {
    let mut rows = vec![];
    let mut items = vec![];
    for key in ["snapshots", "otherSnapshots"] {
        for row in status[key].as_array().into_iter().flatten() {
            let prefix = if key == "snapshots" {
                String::new()
            } else {
                format!("다른 라이브러리의 백업 ({}) · ", text(&row["set"]))
            };
            items.push(format!("{prefix}{}", label(row)));
            rows.push(row);
        }
    }
    if items.is_empty() {
        println!("백업이 없습니다.");
        return pause();
    }
    let Some(n) = choose("백업 목록", &items)? else {
        return Ok(());
    };
    let row = rows[n];
    match menu(&items[n], &["복원", "삭제"])? {
        Some(0) => {
            restore(
                data,
                exe,
                status,
                Path::new(row["path"].as_str().ok_or("backup-not-found")?),
            )
            .await?
        }
        Some(1) => {
            println!(
                "이 백업을 삭제하시겠습니까?\n{} 백업을 삭제합니다.",
                time(&row["createdAt"])
            );
            if input("삭제하려면 '삭제' 입력", "")? == "삭제" {
                let _activity = begin_management_activity(data.storage())?;
                request(
                    data.storage(),
                    Action::Edit(Change::Delete {
                        set: text(&row["set"]),
                        snapshot: text(&row["id"]),
                    }),
                )
                .await?;
            }
        }
        _ => (),
    }
    Ok(())
}
pub(super) async fn menu_loop(data: &DataDir, exe: &Path) -> Result<()> {
    let root = data.storage();
    loop {
        crate::data_dir::unchanged(data)?;
        let status = request(root, Action::Status).await?;
        let last = &status["last"];
        let outcome = match last["result"].as_str() {
            Some("ok") => " · 완료",
            Some("unchanged") => " · 변경 없음",
            Some("failed") => " · 실패",
            _ => "",
        };
        let latest = &status["snapshots"][0]["createdAt"];
        let mut title = if last.is_null() && latest.is_number() {
            format!("백업\n마지막 백업: {} · 완료", time(latest))
        } else {
            format!("백업\n마지막 백업: {}{}", time(&last["time"]), outcome)
        };
        let running = status["serverRunning"] == true;
        if running {
            title.push_str(&format!(
                "\n다음 백업: {}",
                if status["settings"]["enabled"] == true {
                    time(&status["nextDue"])
                } else {
                    "사용 안 함".into()
                }
            ));
        }
        title.push_str(&format!(
            "\n백업 용량: {} · 드라이브 남은 공간: {}",
            bytes(&status["sizeBytes"]),
            bytes(&status["freeBytes"])
        ));
        for e in [&last["error"], &status["warning"]] {
            if let Some(code) = e.as_str() {
                title.push('\n');
                title.push_str(error_message(code));
            }
        }
        let mut items = vec!["백업 목록", "자동 백업 설정", "다른 위치의 백업 복원"];
        let can_run = running && status["state"] != "running";
        if can_run {
            items.insert(0, "지금 백업");
        } else if running {
            title.push_str("\n백업 중");
        }
        let Some(index) = menu(&title, &items)? else {
            return Ok(());
        };
        match items[index] {
            "지금 백업" => {
                request(root, Action::Run).await?;
            }
            "백업 목록" => snapshots(data, exe, &status).await?,
            "자동 백업 설정" => settings(root, &status).await?,
            _ => {
                let path = input("백업 폴더", "")?;
                if !path.is_empty() {
                    restore(data, exe, &status, Path::new(&path)).await?;
                }
            }
        }
    }
}
