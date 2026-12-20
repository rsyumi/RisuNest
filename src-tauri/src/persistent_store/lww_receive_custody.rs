use super::{error, wire, Change, PersistentStore, StageReceive, StoreResult};
use crate::asset_repository::PayloadCas;
use crate::persistent_store::value_parts::dependencies_are_controls;
use crate::server_sync::SyncError;
use risunest_sync_wire::{descriptor::try_visit_reference_tree, unit::UnitValue};
use rusqlite::OptionalExtension;

impl Change {
    pub(super) fn has_body_references(&self) -> bool {
        match &self.value {
            UnitValue::Inline { .. } => matches!(self.key.components()[0].as_str(), "asset" | "inlay"),
            UnitValue::Object { descriptor, .. } => !dependencies_are_controls(&self.key, descriptor)
                && (!descriptor.dependencies.is_empty() || descriptor.dependency_root.is_some() || descriptor.relation_root.is_some()),
            UnitValue::Deleted => false,
        }
    }
}

impl PersistentStore {
    /// A deferred drain or another receive may project staged rows from a previous session.
    /// Only the page's own server receive can renew custody for media still held remotely.
    pub(super) fn server_page_awaiting_custody(&self, own: Option<&str>) -> StoreResult<Option<String>> {
        // The server log hands out the next page only after settlement. Every older page
        // of this stream was applied, even when a deferred row still keeps its receipt.
        let body: Option<String> = self.device_store()?.connection().query_row(
            "SELECT body FROM lww_receive WHERE applied=0 AND request_id IS NOT ?1 AND rowid=(
                SELECT rowid FROM lww_receive WHERE kind='server' AND writer_id='' ORDER BY rowid DESC LIMIT 1
             )", [own], |row| row.get(0),
        ).optional()?;
        if let Some(body) = body {
            let page: StageReceive = serde_json::from_str(&body)?;
            let cas = PayloadCas::new(self.repository_root())?;
            for change in &page.changes {
                if !self.server_change_media_is_local(&cas, change)? { return Ok(Some(page.header.request_id)); }
            }
        }
        Ok(None)
    }

    fn server_change_media_is_local(&self, cas: &PayloadCas, change: &Change) -> StoreResult<bool> {
        let parts = change.key.components();
        let kind = parts[0].as_str();
        match &change.value {
            UnitValue::Inline { .. } if matches!(kind, "asset" | "inlay") => {
                let Some((_, alias)) = wire(change.value.validated_inline())? else { return Ok(true); };
                match alias.get("objectHash").and_then(|value| value.as_str()) {
                    Some(hash) => Ok(cas.stat_object(hash)?.is_some()),
                    None => Ok(true),
                }
            }
            UnitValue::Object { descriptor, .. } if !dependencies_are_controls(&change.key, descriptor) => {
                // A local archive transition snapshots this device's character and keeps
                // the sender's shared image references alongside that local archive.
                if kind == "archive" && self.incoming_archive_transition(change)?.is_some() {
                    let archive = super::projection::archive_metadata(&self.connection, &change.value)?;
                    for page in archive.shared_asset_hashes.chunks(1024) {
                        if cas.stat_objects(page.iter().map(String::as_str))?.contains(&None) {
                            return Ok(false);
                        }
                    }
                    return Ok(true);
                }
                if kind != "archive" && !super::lww_known_unit_key(&change.key)
                    && cas.stat_object(&descriptor.object_hash)?.is_none() {
                    return Ok(false);
                }
                for page in descriptor.dependencies.chunks(1024) {
                    if cas.stat_objects(page.iter().map(String::as_str))?.contains(&None) {
                        return Ok(false);
                    }
                }
                for (root, relations) in [(&descriptor.dependency_root, false), (&descriptor.relation_root, true)] {
                    if let Some(root) = root {
                        if !self.server_tree_media_is_local(cas, root, relations)? { return Ok(false); }
                    }
                }
                Ok(true)
            }
            _ => Ok(true),
        }
    }

    fn server_tree_media_is_local(&self, cas: &PayloadCas, root: &str, relations: bool) -> StoreResult<bool> {
        let mut batch = Vec::new();
        let result = try_visit_reference_tree(root, relations, |hash| {
            self.lww_object_body(hash)?.ok_or_else(|| SyncError::new("receive-needs-custody", 409))
        }, |hash, control| {
            if !control && !relations {
                batch.push(hash.to_owned());
                if batch.len() == 1024 {
                    if cas.stat_objects(batch.iter().map(String::as_str))?.contains(&None) {
                        return Err(SyncError::new("receive-needs-custody", 409));
                    }
                    batch.clear();
                }
            }
            Ok(())
        });
        match result {
            Err(failure) if failure.code == "receive-needs-custody" => Ok(false),
            Err(failure) => Err(error(failure.code)),
            Ok(()) => Ok(!cas.stat_objects(batch.iter().map(String::as_str))?.contains(&None)),
        }
    }
}
