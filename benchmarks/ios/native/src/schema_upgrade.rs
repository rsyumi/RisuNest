use rusqlite::{Connection, OpenFlags, MAIN_DB};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::fs;
use std::io::Read;
use std::path::PathBuf;
use tauri::Manager;

fn paths(app: &tauri::AppHandle) -> Result<(PathBuf, PathBuf), String> {
    if app.config().identifier != "io.github.rsyumi.risunest.ios.bench"
        || !matches!(super::ios_bench_phase().as_str(), "schema-upgrade" | "schema-restart")
    {
        return Err("Isolated schema verification required".into());
    }
    let docs = app.path().document_dir().map_err(|e| e.to_string())?;
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    Ok((docs, data.join("persistent/persistent.sqlite")))
}

fn digest(input: &mut impl Read, hash: &mut Sha256) -> std::io::Result<u64> {
    let mut buffer = vec![0; 256 * 1024];
    let mut total = 0;
    loop {
        let n = input.read(&mut buffer)?;
        if n == 0 { return Ok(total); }
        hash.update(&buffer[..n]);
        total += n as u64;
    }
}

#[tauri::command]
pub(crate) fn ios_bench_schema_fixture(app: tauri::AppHandle) -> Result<Value, String> {
    let (docs, database) = paths(&app)?;
    let load = || -> Result<Value, Box<dyn std::error::Error>> {
        let expected: Value = serde_json::from_slice(&fs::read(docs.join("schema-v1.json"))?)?;
        if expected["synthetic"] != true { return Err("Synthetic input required".into()); }
        let results = docs.join("schema-results");
        if super::ios_bench_phase() == "schema-upgrade" {
            fs::create_dir(&results)?;
            let input = docs.join("schema-v1.sqlite");
            let mut hash = Sha256::new();
            digest(&mut fs::File::open(&input)?, &mut hash)?;
            if expected["sha256"] != hex::encode(hash.finalize()) {
                return Err("Fixture digest mismatch".into());
            }
            fs::create_dir_all(database.parent().unwrap())?;
            let mut output = fs::File::create_new(&database)?;
            std::io::copy(&mut fs::File::open(input)?, &mut output)?;
            output.sync_all()?;
        }
        let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        let before = json!({"version": version, "pid": std::process::id()});
        fs::write(results.join(format!("{}-before.json", super::ios_bench_phase())), before.to_string())?;
        let required = if super::ios_bench_phase() == "schema-upgrade" { 1 } else { 2 };
        if version != required { return Err("Unexpected initial schema".into()); }
        Ok(expected)
    };
    load().map_err(|e| e.to_string())
}

fn inspect(db: &Connection) -> Result<Value, Box<dyn std::error::Error>> {
    let scalar = |sql| db.query_row::<i64, _, _>(sql, [], |row| row.get(0));
    let mut hash = Sha256::new();
    let mut modules = 0;
    let mut bytes = 0;
    let mut rows = db.prepare("SELECT rowid FROM root_members WHERE field='modules' ORDER BY member")?;
    for id in rows.query_map([], |r| r.get::<_, i64>(0))? {
        let mut value = db.blob_open(MAIN_DB, "root_members", "value", id?, true)?;
        bytes += digest(&mut value, &mut hash)?;
        modules += 1;
    }
    Ok(json!({
        "version": scalar("PRAGMA user_version")?,
        "schemaCookie": scalar("PRAGMA schema_version")?,
        "rootBytes": scalar("SELECT byte_size FROM library_roots")?,
        "revision": scalar("SELECT CAST(value AS INTEGER) FROM meta WHERE key='currentRevision'")?,
        "modules": modules, "moduleBytes": bytes, "moduleSha256": hex::encode(hash.finalize())
    }))
}

#[tauri::command]
pub(crate) fn ios_bench_schema_check(
    app: tauri::AppHandle, upgraded: bool, upgrade_ms: u64, progress_events: u64,
    open_ms: u64, ready_ms: u64, revision: u64, presets_match: bool,
) -> Result<Value, String> {
    let (docs, database) = paths(&app)?;
    let db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|e| e.to_string())?;
    let mut result = inspect(&db).map_err(|e| e.to_string())?;
    result["upgraded"] = json!(upgraded);
    result["upgradeMs"] = json!(upgrade_ms);
    result["progressEvents"] = json!(progress_events);
    result["openMs"] = json!(open_ms);
    result["readyMs"] = json!(ready_ms);
    result["liveRevision"] = json!(revision);
    result["presetsMatch"] = json!(presets_match);
    let results = docs.join("schema-results");
    let path = results.join(format!("{}.json", super::ios_bench_phase()));
    fs::write(path, result.to_string()).map_err(|e| e.to_string())?;
    if super::ios_bench_phase() == "schema-restart" {
        let previous = fs::read(results.join("schema-upgrade.json")).map_err(|e| e.to_string())?;
        let first: Value = serde_json::from_slice(&previous).map_err(|e| e.to_string())?;
        if first["schemaCookie"] != result["schemaCookie"] {
            return Err("Schema changed on restart".into());
        }
    }
    Ok(result)
}
