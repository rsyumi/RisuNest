//! Releases the asset owner heads that no longer describe their owner. A head names the manifest
//! of the assets its owner listed when it was stored, and only the device that stored it has it,
//! so a received change to the owner carries no head of its own.

use super::commit::{self, OwnerScope, ReplacementOwnerTuple};
use super::{active_generation, archive, content_change_index, current_revision, AssetOwnerLocator, PersistentStore, StoreResult};
use crate::asset_repository::{owner_manifest_codec::decode_owner_manifest, PayloadCas};
use risunest_sync_wire::unit::UnitKey;
use rusqlite::{params, Connection, OptionalExtension, Transaction, TransactionBehavior};
use std::collections::BTreeSet;
use std::path::Path;

/// Holds the owners whose heads the last check could not judge. Without it the next open checks
/// every head.
pub(super) const META_KEY: &str = "unjudgedOwnerHeads";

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

/// Owners by their stored kind and locator.
type OwnerNames = BTreeSet<(String, String)>;

struct StoredHead {
    owner: AssetOwnerLocator,
    present: bool,
    manifest_hash: Option<String>,
    entry_count: i64,
}

enum Verdict {
    Holds,
    Stale,
    /// The manifest is missing or damaged, or the owner cannot be read.
    Unjudged,
}

impl StoredHead {
    fn judge(&self, listed: Listed, cas: &PayloadCas) -> Verdict {
        let entries = match listed {
            None => return Verdict::Stale,
            Some(ReplacementOwnerTuple::Absent) if self.present => return Verdict::Stale,
            Some(ReplacementOwnerTuple::Absent) => return Verdict::Holds,
            Some(ReplacementOwnerTuple::Present(entries)) => entries,
        };
        if !self.present || usize::try_from(self.entry_count) != Ok(entries.len()) {
            return Verdict::Stale;
        }
        let Some(manifest) = self.manifest_hash.as_deref().and_then(|hash| {
            let bytes = cas.read_object(hash).ok().flatten()?;
            if risunest_sync_wire::hash(&bytes) != hash {
                return None;
            }
            decode_owner_manifest(&bytes).ok()
        }) else {
            return Verdict::Unjudged;
        };
        let character = matches!(self.owner, AssetOwnerLocator::CharacterAdditionalAssets { .. });
        let holds = manifest.len() == entries.len()
            && manifest.iter().zip(&entries).all(|(stored, entry)| {
                entry.as_array().is_some_and(|entry| {
                    (entry.len() == 3 || entry.len() > 3 && !character)
                        && entry.iter().zip(&stored.tuple).all(|(value, stored)| value.as_str() == Some(stored.as_str()))
                })
            });
        if holds { Verdict::Holds } else { Verdict::Stale }
    }
}

#[derive(Default)]
struct Checked {
    stale: Vec<AssetOwnerLocator>,
    unjudged: OwnerNames,
}

/// Checks the heads of `generation`, or those of the owners in `only`, against what their owners
/// list now. Every root owner is read at once.
fn check(tx: &Transaction<'_>, cas: &PayloadCas, generation: &str, only: Option<&OwnerNames>) -> StoreResult<Checked> {
    let mut statement = tx.prepare(
        "SELECT owner_kind, owner_locator, present, manifest_hash, entry_count FROM asset_owner_heads
         WHERE generation=?1 ORDER BY owner_kind, owner_locator",
    )?;
    let mut rows = statement.query([generation])?;
    let mut heads = Vec::new();
    let mut scope = OwnerScope::new();
    while let Some(row) = rows.next()? {
        let name = (row.get(0)?, row.get(1)?);
        if only.is_some_and(|only| !only.contains(&name)) {
            continue;
        }
        let Ok(owner) = AssetOwnerLocator::from_storage(&name.0, &name.1) else {
            continue;
        };
        commit::name_owner(&mut scope, &owner);
        heads.push((name, StoredHead { owner, present: row.get(2)?, manifest_hash: row.get(3)?, entry_count: row.get(4)? }));
    }
    let mut checked = Checked::default();
    if heads.is_empty() {
        return Ok(checked);
    }
    let root = commit::stored_owner_records(tx, generation, &scope)?;
    for (name, head) in heads {
        // Restoring the character checks its head.
        if is_archived(tx, generation, &head.owner)? {
            continue;
        }
        let verdict = match commit::replacement_owner_tuple(tx, generation, &root, &head.owner) {
            Ok(listed) => head.judge(listed, cas),
            Err(_) => Verdict::Unjudged,
        };
        match verdict {
            Verdict::Holds => {}
            Verdict::Stale => checked.stale.push(head.owner),
            Verdict::Unjudged => {
                checked.unjudged.insert(name);
            }
        }
    }
    Ok(checked)
}

/// Releases the stale heads of a library no one has open, such as a snapshot being restored.
pub(super) fn release_stale(tx: &Transaction<'_>, repository_root: &Path, generation: &str) -> StoreResult<()> {
    for owner in check(tx, &PayloadCas::new(repository_root)?, generation, None)?.stale {
        release(tx, generation, &owner)?;
    }
    Ok(())
}

/// Releases the head of a character just restored from its archive when it is stale. An archive
/// can hold assets that changed before an earlier build made it.
pub(super) fn release_restored(tx: &Transaction<'_>, cas: &PayloadCas, generation: &str, character_id: &str) -> StoreResult<()> {
    let owner = AssetOwnerLocator::CharacterAdditionalAssets { character_id: character_id.to_owned() };
    let (kind, locator) = owner.storage_identity();
    let checked = check(tx, cas, generation, Some(&OwnerNames::from([(kind.to_owned(), locator)])))?;
    for owner in &checked.stale {
        release(tx, generation, owner)?;
    }
    if !checked.unjudged.is_empty() {
        check_all_at_next_open(tx)?;
    }
    Ok(())
}

pub(super) fn check_all_at_next_open(tx: &Transaction<'_>) -> StoreResult<()> {
    tx.execute("DELETE FROM meta WHERE key=?1", [META_KEY])?;
    Ok(())
}

impl PersistentStore {
    /// Earlier builds kept the head of an owner that a received unit removed or changed.
    /// Releases what they left. Later opens check only the heads that could not be judged.
    pub(super) fn release_stale_owner_heads(&mut self) -> StoreResult<()> {
        let unjudged: Option<OwnerNames> = self.connection
            .query_row("SELECT value FROM meta WHERE key=?1", [META_KEY], |row| row.get::<_, String>(0))
            .optional()?
            .and_then(|value| serde_json::from_str(&value).ok());
        // Most opens find nothing left to check, so they take no write lock.
        if unjudged.as_ref().is_some_and(OwnerNames::is_empty) {
            return Ok(());
        }
        let cas = PayloadCas::new(&self.repository_root)?;
        let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let generation = active_generation(&tx)?;
        let checked = check(&tx, &cas, &generation, unjudged.as_ref())?;
        if !checked.stale.is_empty() {
            let revision = current_revision(&tx)? + 1;
            content_change_index::begin_mutation(&tx, &generation, revision, "server")?;
            for owner in &checked.stale {
                release(&tx, &generation, owner)?;
            }
            content_change_index::finish_mutation(&tx)?;
            commit::set_active(&tx, revision, &generation)?;
        }
        if unjudged.as_ref() != Some(&checked.unjudged) {
            tx.execute(
                "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                params![META_KEY, serde_json::to_string(&checked.unjudged)?],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}
