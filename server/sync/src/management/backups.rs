use super::*;
use crate::store::backup::{self, BackupProgress, BackupSettings, Change, Trigger};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Default)]
pub(super) struct Backups {
    exclusive: Arc<Mutex<()>>,
    state: std::sync::Mutex<Status>,
}
#[derive(Default)]
struct Status {
    progress: Option<BackupProgress>,
    last: Option<Value>,
    warning: Option<&'static str>,
    next: Option<u64>,
    interval: u64,
    scheduled_error: Option<&'static str>,
}
impl Status {
    fn is_due(&mut self, at: u64) -> bool {
        // A clock moved back must not leave the next run more than one interval away.
        self.next = self.next.map(|t| t.min(at + self.interval));
        self.next.is_some_and(|t| t <= at)
    }
}
fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn due(settings: &BackupSettings, latest: Option<u64>, at: u64, start: bool) -> Option<u64> {
    settings.enabled.then(|| {
        // A snapshot dated ahead of the clock does not tell when the last one was made.
        let time = latest
            .filter(|t| *t <= at)
            .map_or(at, |t| t + settings.interval_hours as u64 * 3600);
        if start && time <= at {
            at + 300
        } else {
            time
        }
    })
}
impl Backups {
    fn status(&self) -> std::sync::MutexGuard<'_, Status> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    pub(super) fn summary(&self) -> Value {
        let s = self.status();
        json!({"state":if s.progress.is_some(){"running"}else{"idle"},"last":s.last,"nextDue":s.next,
        "scheduledError":s.scheduled_error,"warning":s.warning,"progress":s.progress})
    }
    fn reserve(&self) -> Result<tokio::sync::OwnedMutexGuard<()>> {
        self.exclusive
            .clone()
            .try_lock_owned()
            .map_err(|_| Error::new("backup-in-progress", 409))
    }
}
fn recalculate(ctx: &Context, start: bool) -> Result<()> {
    let root = ctx.store.data_path();
    let settings = BackupSettings::load(root)?;
    let latest = if settings.enabled {
        backup::newest(root, &ctx.store.head()?.library_id, &settings).unwrap_or_default()
    } else {
        None
    };
    let mut status = ctx.backups.status();
    status.next = due(&settings, latest, now(), start);
    status.interval = settings.interval_hours as u64 * 3600;
    if !settings.enabled {
        status.scheduled_error = None;
    }
    Ok(())
}
pub(super) async fn schedule(ctx: Arc<Context>) {
    let mut stop = ctx.stop.subscribe();
    if let Ok(guard) = ctx.backups.reserve() {
        let task = ctx.clone();
        let _ = blocking(move || {
            let _guard = guard;
            recalculate(&task, true)
        })
        .await;
    }
    while !*stop.borrow() {
        if ctx.backups.status().is_due(now()) {
            let _ = launch(ctx.clone(), Trigger::Scheduled);
        }
        tokio::select! {_ = stop.changed()=>break,_=tokio::time::sleep(Duration::from_secs(15))=>()}
    }
}
fn launch(ctx: Arc<Context>, trigger: Trigger) -> Result<()> {
    let guard = ctx.backups.reserve()?;
    if *ctx.stop.borrow() {
        return Err(Error::new("backup-server-stopped", 409));
    }
    if trigger == Trigger::Scheduled && !ctx.backups.status().is_due(now()) {
        return Ok(());
    }
    let work = ctx.workload.begin(WorkKind::Background)?;
    ctx.backups.status().progress = Some(BackupProgress {
        phase: Some("database"),
        ..Default::default()
    });
    tokio::task::spawn_blocking(move || {
        let _guard = guard;
        let _work = work;
        let settings = BackupSettings::load(ctx.store.data_path());
        let check = || {
            if *ctx.stop.borrow() {
                Err(Error::new("backup-cancelled", 409))
            } else {
                Ok(())
            }
        };
        let result = settings
            .as_ref()
            .map_err(|e| Error::new(e.code, e.status))
            .and_then(|s| {
                backup::take_snapshot(&ctx.store, s, trigger, &check, &|p| {
                    ctx.backups.status().progress = Some(p)
                })
            });
        let at = now();
        let latest = match (&settings, &result) {
            (Ok(s), Ok((Some(_), _))) if s.enabled => ctx.store.head().ok().and_then(|head| {
                backup::newest(ctx.store.data_path(), &head.library_id, s)
                    .ok()
                    .flatten()
            }),
            _ => None,
        };
        let mut state = ctx.backups.status();
        state.progress = None;
        let (outcome, error, id) = match result {
            Ok((id, warning)) => {
                state.warning = warning;
                (if id.is_some() { "ok" } else { "unchanged" }, None, id)
            }
            Err(e) => ("failed", Some(e.code), None),
        };
        if trigger == Trigger::Scheduled {
            state.scheduled_error = error;
        }
        state.last =
            Some(json!({"time":at,"trigger":trigger,"result":outcome,"error":error,"snapshot":id}));
        match settings {
            Ok(s) => {
                state.interval = s.interval_hours as u64 * 3600;
                state.next = s.enabled.then_some(if error.is_some() {
                    at + 3600
                } else {
                    latest.unwrap_or(at).min(at) + state.interval
                })
            }
            // A manual run leaves the schedule as it was.
            Err(_) if trigger == Trigger::Scheduled => state.next = Some(at + 3600),
            Err(_) => (),
        }
    });
    Ok(())
}
pub(super) async fn wait(ctx: &Context) {
    let _guard = ctx.backups.exclusive.lock().await;
}
pub(super) async fn status(State(ctx): State<Arc<Context>>) -> Result<Json<Value>> {
    let store = ctx.store.clone();
    let mut value = blocking(move || {
        Ok(json!(backup::list(
            store.data_path(),
            Some(store.head()?.library_id)
        )?))
    })
    .await?;
    let warning = value["warning"].clone();
    value
        .as_object_mut()
        .unwrap()
        .extend(ctx.backups.summary().as_object().unwrap().clone());
    if !warning.is_null() {
        value["warning"] = warning;
    }
    value["serverRunning"] = json!(true);
    Ok(Json(value))
}
async fn revision(ctx: &Context, revision: &str) -> Result<()> {
    let mut rt = ctx.runtime.lock().await;
    require_revision(ctx, &rt, revision)?;
    rt.revision += 1;
    Ok(())
}
pub(super) async fn run(
    State(ctx): State<Arc<Context>>,
    Json(input): Json<RevisionMutation>,
) -> Result<Json<Value>> {
    revision(&ctx, &input.revision).await?;
    launch(ctx, Trigger::Manual)?;
    Ok(Json(json!({"started":true})))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {
    revision: String,
    settings: BackupSettings,
    confirmed: Option<usize>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Delete {
    revision: String,
    set: String,
    snapshot: String,
}
pub(super) async fn settings(
    State(ctx): State<Arc<Context>>,
    Json(s): Json<Settings>,
) -> Result<Json<Value>> {
    update(
        ctx,
        s.revision,
        Change::Settings {
            settings: s.settings,
            confirmed: s.confirmed,
        },
    )
    .await
}
pub(super) async fn delete(
    State(ctx): State<Arc<Context>>,
    Json(s): Json<Delete>,
) -> Result<Json<Value>> {
    update(
        ctx,
        s.revision,
        Change::Delete {
            set: s.set,
            snapshot: s.snapshot,
        },
    )
    .await
}
async fn update(ctx: Arc<Context>, rev: String, action: Change) -> Result<Json<Value>> {
    let work = ctx.workload.begin(WorkKind::Request)?;
    let guard = ctx.backups.reserve()?;
    revision(&ctx, &rev).await?;
    blocking(move || {
        let (_work, _guard) = (work, guard);
        let result = backup::change(
            ctx.store.data_path(),
            Some(&ctx.store.head()?.library_id),
            action,
        );
        if result.as_ref().is_ok_and(|v| v["saved"] == true) || result.is_err() {
            recalculate(&ctx, false)?;
            ctx.backups.status().warning = None;
        }
        result.map(Json)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use backup::{request, Action};
    #[test]
    fn overdue_only_gets_a_startup_delay_and_a_future_time_counts_as_overdue() {
        let mut settings = BackupSettings::default();
        assert_eq!(due(&settings, None, 100, false), None);
        settings.enabled = true;
        assert_eq!(due(&settings, None, 100, false), Some(100));
        let first = due(&settings, Some(1), 100000, true).unwrap();
        assert!((100120..100600).contains(&first));
        assert_eq!(due(&settings, Some(90000), 100000, true), Some(176400));
        // Counting from each start would never reach a snapshot dated ahead.
        assert_eq!(due(&settings, Some(200000), 100000, true), Some(100300));
        assert_eq!(due(&settings, Some(200000), 100000, false), Some(100000));
    }
    #[test]
    fn a_clock_moved_back_keeps_the_next_run_within_one_interval() {
        let mut status = Status {
            next: Some(1_000_000),
            interval: 3600,
            ..Default::default()
        };
        assert!(!status.is_due(999_000));
        assert_eq!(status.next, Some(1_000_000));
        assert!(!status.is_due(100_000));
        assert!(!status.is_due(103_599));
        assert!(status.is_due(103_600));
    }
    #[tokio::test]
    async fn live_settings_runs_lease_failure_and_shutdown() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("data");
        let store = Arc::new(Store::init(&root).unwrap());
        let workload = Workload::with_clock(
            Duration::ZERO,
            Duration::from_secs(45),
            Arc::new(Instant::now),
        );
        let manager = Management::start_with_workload(
            store.clone(),
            "127.0.0.1:4320".parse().unwrap(),
            workload.clone(),
        )
        .await
        .unwrap();
        let ctx = &manager.context;
        wait(ctx).await;
        let status = request(&root, Action::Status).await.unwrap();
        assert!(status["nextDue"].is_null());
        let settings = BackupSettings {
            enabled: true,
            interval_hours: 3,
            ..Default::default()
        };
        request(
            &root,
            Action::Edit(Change::Settings {
                settings: settings.clone(),
                confirmed: None,
            }),
        )
        .await
        .unwrap();
        assert!(
            request(&root, Action::Status).await.unwrap()["nextDue"]
                .as_u64()
                .unwrap()
                <= now()
        );
        let saved = std::fs::read(root.join("backup-settings.json")).unwrap();
        std::fs::write(root.join("backup-settings.json"), "damaged").unwrap();
        launch(ctx.clone(), Trigger::Scheduled).unwrap();
        wait(ctx).await;
        let failed = ctx.backups.summary();
        assert_eq!(failed["scheduledError"], "backup-settings-damaged");
        assert!((3500..3700).contains(&(failed["nextDue"].as_u64().unwrap() - now())));
        assert!(!ctx.backups.status().is_due(now()));
        std::fs::write(root.join("backup-settings.json"), saved).unwrap();
        recalculate(ctx, false).unwrap();
        let (lease, _) = workload.acquire().unwrap();
        assert_eq!(
            request(&root, Action::Run).await.unwrap_err(),
            "server-updating"
        );
        assert_eq!(ctx.backups.summary()["last"], failed["last"]);
        workload.release(&lease).unwrap();
        let dir = settings.folder_for(&root).unwrap();
        std::fs::remove_dir(&dir).unwrap();
        std::fs::write(&dir, "blocked").unwrap();
        launch(ctx.clone(), Trigger::Scheduled).unwrap();
        wait(ctx).await;
        let failed = request(&root, Action::Status).await.unwrap();
        assert_eq!(failed["scheduledError"], "backup-folder-unavailable");
        assert!((3500..3700).contains(&(failed["nextDue"].as_u64().unwrap() - now())));
        std::fs::remove_file(&dir).unwrap();
        request(&root, Action::Run).await.unwrap();
        wait(ctx).await;
        let status = request(&root, Action::Status).await.unwrap();
        assert_eq!(status["last"]["result"], "ok");
        assert_eq!(status["count"], 1);
        assert_eq!(
            status["nextDue"].as_u64(),
            Some(status["snapshots"][0]["createdAt"].as_u64().unwrap() + 10800)
        );
        request(&root, Action::Run).await.unwrap();
        wait(ctx).await;
        assert_eq!(
            request(&root, Action::Status).await.unwrap()["last"]["result"],
            "unchanged"
        );
        store.rotate_restored_epoch().unwrap();
        let gate = store.reader().unwrap();
        launch(ctx.clone(), Trigger::Manual).unwrap();
        assert_eq!(workload.status().unwrap().active_background_jobs, 1);
        drop(gate);
        tokio::time::timeout(Duration::from_secs(10), manager.close())
            .await
            .unwrap();
        drop(store);
        assert_eq!(
            request(&root, Action::Run).await.unwrap_err(),
            "backup-server-stopped"
        );
        assert_eq!(
            request(&root, Action::Status).await.unwrap()["serverRunning"],
            false
        );
    }
}
