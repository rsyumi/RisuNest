//! The account token lives in the OS vault, never in a store file.
//!
//! A snapshot restore replaces whole database files and a backup copies them,
//! so a token kept in the library would travel with the data. The vault
//! implementation is shared with the external storage provider credentials
//! that already use it; only the namespace differs.
use crate::{
    app_paths,
    external_storage::{
        auth::SecretBytes,
        secrets::{account_credential_slot, sionyw_credential_slot},
    },
};
use serde::Deserialize;
use serde_json::Value;
use std::path::Path;
use tauri::AppHandle;

/// The account record is what exports and publications read. The Sionyw entry
/// holds the refresh token and client registration, which only the login uses.
#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum CredentialEntry {
    #[default]
    Account,
    Sionyw,
}

fn entry_slot(root: &Path, entry: CredentialEntry) -> crate::external_storage::secrets::NamedSecretSlot {
    match entry {
        CredentialEntry::Account => account_credential_slot(root),
        CredentialEntry::Sionyw => sionyw_credential_slot(root),
    }
}

/// Only the Sionyw login tells an entry that could not be read from a missing
/// one: a missing one asks the user to log in again.
fn read_entry(root: &Path, entry: CredentialEntry) -> Result<Option<SecretBytes>, String> {
    let slot = entry_slot(root, entry);
    match entry {
        CredentialEntry::Account => Ok(slot.read()),
        CredentialEntry::Sionyw => slot
            .try_read()
            .map_err(|error| format!("account credential could not be read: {error}")),
    }
}

/// Keyed by the data root's entry path, so a link at the data root can be
/// added, changed or removed without signing out.
fn slot(
    app: &AppHandle,
    entry: Option<CredentialEntry>,
) -> Result<crate::external_storage::secrets::NamedSecretSlot, String> {
    let root = app_paths::data_entry(app)?;
    Ok(entry_slot(&root, entry.unwrap_or_default()))
}

#[tauri::command(async)]
pub(crate) fn account_credential_read(
    app: AppHandle,
    entry: Option<CredentialEntry>,
) -> Result<Option<Value>, String> {
    crate::native_log::logged_without_detail("account_credential_read", (|| {
        let root = app_paths::data_entry(&app)?;
        let Some(bytes) = read_entry(&root, entry.unwrap_or_default())? else {
            return Ok(None);
        };
        match serde_json::from_slice::<Value>(&bytes.0) {
            Ok(value) => Ok(Some(value)),
            Err(_) => {
                crate::nlog!("warn", "stored account credential is not readable");
                Ok(None)
            }
        }
    })())
}

pub(crate) fn export_account(app: &AppHandle, omit_account: bool) -> Result<Option<Value>, String> {
    export_account_with(omit_account, || account_credential_read(app.clone(), Some(CredentialEntry::Account)))
}

fn export_account_with(
    omit_account: bool,
    read: impl FnOnce() -> Result<Option<Value>, String>,
) -> Result<Option<Value>, String> {
    if omit_account {
        return Ok(None);
    }
    read()
}

pub(crate) fn validate_account(
    account: &Value,
    expected_id: &str,
    expected_token: &str,
    kei: bool,
) -> Result<(), String> {
    if account.get("id").and_then(Value::as_str) != Some(expected_id)
        || account.get("token").and_then(Value::as_str) != Some(expected_token)
        || expected_id.is_empty()
        || expected_token.is_empty()
        || (kei && account.get("kei").and_then(Value::as_bool) != Some(true))
    {
        return Err("Account credential changed before export".to_owned());
    }
    Ok(())
}

