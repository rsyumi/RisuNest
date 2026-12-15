use super::super::{credentials::StoredConfig, previous_storage::PreviousStorage};
use super::*;
use risunest_sync_wire::descriptor::try_visit_reference_tree;

/// The first transfer group fits in memory. Only pages that reach a full
/// group open a private scratch index, which outlives that group's buffers.
struct PageTargets<'a> {
    cache_root: &'a Path,
    group_limit: usize,
    pending: BTreeSet<String>,
    index: Option<(Connection, tempfile::TempDir)>,
}

impl<'a> PageTargets<'a> {
    fn new(cache_root: &'a Path, group_limit: usize) -> Self {
        Self {
            cache_root,
            group_limit,
            pending: BTreeSet::new(),
            index: None,
        }
    }

    fn add(
        &mut self,
        hash: &str,
        upload: &mut impl FnMut(&[String]) -> Result<BTreeMap<String, u64>>,
    ) -> Result<()> {
        if let Some((db, _)) = &self.index {
            if db
                .prepare_cached("INSERT OR IGNORE INTO seen VALUES (?1)")?
                .execute([hash])?
                == 0
            {
                return Ok(());
            }
        }
        self.pending.insert(hash.to_owned());
        if self.pending.len() == self.group_limit {
            if self.index.is_none() {
                let directory = tempfile::Builder::new()
                    .prefix("publication-")
                    .tempdir_in(self.cache_root)?;
                let db = crate::sqlite_open::open(directory.path().join("index.sqlite"))?;
                // All rows belong to this attempt and can be discarded on failure.
                db.execute_batch(
                    "PRAGMA journal_mode=OFF; PRAGMA cache_size=-1024;
                    CREATE TABLE seen(hash TEXT PRIMARY KEY) WITHOUT ROWID;
                    CREATE TABLE held(hash TEXT PRIMARY KEY, size INTEGER NOT NULL) WITHOUT ROWID;
                    BEGIN",
                )?;
                {
                    let mut insert = db.prepare_cached("INSERT OR IGNORE INTO seen VALUES (?1)")?;
                    for hash in &self.pending {
                        insert.execute([hash])?;
                    }
                }
                self.index = Some((db, directory));
            }
            let held = upload(&self.take_pending())?;
            self.record_held(held)?;
        }
        Ok(())
    }

    fn take_pending(&mut self) -> Vec<String> {
        std::mem::take(&mut self.pending).into_iter().collect()
    }

    fn record_held(&self, held: BTreeMap<String, u64>) -> Result<()> {
        if held.is_empty() {
            return Ok(());
        }
        let (db, _) = self.index.as_ref().expect("a full group opened the index");
        let mut insert = db.prepare_cached("INSERT INTO held VALUES (?1, ?2)")?;
        for (hash, size) in held {
            let size =
                i64::try_from(size).map_err(|_| SyncError::new("invalid-retention-size", 409))?;
            insert.execute(params![hash, size])?;
        }
        Ok(())
    }

    fn finish(
        mut self,
        mut upload: impl FnMut(&[String]) -> Result<BTreeMap<String, u64>>,
        mut retain: impl FnMut(Vec<(String, u64)>) -> Result<()>,
    ) -> Result<()> {
        let held = if self.pending.is_empty() {
            BTreeMap::new()
        } else {
            upload(&self.take_pending())?
        };
        let Some((db, _)) = &self.index else {
            return retain(held.into_iter().collect());
        };
        self.record_held(held)?;
        let mut query = db.prepare("SELECT hash, size FROM held ORDER BY hash")?;
        let mut rows = query.query([])?;
        let mut group = Vec::new();
        while let Some(row) = rows.next()? {
            let size = u64::try_from(row.get::<_, i64>(1)?)
                .map_err(|_| SyncError::new("invalid-retention-size", 409))?;
            group.push((row.get(0)?, size));
            if group.len() == self.group_limit {
                retain(std::mem::take(&mut group))?;
            }
        }
        if !group.is_empty() {
            retain(group)?;
        }
        Ok(())
    }
}

