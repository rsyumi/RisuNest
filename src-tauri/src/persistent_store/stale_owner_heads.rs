//! Releases the asset owner heads that no longer describe their owner. A head names the manifest
//! of the assets its owner listed when it was stored, and only the device that stored it has it,
//! so a received change to the owner carries no head of its own.

use super::commit::{self, OwnerScope, ReplacementOwnerTuple};
use super::{active_generation, archive, content_change_index, current_revision, AssetOwnerLocator, PersistentStore, StoreResult};
use crate::asset_repository::{owner_manifest_codec::decode_owner_manifest, PayloadCas};
use risunest_sync_wire::unit::UnitKey;
use rusqlite::{params, Connection, Transaction, TransactionBehavior};
use std::path::Path;

const META_KEY: &str = "staleOwnerHeadsReleased";

/// The assets an owner lists now, or `None` when it is gone, lists no array or cannot be read.
type Listed = Option<ReplacementOwnerTuple>;

/// The owners with a stored head that one received change can affect, with the assets they
/// listed before it.
pub(super) struct AffectedOwners(Vec<(AssetOwnerLocator, Listed)>);

impl AffectedOwners {
    /// Reads nothing for a unit that names no asset owner, such as every device unit.
    pub(super) fn of_unit(tx: &Transaction<'_>, generation: &str, key: &UnitKey) -> StoreResult<Self> {
        let parts = key.components();
        match parts.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
            ["character", id, "additionalAssets"] | ["exists", "character", id] | ["archive", id] => {
                return Self::of_character(tx, generation, id);
            }
            _ => {}
        }
        let Some((field, id, _)) = commit::owner_unit(&parts) else {
            return Ok(Self(Vec::new()));
        };
        let kind = if field == "modules" { "root-module-assets" } else { "persona-embedded-module-assets" };
        let mut statement = tx.prepare_cached(
            "SELECT owner_locator FROM asset_owner_heads WHERE generation=?1 AND owner_kind=?2",
        )?;
        let locators = statement
            .query_map(params![generation, kind], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        let owners = locators
            .iter()
            .filter_map(|locator| AssetOwnerLocator::from_storage(kind, locator).ok())
            .filter(|owner| match owner {
                AssetOwnerLocator::RootModuleAssets { module_id: owner }
                | AssetOwnerLocator::PersonaEmbeddedModuleAssets { persona_id: owner, .. } => id.is_none_or(|id| id == owner),
                AssetOwnerLocator::CharacterAdditionalAssets { .. } => false,
            });
        Ok(Self::read(tx, generation, owners))
    }

    pub(super) fn of_character(tx: &Transaction<'_>, generation: &str, character_id: &str) -> StoreResult<Self> {
        let stored = tx
            .prepare_cached(
                "SELECT 1 FROM asset_owner_heads
                 WHERE generation=?1 AND owner_kind='character-additional-assets' AND owner_locator=?2",
            )?
            .exists(params![generation, character_id])?;
        let owner = stored.then(|| AssetOwnerLocator::CharacterAdditionalAssets { character_id: character_id.to_owned() });
        Ok(Self::read(tx, generation, owner))
    }

    fn read(tx: &Transaction<'_>, generation: &str, owners: impl IntoIterator<Item = AssetOwnerLocator>) -> Self {
        Self(owners.into_iter().map(|owner| {
            let listed = listed(tx, generation, &owner);
            (owner, listed)
        }).collect())
    }

    /// Releases the head of every owner whose assets differ once the change is applied.
    pub(super) fn release_changed(self, tx: &Transaction<'_>, generation: &str) -> StoreResult<()> {
        for (owner, before) in self.0 {
            // The assets of an archived character are listed in its archive.
            if is_archived(tx, generation, &owner)? {
                continue;
            }
            if before.is_none() || before != listed(tx, generation, &owner) {
                release(tx, generation, &owner)?;
            }
        }
        Ok(())
    }
}

fn is_archived(connection: &Connection, generation: &str, owner: &AssetOwnerLocator) -> StoreResult<bool> {
    match owner {
        AssetOwnerLocator::CharacterAdditionalAssets { character_id } => archive::is_archived(connection, generation, character_id),
        _ => Ok(false),
    }
}

/// An archived character lists nothing here, so its head is released when an archive is dropped
/// without a restore.
fn listed(connection: &Connection, generation: &str, owner: &AssetOwnerLocator) -> Listed {
    if is_archived(connection, generation, owner).ok()? {
        return None;
    }
    let mut scope = OwnerScope::new();
    commit::name_owner(&mut scope, owner);
    let root = commit::stored_owner_records(connection, generation, &scope).ok()?;
    commit::replacement_owner_tuple(connection, generation, &root, owner).ok()?
}