/// A Sionyw access token is renewed while a job runs, so the record is matched
/// by its account and login kind.
pub(crate) fn validate_sionyw_account(account: &Value, expected_id: &str) -> Result<(), String> {
    if expected_id.is_empty()
        || account.get("id").and_then(Value::as_str) != Some(expected_id)
        || account.get("sionyw").and_then(Value::as_bool) != Some(true)
    {
        return Err("Account credential changed before export".to_owned());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn omitted_exports_do_not_read_the_vault() {
        assert_eq!(export_account_with(true, || panic!("vault must not be read")).unwrap(), None);
    }

    #[test]
    fn account_including_exports_use_the_fake_vault_and_propagate_failure() {
        let account = json!({"id":"synthetic-account", "token":"synthetic-token", "kei":true});
        assert_eq!(export_account_with(false, || Ok(Some(account.clone()))).unwrap(), Some(account.clone()));
        assert_eq!(export_account_with(false, || Ok(None)).unwrap(), None);
        assert!(export_account_with(false, || Err("synthetic-unavailable".into())).is_err());
        assert!(validate_account(&account, "synthetic-account", "synthetic-token", true).is_ok());
        assert!(validate_account(&account, "foreign-account", "synthetic-token", true).is_err());
        assert!(validate_account(&account, "synthetic-account", "foreign-token", true).is_err());
        assert!(validate_account(&json!({"id":"synthetic-account", "token":"synthetic-token"}), "synthetic-account", "synthetic-token", true).is_err());
    }

    #[test]
    fn a_sionyw_account_is_matched_by_id_and_login_kind() {
        let account = json!({"id":"synthetic-account", "token":"", "sionyw":true});
        assert!(validate_sionyw_account(&account, "synthetic-account").is_ok());
        assert!(validate_sionyw_account(&account, "foreign-account").is_err());
        assert!(validate_sionyw_account(&json!({"id":"", "sionyw":true}), "").is_err());
        assert!(validate_sionyw_account(&json!({"id":"synthetic-account", "token":"legacy"}), "synthetic-account").is_err());
        assert!(validate_account(&account, "synthetic-account", "", false).is_err());
    }

    #[test]
    fn only_the_two_known_entries_can_be_named() {
        assert_eq!(serde_json::from_value::<Option<CredentialEntry>>(json!("sionyw")).unwrap(), Some(CredentialEntry::Sionyw));
        assert_eq!(serde_json::from_value::<Option<CredentialEntry>>(Value::Null).unwrap().unwrap_or_default(), CredentialEntry::Account);
        assert!(serde_json::from_value::<Option<CredentialEntry>>(json!("provider")).is_err());
    }

    #[cfg(windows)]
    #[test]
    fn an_unreadable_sionyw_entry_is_not_a_missing_one() {
        let root = tempfile::tempdir().unwrap();
        let read = |entry| read_entry(root.path(), entry).map(|bytes| bytes.map(|bytes| bytes.0.to_vec()));
        assert_eq!(read(CredentialEntry::Sionyw), Ok(None));
        for entry in [CredentialEntry::Account, CredentialEntry::Sionyw] {
            entry_slot(root.path(), entry).write(&SecretBytes(zeroize::Zeroizing::new(b"synthetic".to_vec()))).unwrap();
            assert_eq!(read(entry), Ok(Some(b"synthetic".to_vec())));
        }
        for sealed in std::fs::read_dir(root.path().join("account-credentials")).unwrap() {
            std::fs::write(sealed.unwrap().path(), b"not sealed by this device").unwrap();
        }
        assert!(read(CredentialEntry::Sionyw).is_err());
        assert_eq!(read(CredentialEntry::Account), Ok(None));
        for entry in [CredentialEntry::Account, CredentialEntry::Sionyw] {
            entry_slot(root.path(), entry).remove().unwrap();
            assert_eq!(read(entry), Ok(None));
        }
    }

    #[cfg(windows)]
    #[test]
    fn each_entry_is_stored_and_removed_on_its_own() {
        let root = tempfile::tempdir().unwrap();
        let account = entry_slot(root.path(), CredentialEntry::Account);
        let sionyw = entry_slot(root.path(), CredentialEntry::Sionyw);
        account.write(&SecretBytes(zeroize::Zeroizing::new(b"account-record".to_vec()))).unwrap();
        sionyw.write(&SecretBytes(zeroize::Zeroizing::new(b"sionyw-login".to_vec()))).unwrap();
        assert_eq!(account.read().unwrap().0.as_slice(), b"account-record");
        assert_eq!(sionyw.read().unwrap().0.as_slice(), b"sionyw-login");
        sionyw.remove().unwrap();
        assert!(sionyw.read().is_none());
        assert_eq!(account.read().unwrap().0.as_slice(), b"account-record");
        account.remove().unwrap();
    }
}

#[tauri::command(async)]
pub(crate) fn account_credential_write(
    app: AppHandle,
    credential: Value,
    entry: Option<CredentialEntry>,
) -> Result<(), String> {
    crate::native_log::logged_without_detail("account_credential_write", (|| {
        let serialized =
            serde_json::to_vec(&credential).map_err(|_| "account credential is invalid".to_owned())?;
        slot(&app, entry)?
            .write(&SecretBytes(zeroize::Zeroizing::new(serialized)))
            .map_err(|error| format!("account credential could not be stored: {error}"))
    })())
}

#[tauri::command(async)]
pub(crate) fn account_credential_clear(app: AppHandle, entry: Option<CredentialEntry>) -> Result<(), String> {
    crate::native_log::logged_without_detail("account_credential_clear", (|| {
        slot(&app, entry)?
            .remove()
            .map_err(|error| format!("account credential could not be removed: {error}"))
    })())
}