impl LwwClient {
    pub(super) fn upload_page_objects(
        &self,
        store: &PersistentStore,
        header: &Header,
        entries: &[OutboxEntry],
        cache: &Cache,
        config: &StoredConfig,
        group_limit: usize,
    ) -> Result<()> {
        let check = || { self.check()?; super::check_sync_active(store) };
        let previous =
            PreviousStorage::new(store.repository_root(), &check, self.cancelled.clone());
        let transfer = Transfer::new(&self.client, cache)?
            .with_check(&check)
            .with_held(&previous);
        // Any earlier entry may refer to the serialized descriptor of a later
        // entry, and delta hints must be ready even if a target has two roles.
        let mut prepared = Some(cache.begin_batch()?);
        let mut hints = BTreeMap::new();
        for entry in entries {
            self.check()?;
            if let UnitValue::Object {
                descriptor_hash,
                descriptor,
            } = &entry.value
            {
                #[cfg(test)]
                observe_descriptor_purposes(&entry.key, descriptor_hash, descriptor);
                if cache.put(&canonical::encode(descriptor)?)? != *descriptor_hash {
                    return Err(SyncError::new("descriptor-integrity", 409));
                }
                if large_unit(&entry.key) {
                    let target = &descriptor.object_hash;
                    let bases =
                        delta_bases(store, cache, &entry.key, target, header.binding_authority)?;
                    if !bases.is_empty() {
                        hints.insert(target.clone(), bases);
                    }
                }
            }
        }

        let mut upload = |hashes: &[String]| -> Result<BTreeMap<String, u64>> {
            for hash in hashes {
                self.check()?;
                if cache.stat_object(hash)?.is_none()
                    && !store.lww_copy_large_object_to_cas(
                        hash,
                        &cache.cas,
                        super::super::cache::SMALL_OBJECT_BYTES,
                    )?
                {
                    if let Some(body) = store.lww_object_body(hash)? {
                        if cache.put(&body)? != *hash {
                            return Err(SyncError::new("descriptor-integrity", 409));
                        }
                    } else {
                        previous.observe(store, hash)?;
                    }
                }
            }
            prepared
                .take()
                .expect("active preparation group")
                .commit()?;
            transfer.upload_with_hints(hashes, &[], false, &hints)?;
            prepared = Some(cache.begin_batch()?);
            Ok(previous.take_group())
        };
        let mut targets = PageTargets::new(cache.cas.repository_root(), group_limit);
        let mut visited_roots = BTreeSet::new();
        for entry in entries {
            self.check()?;
            if let UnitValue::Object {
                descriptor_hash,
                descriptor,
            } = &entry.value
            {
                targets.add(descriptor_hash, &mut upload)?;
                targets.add(&descriptor.object_hash, &mut upload)?;
                for hash in &descriptor.dependencies {
                    targets.add(hash, &mut upload)?;
                }
                for (root, relations) in [
                    (&descriptor.dependency_root, false),
                    (&descriptor.relation_root, true),
                ] {
                    let Some(root) = root else { continue };
                    if !visited_roots.insert((root, relations)) {
                        continue;
                    }
                    // A body can also be a tree node. Its transfer identity
                    // cannot tell us whether its children have been visited.
                    try_visit_reference_tree(
                        root,
                        relations,
                        |hash| -> Result<_> {
                            self.check()?;
                            if cache.stat_object(hash)?.is_some() {
                                return cache.read(hash, MAX_METADATA_BYTES);
                            }
                            let mut blob = store
                                .lww_native_object(hash)?
                                .ok_or_else(|| SyncError::new("cached-object-missing", 409))?;
                            if blob.len() > MAX_METADATA_BYTES {
                                return Err(SyncError::new("metadata-too-large", 413));
                            }
                            use std::io::Read;
                            let mut body = Vec::with_capacity(blob.len());
                            blob.read_to_end(&mut body)?;
                            if cache.put(&body)? != hash {
                                return Err(SyncError::new("descriptor-integrity", 409));
                            }
                            Ok(body)
                        },
                        |value, page| {
                            if page || !relations {
                                #[cfg(test)]
                                if page {
                                    crate::asset_repository::body_io::register_object_purpose(
                                        value,
                                        crate::asset_repository::body_io::BodyPurpose::Control,
                                    );
                                } else {
                                    observe_dependency_purposes(&entry.key, &[value.to_owned()]);
                                }
                                targets.add(value, &mut upload)?;
                            }
                            Ok(())
                        },
                    )?;
                }
            } else if matches!(entry.key.components()[0].as_str(), "asset" | "inlay") {
                if let UnitValue::Inline { bytes } = &entry.value {
                    use base64::Engine;
                    let value: serde_json::Value = serde_json::from_slice(
                        &base64::engine::general_purpose::URL_SAFE_NO_PAD
                            .decode(bytes)
                            .map_err(|_| SyncError::new("invalid-alias", 409))?,
                    )
                    .map_err(|_| SyncError::new("invalid-alias", 409))?;
                    if let Some(hash) = value.get("objectHash").and_then(|v| v.as_str()) {
                        risunest_sync_wire::validate_hash(hash)?;
                        #[cfg(test)]
                        crate::asset_repository::body_io::register_object_purpose(
                            hash,
                            crate::asset_repository::body_io::BodyPurpose::Asset,
                        );
                        targets.add(hash, &mut upload)?;
                    }
                }
            }
        }
        targets.finish(upload, |group| previous.retain(&self.client, config, group))?;
        prepared.expect("final preparation group").commit()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::server_sync::lww_tests::{header, local, save, LocalServerFixture};
    use risunest_sync_wire::descriptor::{RecordDescriptor, ReferencePage};

    #[test]
    fn a_page_used_as_a_body_still_publishes_its_children_and_checks_each_tree_role() {
        for count in [4, 8] {
            let server = LocalServerFixture::new();
            let (root, mut store) = local();
            save(&mut store, &["root", "language"], serde_json::json!("en"));
            let client = server.client(&store);
            let header = header(&store);
            let mut entry = store
                .lww_read_outbox(header.binding_authority, 1)
                .unwrap()
                .entries
                .pop()
                .unwrap();
            let cache = Cache::open(&root.path().join("upload")).unwrap();
            let mut children = BTreeMap::new();
            for n in 0..count {
                let bytes = vec![n; 32];
                children.insert(cache.put(&bytes).unwrap(), bytes);
            }
            let leaf = canonical::encode(&ReferencePage::Objects {
                hashes: children.keys().cloned().collect(),
            })
            .unwrap();
            let leaf_hash = cache.put(&leaf).unwrap();
            let mut descriptor = RecordDescriptor::content(leaf_hash.clone());
            descriptor.dependency_root = Some(leaf_hash.clone());
            entry.value = UnitValue::object(descriptor.clone()).unwrap();
            let config = store.server_stored_config().unwrap().unwrap();
            client
                .upload_page_objects(&store, &header, &[entry.clone()], &cache, &config, 2)
                .unwrap();
            for (hash, bytes) in children {
                assert_eq!(server.server.get_object(&hash).unwrap(), bytes);
            }
            assert_eq!(server.server.get_object(&leaf_hash).unwrap(), leaf);

            // The same digest in a different tree role needs its own validation.
            descriptor.relation_root = Some(leaf_hash);
            entry.value = UnitValue::object(descriptor).unwrap();
            let failure = client
                .upload_page_objects(&store, &header, &[entry], &cache, &config, 2)
                .unwrap_err();
            assert_eq!(failure.code, "reference-kind-mismatch");
        }
    }
}
