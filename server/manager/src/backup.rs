use crate::{
    client::Client,
    data_dir::{self, DataDir},
    lifecycle, Result,
};
use risunest_sync_server::store::{
    backup::{self, Action, BackupSettings, Change},
    Store,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub async fn restore(data: &DataDir, server: &Path, path: PathBuf) -> Result<()> {
    data_dir::unchanged(data)?;
    let root = data.storage();
    let _activity = crate::tui::begin_management_activity(root)?;
    let client = Client::new(root.to_owned())?;
    let running = client.status().await.is_ok();
    if running {
        lifecycle::stop(root, &client).await?;
    }
    data_dir::unchanged(data)?;
    let target = root.to_owned();
    let result = tokio::task::spawn_blocking(move || Store::restore_in_place(&path, &target))
        .await
        .map_err(|_| "restore-failed".to_owned())?
        .map_err(|e| e.code.to_owned());
    if running {
        data_dir::unchanged(data)?;
        let start = crate::cli::start_server(data, server, &client).await;
        if result.is_ok() {
            start?;
        }
    }
    result.map(|_| ())
}
pub async fn cli(data: &DataDir, server: &Path, args: &[&str]) -> Result<()> {
    let root = data.storage();
    if let ["restore", path, "--yes"] = args {
        restore(data, server, PathBuf::from(path)).await?;
        println!("복원했습니다. 각 기기를 다시 등록하세요.");
        return Ok(());
    }
    let _activity = crate::tui::begin_management_activity(root)?;
    let action = match args {
        ["status"] | ["list"] => Action::Status,
        ["now"] => Action::Run,
        ["settings", options @ ..] => {
            let settings = BackupSettings::for_edit(root)
                .and_then(|(s, _)| s.options(options))
                .map_err(|e| e.code.to_owned())?;
            Action::Edit(Change::Settings {
                settings,
                confirmed: Some(usize::MAX),
            })
        }
        ["delete", set, id] => Action::Edit(Change::Delete {
            set: set.to_string(),
            snapshot: id.to_string(),
        }),
        ["restore", _] => return Err("backup-confirmation-required-use-yes".into()),
        _ => return Err("invalid-command".into()),
    };
    let mut response = backup::request(root, action).await?;
    if args == ["list"] {
        response =
            json!({"snapshots":response["snapshots"],"otherSnapshots":response["otherSnapshots"]});
    }
    println!("{response}");
    Ok(())
}

pub async fn gui(data: &DataDir, server: &Path, action: &str, body: Value) -> Result<Value> {
    data_dir::unchanged(data)?;
    let root = data.storage();
    let path = || {
        body["path"]
            .as_str()
            .map(PathBuf::from)
            .ok_or("invalid-backup")
    };
    match action {
        "restore" if body["confirmed"] == true => {
            restore(data, server, path()?).await?;
            Ok(Value::Null)
        }
        "inspect" => backup::inspect_backup(&path()?).map_err(|e| e.code.to_owned()),
        "exists" => backup::has_backups(root)
            .map(Value::Bool)
            .map_err(|e| e.code.to_owned()),
        "status" => backup::request(root, Action::Status).await,
        "run" => backup::request(root, Action::Run).await,
        "change" => {
            let change: Change =
                serde_json::from_value(body).map_err(|_| "invalid-backup-settings")?;
            backup::request(root, Action::Edit(change)).await
        }
        _ => Err("invalid-command".into()),
    }
}