fn release(tx: &Transaction<'_>, generation: &str, owner: &AssetOwnerLocator) -> StoreResult<()> {
    let (kind, locator) = owner.storage_identity();
    tx.execute(
        "DELETE FROM asset_owner_heads WHERE generation=?1 AND owner_kind=?2 AND owner_locator=?3",
        params![generation, kind, locator],
    )?;
    Ok(())
}

struct StoredHead {
    owner: AssetOwnerLocator,
    present: bool,
    manifest_hash: Option<String>,
    entry_count: i64,
}

impl StoredHead {
    /// Whether the head can still describe `listed`. A manifest that is not on this device
    /// proves nothing, so its head stays.
    fn describes(&self, listed: Listed, cas: &PayloadCas) -> bool {
        let entries = match listed {
            None => return false,
            Some(ReplacementOwnerTuple::Absent) => return !self.present,
            Some(ReplacementOwnerTuple::Present(entries)) => entries,
        };
        if !self.present || usize::try_from(self.entry_count) != Ok(entries.len()) {
            return false;
        }
        let Some(manifest) = self.manifest_hash.as_deref()
            .and_then(|hash| cas.read_object(hash).ok().flatten())
            .and_then(|bytes| decode_owner_manifest(&bytes).ok())
        else {
            return true;
        };
        let character = matches!(self.owner, AssetOwnerLocator::CharacterAdditionalAssets { .. });
        manifest.len() == entries.len()
            && manifest.iter().zip(&entries).all(|(stored, entry)| {
                entry.as_array().is_some_and(|entry| {
                    (entry.len() == 3 || entry.len() > 3 && !character)
                        && entry.iter().zip(&stored.tuple).all(|(value, stored)| value.as_str() == Some(stored.as_str()))
                })
            })
    }
}

/// The heads of `generation` that their owner no longer matches. Every root owner is read at once.
fn stale(tx: &Transaction<'_>, repository_root: &Path, generation: &str) -> StoreResult<Vec<AssetOwnerLocator>> {
    let mut statement = tx.prepare(
        "SELECT owner_kind, owner_locator, present, manifest_hash, entry_count FROM asset_owner_heads
         WHERE generation=?1 ORDER BY owner_kind, owner_locator",
    )?;
    let mut rows = statement.query([generation])?;
    let mut heads = Vec::new();
    let mut scope = OwnerScope::new();
    while let Some(row) = rows.next()? {
        let Ok(owner) = AssetOwnerLocator::from_storage(&row.get::<_, String>(0)?, &row.get::<_, String>(1)?) else {
            continue;
        };
        commit::name_owner(&mut scope, &owner);
        heads.push(StoredHead { owner, present: row.get(2)?, manifest_hash: row.get(3)?, entry_count: row.get(4)? });
    }
    if heads.is_empty() {
        return Ok(Vec::new());
    }
    let cas = PayloadCas::new(repository_root)?;
    let root = commit::stored_owner_records(tx, generation, &scope)?;
    let mut stale = Vec::new();
    for head in heads {
        if is_archived(tx, generation, &head.owner)? {
            continue;
        }
        // An owner that cannot be read proves nothing either.
        let Ok(listed) = commit::replacement_owner_tuple(tx, generation, &root, &head.owner) else {
            continue;
        };
        if !head.describes(listed, &cas) {
            stale.push(head.owner);
        }
    }
    Ok(stale)
}

/// Releases the stale heads of a library no one has open, such as a snapshot being restored.
pub(super) fn release_stale(tx: &Transaction<'_>, repository_root: &Path, generation: &str) -> StoreResult<()> {
    for owner in stale(tx, repository_root, generation)? {
        release(tx, generation, &owner)?;
    }
    Ok(())
}

impl PersistentStore {
    /// Earlier builds kept the head of an owner that a received unit removed or changed.
    /// Releases what they left, once.
    pub(super) fn release_stale_owner_heads(&mut self) -> StoreResult<()> {
        // Most opens find the record, so they take no write lock.
        if self.connection.prepare("SELECT 1 FROM meta WHERE key=?1")?.exists([META_KEY])? {
            return Ok(());
        }
        let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let generation = active_generation(&tx)?;
        let owners = stale(&tx, &self.repository_root, &generation)?;
        if !owners.is_empty() {
            let revision = current_revision(&tx)? + 1;
            content_change_index::begin_mutation(&tx, &generation, revision, "server")?;
            for owner in &owners {
                release(&tx, &generation, owner)?;
            }
            content_change_index::finish_mutation(&tx)?;
            commit::set_active(&tx, revision, &generation)?;
        }
        tx.execute("INSERT OR IGNORE INTO meta(key,value) VALUES(?1,'true')", [META_KEY])?;
        tx.commit()?;
        Ok(())
    }
}
