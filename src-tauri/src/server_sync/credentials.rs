//! Device credentials never enter PDS, CAS, exports or sync projections.
use super::{client::ServerConfig, Result, SyncError};
use crate::device_secrets::{self as device, Purpose};
use serde::{Deserialize, Serialize};
use std::path::Path;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct StoredConfig {
    pub endpoint: String,
    pub library_id: String,
    pub device_id: String,
    credential_id: String,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Secrets {
    token: String,
    directory: Option<risunest_sync_connect::Directory>,
}

#[track_caller]
fn unavailable() -> SyncError {
    SyncError::new("device-credential-unavailable", 409)
}
impl StoredConfig {
    pub fn persist(root: &Path, config: &ServerConfig) -> Result<Self> {
        config.validate()?;
        let stored = Self {
            endpoint: config.endpoint.clone(),
            library_id: config.library_id.clone(),
            device_id: config.device_id.clone(),
            credential_id: uuid::Uuid::new_v4().to_string(),
        };
        let bytes = serde_json::to_vec(&Secrets {
            token: config.token.clone(),
            directory: config.directory.clone(),
        })
        .map_err(|_| unavailable())?;
        device::write_new(root, Purpose::ServerSync, &stored.credential_id, &bytes).map_err(|_| unavailable())?;
        Ok(stored)
    }
    pub fn resolve(&self, root: &Path) -> Result<ServerConfig> {
        self.validate_id()?;
        let secrets: Secrets = serde_json::from_slice(&device::read(root, Purpose::ServerSync, &self.credential_id).map_err(|_| unavailable())?)
            .map_err(|_| unavailable())?;
        let config = ServerConfig {
            directory: secrets.directory,
            endpoint: self.endpoint.clone(),
            library_id: self.library_id.clone(),
            device_id: self.device_id.clone(),
            token: secrets.token,
        };
        config.validate()?;
        Ok(config)
    }
    pub fn remove(&self, root: &Path) -> Result<()> {
        self.validate_id()?;
        device::remove(root, Purpose::ServerSync, &self.credential_id).map_err(|_| unavailable())
    }
    fn validate_id(&self) -> Result<()> {
        if uuid::Uuid::parse_str(&self.credential_id)
            .is_ok_and(|id| id.to_string() == self.credential_id)
        {
            Ok(())
        } else {
            Err(unavailable())
        }
    }
}

/// The stored credentials that nothing read after a restart names: the registration, a saved
/// code, the selected or active target and its stage, a claim, a publication, a body location
/// or a published segment. An earlier inspection or stage is read only by the run that made it.
/// When any of them cannot be read, no credential is unnamed.
pub(crate) fn unnamed(store: &crate::persistent_store::PersistentStore) -> Result<Vec<String>> {
    let root = store.repository_root();
    let ids = crate::cleanup_secrets::ids(root, Purpose::ServerSync).map_err(|_| unavailable())?;
    if ids.is_empty() {
        return Ok(ids);
    }
    let registered = store.server_stored_config()?.map(|config| config.credential_id);
    let log = super::lww_client::OperationLog::path(root);
    let operations = if log.exists() { Some(super::lww_client::OperationLog::open(root)?) } else { None };
    let residency = super::residency::Residency::path(root);
    let residency = if residency.exists() {
        Some(crate::sqlite_open::open_with_flags(&residency, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?)
    } else {
        None
    };
    let named = |db: &rusqlite::Connection, sql: &str, id: &str| -> Result<bool> {
        Ok(db.query_row(sql, [id], |row| row.get::<_, bool>(0))?)
    };
    let mut unnamed = Vec::new();
    for id in ids {
        if registered.as_deref() == Some(id.as_str())
            || named(store.device_store()?.connection(), "SELECT EXISTS(SELECT 1 FROM external_lww_segments WHERE instr(metadata,?1))", &id)?
            || operations.as_ref().map(|log| named(&log.0, "SELECT EXISTS(SELECT 1 FROM configurations WHERE instr(config,?1))
                OR EXISTS(SELECT 1 FROM bindings WHERE id IN ('active','selected','selected-stage') AND instr(body,?1))
                OR EXISTS(SELECT 1 FROM claims WHERE instr(body,?1)) OR EXISTS(SELECT 1 FROM publications WHERE instr(intent,?1))", &id)).transpose()?.unwrap_or(false)
            || residency.as_ref().map(|db| named(db, "SELECT EXISTS(SELECT 1 FROM contexts WHERE instr(config,?1))", &id)).transpose()?.unwrap_or(false)
        {
            continue;
        }
        unnamed.push(id);
    }
    Ok(unnamed)
}

/// Deletes credentials `unnamed` returned, beside startup. A failure is logged and the
/// credential is found again at the next start.
pub(crate) fn remove_unnamed_later(root: &Path, ids: Vec<String>) {
    if ids.is_empty() {
        return;
    }
    let root = root.to_owned();
    let spawned = std::thread::Builder::new().name("credential-cleanup".into()).spawn(move || {
        for id in ids {
            if device::remove(&root, Purpose::ServerSync, &id).is_err() {
                crate::nlog!("warn", "An unused server credential was not removed");
            }
        }
    });
    if spawned.is_err() {
        crate::nlog!("warn", "Unused server credentials were not removed");
    }
}

#[cfg(all(test, target_os = "macos"))]
mod macos_tests {
    use super::*;

    #[test]
    fn synthetic_credentials_roundtrip_through_keychain_and_are_removed() {
        let root = tempfile::tempdir().unwrap();
        let config = ServerConfig {
            directory: Some(
                risunest_sync_connect::generate_directory("https://registry.example".into())
                    .unwrap(),
            ),
            endpoint: "http://127.0.0.1:1".into(),
            library_id: "macos-synthetic-library".into(),
            device_id: "macos-synthetic-device".into(),
            token: "ab".repeat(32),
        };
        let stored = StoredConfig::persist(root.path(), &config).unwrap();
        // Only the newly generated credential ID is touched, including on assertion failure.
        struct Cleanup<'a>(&'a StoredConfig, &'a Path);
        impl Drop for Cleanup<'_> {
            fn drop(&mut self) {
                let _ = self.0.remove(self.1);
            }
        }
        let _cleanup = Cleanup(&stored, root.path());
        let metadata = serde_json::to_string(&stored).unwrap();
        let directory = config.directory.as_ref().unwrap();
        assert!(!metadata.contains(&config.token));
        assert!(!metadata.contains(&directory.key));
        assert!(!metadata.contains(&directory.uuid));
        assert_eq!(stored.resolve(root.path()).unwrap().token, config.token);
        assert_eq!(
            stored.resolve(root.path()).unwrap().directory.unwrap().key,
            directory.key
        );
        let inventory = root.path().join("owned-secret-index");
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 1);
        let marker = std::fs::read_dir(inventory).unwrap().next().unwrap().unwrap();
        let ownership = std::fs::read_to_string(marker.path()).unwrap();
        assert!(ownership.contains(&stored.credential_id));
        assert!(!ownership.contains(&config.token));
        assert!(!ownership.contains(&directory.key));
        stored.remove(root.path()).unwrap();
        assert!(stored.resolve(root.path()).is_err());
        crate::cleanup_secrets::remove_all(root.path()).unwrap();
        assert_eq!(std::fs::read_dir(root.path()).unwrap().count(), 0);
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;
    #[test]
    fn credential_is_os_protected_separate_and_corruption_is_rejected() {
        let root = tempfile::tempdir().unwrap();
        let config = ServerConfig {
            directory: Some(
                risunest_sync_connect::generate_directory("https://registry.example".into())
                    .unwrap(),
            ),
            endpoint: "http://127.0.0.1:1".into(),
            library_id: "fixture".into(),
            device_id: "device".into(),
            token: "ab".repeat(32),
        };
        let stored = StoredConfig::persist(root.path(), &config).unwrap();
        let text = serde_json::to_string(&stored).unwrap();
        assert!(!text.contains(&config.token));
        let directory = config.directory.as_ref().unwrap();
        assert!(!text.contains(&directory.key));
        assert!(!text.contains(&directory.uuid));
        assert_eq!(
            stored.resolve(root.path()).unwrap().directory.unwrap().key,
            directory.key
        );
        assert_eq!(stored.resolve(root.path()).unwrap().token, config.token);
        let path = root
            .path()
            .join("server-sync-credentials")
            .join(&stored.credential_id);
        let mut bytes = std::fs::read(&path).unwrap();
        assert!(!bytes.windows(64).any(|b| b == config.token.as_bytes()));
        bytes[20] ^= 1;
        std::fs::write(&path, bytes).unwrap();
        assert!(stored.resolve(root.path()).is_err());
        stored.remove(root.path()).unwrap();
        assert!(stored.resolve(root.path()).is_err());
    }
}
