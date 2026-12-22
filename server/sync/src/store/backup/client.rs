//! Only local edits take the owner lock. Never retry a failed POST.
use super::*;
use crate::management::discovery::Discovery;
use serde_json::{json, Value};

pub enum Action {
    Status,
    Run,
    Edit(Change),
}
pub async fn request(root: &Path, action: Action) -> std::result::Result<Value, String> {
    let local = |change| {
        let path = root.to_owned();
        tokio::task::spawn_blocking(move || offline(&path, change).map_err(|e| e.code.to_owned()))
    };
    if let Action::Edit(change) = &action {
        match local(Some(change.clone()))
            .await
            .map_err(|_| "management-operation-failed")?
        {
            Err(e) if e == "data-dir-busy" => (),
            result => return result,
        }
    }
    let status = matches!(action, Action::Status);
    match online(root, action).await {
        Err(e) if status && e == "backup-server-stopped" => local(None)
            .await
            .map_err(|_| "management-operation-failed")?,
        result => result,
    }
}
async fn online(root: &Path, action: Action) -> std::result::Result<Value, String> {
    let locator = Discovery::load(root).map_err(|_| "backup-server-stopped")?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(3))
        .timeout(std::time::Duration::from_secs(120))
        .build()
        .map_err(|_| "management-client-unavailable")?;
    let send = |path: &'static str, body: Option<Value>| {
        let url = format!("http://{}/{path}", locator.address);
        let request = match body {
            Some(v) => client.post(url).json(&v),
            None => client.get(url),
        }
        .bearer_auth(&locator.token);
        async move {
            let response = request.send().await.map_err(|e| {
                if e.is_connect() {
                    "backup-server-stopped".to_owned()
                } else {
                    "management-request-failed".into()
                }
            })?;
            let status = response.status();
            let data = response.json::<Value>().await.map_err(|_| {
                if status.as_u16() == 404 {
                    "backup-unsupported".to_owned()
                } else {
                    "invalid-management-response".into()
                }
            })?;
            if status.as_u16() == 404 && data["error"] != "backup-not-found" {
                return Err("backup-unsupported".into());
            }
            if !status.is_success() {
                return Err(data["error"]
                    .as_str()
                    .unwrap_or("management-request-failed")
                    .to_owned());
            }
            Ok(data)
        }
    };
    if matches!(action, Action::Status) {
        return send("backups", None).await;
    }
    let status = send("status", None).await?;
    let rev = &status["revision"];
    let (route, body) = match action {
        Action::Edit(Change::Settings {
            settings,
            confirmed,
        }) => (
            "backups/settings",
            json!({"revision":rev,"settings":settings,"confirmed":confirmed}),
        ),
        Action::Edit(Change::Delete { set, snapshot }) => (
            "backups/delete",
            json!({"revision":rev,"set":set,"snapshot":snapshot}),
        ),
        Action::Run => ("backups/run", json!({"revision":rev})),
        Action::Status => unreachable!(),
    };
    send(route, Some(body)).await
}
