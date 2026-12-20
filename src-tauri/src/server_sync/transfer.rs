use super::{
    cache::Cache,
    client::{response_error, ServerClient},
    progress::Step,
    Result, SyncError,
};
use reqwest::Method;
use risunest_sync_wire::{
    canonical, delta,
    transfer::{self, Frame},
    Sequence, MAX_METADATA_BYTES,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use std::{
    collections::BTreeSet,
    io::{Read, Seek, SeekFrom},
};
// The upload side aims at the same reply target the download side plans
// against, so one constant describes both directions.
const FRAME_TARGET_BYTES: usize = transfer::PREFERRED_BATCH_BYTES;
const CHUNK: usize = transfer::UPLOAD_CHUNK_BYTES;
/// One regrouping round answers a reply the server filled. A second covers a
/// bin the peer still declined; past that the single-object path is the
/// correct outcome, and the constant is what stops a rebinning loop.
const REBIN_PASSES: usize = 2;
#[path = "transfer_upload.rs"]
mod upload_pipeline;
#[path = "transfer_references.rs"]
mod references;
#[cfg(test)]
#[path = "transfer_pending_tests.rs"]
mod pending_tests;

/// Resume metadata contains only content identities and server staging IDs.
/// Every resumed chunk lives in its verified transfer spool before its row is saved.
pub(crate) struct Transfer<'a> {
    pub client: &'a ServerClient,
    pub cache: &'a Cache,
    check: Option<&'a dyn Fn() -> Result<()>>,
    destination: Option<(&'a crate::asset_repository::PayloadCas, &'a Connection)>,
    db: Connection,
    frame_limit: std::cell::Cell<usize>,
    #[cfg(test)]
    frame_depth: usize,
    #[cfg(test)]
    pending_timeout: std::time::Duration,
    base_sizes: std::cell::RefCell<Option<(Vec<String>, Vec<(String, u64)>)>>,
    held: Option<&'a dyn HeldBodies>,
    hydration_frames: Option<&'a dyn Fn(transfer::VerifiedBody) -> Result<Option<transfer::VerifiedBody>>>,
}
/// Bodies this device does not hold that a server or external storage holds.
/// An upload asks the target first and fetches only what it lacks.
pub(crate) trait HeldBodies {
    fn size(&self, hash: &str) -> Option<u64>;
    /// Writes the verified body into `destination`; `Ok(false)` when no
    /// storage holds it.
    fn fetch(&self, hash: &str, size: u64, destination: &Cache) -> Result<bool>;
    fn scratch(&self) -> Result<tempfile::TempDir>;
}
pub(crate) struct UploadTarget {
    pub hash: String,
    pub bases: std::sync::Arc<[String]>,
    pub base_lease: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UploadProgress {
    upload_id: String,
    manifest: Manifest,
    chunk_bytes: Sequence,
    verified: Vec<Sequence>,
    next_after: Option<Sequence>,
    complete: bool,
    finishing: bool,
    failure: Option<String>,
    retryable_failure: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Manifest {
    hash: String,
    size: Sequence,
}
impl<'a> Transfer<'a> {
    pub fn download_record(
        &self,
        version: &risunest_sync_wire::RecordVersion,
        bases: &[String],
        base_version: &risunest_sync_wire::RecordVersion,
    ) -> Result<Vec<String>> {
        self.download_record_inner(version, bases, base_version, false)
    }
    pub fn download_record_metadata(
        &self,
        version: &risunest_sync_wire::RecordVersion,
        bases: &[String],
        base_version: &risunest_sync_wire::RecordVersion,
    ) -> Result<Vec<String>> {
        self.download_record_inner(version, bases, base_version, true)
    }
    /// Fetch a whole page's record and descriptor identities in one request.
    /// The per-record work that follows finds them cached and sends nothing,
    /// so a page costs its own requests rather than one request per record.
    pub(crate) fn prefetch_record_metadata(
        &self,
        records: &[(risunest_sync_wire::RecordVersion, Vec<String>)],
    ) -> Result<()> {
        let mut hashes = Vec::new();
        let mut hints = std::collections::BTreeMap::new();
        for (version, bases) in records {
            let risunest_sync_wire::RecordVersion::Live {
                object_hash,
                descriptor_hash: Some(descriptor_hash),
            } = version
            else {
                continue;
            };
            for digest in [object_hash, descriptor_hash] {
                // Records sharing an identity belong in the request once. The
                // first record's bases are kept; a base inventory is a delta
                // hint, not part of the identity being requested.
                if hints.insert(digest.clone(), bases.clone()).is_none() {
                    hashes.push(digest.clone());
                }
            }
        }
        if hashes.is_empty() {
            return Ok(());
        }
        self.download_with_hints(&hashes, &[], &hints)
    }
    /// Fetch the bodies a page's records declare, in the same batched shape.
    /// The set comes from each record's already cached descriptor, so no
    /// payload is retained for the page to collect it. A descriptor that does
    /// not read or validate here is left to the per-record path, which reports
    /// it; a prefetch never decides an outcome.
    pub(crate) fn prefetch_record_dependencies(
        &self,
        records: &[(risunest_sync_wire::RecordVersion, Vec<String>)],
    ) -> Result<()> {
        use risunest_sync_wire::descriptor::RecordDescriptor;
        self.ensure_active()?;
        let mut hashes = Vec::new();
        let mut hints = std::collections::BTreeMap::new();
        for (version, bases) in records {
            let risunest_sync_wire::RecordVersion::Live {
                descriptor_hash: Some(descriptor_hash),
                ..
            } = version
            else {
                continue;
            };
            let Ok(bytes) = self.cache.read(descriptor_hash, MAX_METADATA_BYTES) else {
                continue;
            };
            let Ok(descriptor) = canonical::decode::<RecordDescriptor>(&bytes, MAX_METADATA_BYTES)
            else {
                continue;
            };
            if descriptor.validate().is_err() {
                continue;
            }
            for digest in descriptor.dependencies {
                if hints.insert(digest.clone(), bases.clone()).is_none() {
                    hashes.push(digest);
                }
            }
        }
        if hashes.is_empty() {
            return Ok(());
        }
        self.download_with_hints(&hashes, &[], &hints)
    }
    fn download_record_inner(
        &self,
        version: &risunest_sync_wire::RecordVersion,
        bases: &[String],
        base_version: &risunest_sync_wire::RecordVersion,
        metadata_only: bool,
    ) -> Result<Vec<String>> {
        use risunest_sync_wire::descriptor::RecordDescriptor;
        let risunest_sync_wire::RecordVersion::Live {
            object_hash,
            descriptor_hash: Some(descriptor_hash),
        } = version
        else {
            return Err(SyncError::new("server-descriptor-required", 409));
        };
        self.download(&[object_hash.clone(), descriptor_hash.clone()], bases)?;
        let descriptor: RecordDescriptor = canonical::decode(
            &self.cache.read(descriptor_hash, MAX_METADATA_BYTES)?,
            MAX_METADATA_BYTES,
        )?;
        descriptor.validate()?;
        if descriptor.object_hash != *object_hash {
            return Err(SyncError::new("descriptor-record-mismatch", 409));
        }
        let previous = if let risunest_sync_wire::RecordVersion::Live {
            descriptor_hash: Some(hash),
            ..
        } = base_version
        {
            self.cache
                .read(hash, MAX_METADATA_BYTES)
                .ok()
                .and_then(|bytes| {
                    canonical::decode::<RecordDescriptor>(&bytes, MAX_METADATA_BYTES).ok()
                })
                .filter(|d| d.validate().is_ok())
        } else {
            None
        };
        let roots = [
            (
                descriptor.dependency_root,
                previous.as_ref().and_then(|d| d.dependency_root.clone()),
            ),
            (
                descriptor.relation_root,
                previous.and_then(|d| d.relation_root),
            ),
        ]
        .into_iter()
        .filter_map(|(root, base)| root.map(|root| (root, base.into_iter().collect())))
        .collect();
        let mut dependencies = self.download_reference_tree(roots)?;
        dependencies.extend(descriptor.dependencies);
        if metadata_only {
            let (payload, _) = self.cache.restore_with(version, |hash, limit| {
                self.download(&[hash.to_owned()], bases)?;
                self.cache.read(hash, limit)
            })?;
            use crate::logical_records::LogicalRecordEnvelope as Envelope;
            let local = match &payload.record {
                Envelope::Root { owner_heads, .. }
                | Envelope::Character { owner_heads, .. }
                | Envelope::ArchivedCharacter { owner_heads, .. } => owner_heads
                    .iter()
                    .filter_map(|h| h.manifest_hash.clone())
                    .collect(),
                Envelope::Cold { object_hash, .. } => object_hash.iter().cloned().collect(),
                _ => Vec::new(),
            };
            self.download(&local, bases)?;
        } else {
            self.download(&dependencies, bases)?;
        }
        self.cache.closure(version)
    }
    pub fn new(client: &'a ServerClient, cache: &'a Cache) -> Result<Self> {
        let db = crate::sqlite_open::open(cache.cas.repository_root().join("transfers.sqlite"))?;
        db.execute_batch("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS uploads(hash TEXT PRIMARY KEY,id TEXT NOT NULL,size TEXT NOT NULL); CREATE TABLE IF NOT EXISTS chunks(target TEXT NOT NULL,part INTEGER NOT NULL,hash TEXT NOT NULL,size INTEGER NOT NULL,PRIMARY KEY(target,part));")?;
        Ok(Self {
            client,
            cache,
            check: None,
            destination: None,
            db,
            frame_limit: std::cell::Cell::new(FRAME_TARGET_BYTES),
            #[cfg(test)]
            frame_depth: 2,
            #[cfg(test)]
            pending_timeout: std::time::Duration::from_secs(120),
            base_sizes: std::cell::RefCell::new(None),
            held: None,
            hydration_frames: None,
        })
    }
    pub(crate) fn with_held(mut self, held: &'a dyn HeldBodies) -> Self {
        self.held = Some(held);
        self
    }
    /// Job cancellation is borrowed by the coordinating thread. Chunk workers
    /// finish their bounded requests before the next batch is admitted.
    pub(crate) fn with_check(mut self, check: &'a dyn Fn() -> Result<()>) -> Self {
        self.check = Some(check);
        self
    }
    pub(super) fn with_hydration_frames(mut self, accept: &'a dyn Fn(transfer::VerifiedBody) -> Result<Option<transfer::VerifiedBody>>) -> Self {
        self.hydration_frames = Some(accept);
        self
    }
    #[cfg(test)]
    pub(crate) fn with_frame_depth(mut self, depth: usize) -> Self {
        assert!((1..=2).contains(&depth));
        self.frame_depth = depth;
        self
    }
    #[cfg(test)]
    pub(crate) fn frame_byte_limit(&self) -> usize {
        self.frame_limit.get()
    }
    #[cfg(test)]
    pub(crate) fn with_frame_byte_limit(self, bytes: usize) -> Self {
        assert!((64 * 1024..=FRAME_TARGET_BYTES).contains(&bytes));
        self.frame_limit.set(bytes);
        self
    }
    pub(crate) fn with_destination(
        mut self,
        cas: &'a crate::asset_repository::PayloadCas,
        db: &'a Connection,
    ) -> Self {
        self.destination = Some((cas, db));
        self
    }
    fn destination(&self, hash: &str, size: u64) -> Result<&crate::asset_repository::PayloadCas> {
        if let Some((cas, db)) = self.destination {
            let _guard = crate::asset_repository::coordinator::lock_repository_mutation()?;
            db.execute("INSERT INTO server_sync_objects VALUES(?1,?2,?3) ON CONFLICT(hash) DO UPDATE SET size=excluded.size", params![hash,size as i64,crate::asset_repository::object_physical_key(hash)])?;
            Ok(cas)
        } else {
            Ok(&self.cache.cas)
        }
    }
    fn store_download(&self, hash: &str, bytes: &[u8]) -> Result<()> {
        if self.destination.is_none() {
            // The derived cache owns where a body of this size belongs, and
            // collects the small ones so a page of them lands together.
            if self.cache.put(bytes)? != hash {
                return Err(SyncError::new("transfer-target-mismatch", 502));
            }
            return Ok(());
        }
        prepare_checked(
            self.destination(hash, bytes.len() as u64)?,
            &mut std::io::Cursor::new(bytes),
            hash,
            bytes.len() as u64,
            &|| self.ensure_active(),
        )
    }
    fn ensure_active(&self) -> Result<()> {
        self.client.ensure_active()?;
        if let Some(check) = self.check {
            check()?;
        }
        Ok(())
    }
    #[cfg(test)]
    pub fn upload(&self, hashes: &[String], base_candidates: &[String]) -> Result<()> {
        self.upload_with_leased_bases(hashes, base_candidates, false)
    }
    /// The caller may reuse a successfully renewed committed descriptor lease.
    /// It protects every candidate in that descriptor's verified closure.
    #[cfg(test)]
    pub fn upload_with_leased_bases(
        &self,
        hashes: &[String],
        base_candidates: &[String],
        base_lease: bool,
    ) -> Result<()> {
        self.upload_with_hints(
            hashes,
            base_candidates,
            base_lease,
            &std::collections::BTreeMap::new(),
        )
    }
    pub(crate) fn upload_with_hints(
        &self,
        hashes: &[String],
        base_candidates: &[String],
        base_lease: bool,
        hints: &std::collections::BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        let bases: std::sync::Arc<[String]> = base_candidates.into();
        let targets = hashes
            .iter()
            .map(|hash| UploadTarget {
                hash: hash.clone(),
                bases: hints
                    .get(hash)
                    .map(|values| std::sync::Arc::from(values.as_slice()))
                    .unwrap_or_else(|| bases.clone()),
                base_lease,
            })
            .collect::<Vec<_>>();
        self.upload_targets(&targets)
    }
    pub(crate) fn upload_targets(&self, targets: &[UploadTarget]) -> Result<()> {
        self.upload_with_sources(targets, |_| None, |_| Ok(()))
    }
    /// A local source can advertise a size without copying the body into
    /// the send cache. Only the missing local bodies need to be staged.
    pub(crate) fn upload_with_sources(
        &self,
        targets: &[UploadTarget],
        source_size: impl Fn(&str) -> Option<u64>,
        mut stage: impl FnMut(&[String]) -> Result<()>,
    ) -> Result<()> {
        for targets in targets.chunks(1024) {
            let page = targets
                .iter()
                .map(|target| target.hash.clone())
                .collect::<Vec<_>>();
            let contexts = targets
                .iter()
                .map(|target| (target.hash.as_str(), target))
                .collect::<std::collections::BTreeMap<_, _>>();
            self.ensure_active()?;
            let mut sizes = std::collections::BTreeMap::new();
            let mut elsewhere = BTreeSet::new();
            for hash in &page {
                if let Some(size) = source_size(hash) {
                    sizes.insert(hash.as_str(), size);
                    continue;
                }
                let size = match self.cache.stat_object(hash)? {
                    Some(size) => size,
                    None => {
                        elsewhere.insert(hash.as_str());
                        self.held
                            .and_then(|held| held.size(hash))
                            .ok_or_else(|| SyncError::new("cached-object-missing", 409))?
                    }
                };
                sizes.insert(hash.as_str(), size);
            }
            let lane = self.client.lane();
            lane.step(Step::Checking);
            let (present, missing) = self.upload_presence(&page, &sizes)?;
            let (fetched, local): (Vec<String>, Vec<String>) = missing
                .into_iter()
                .partition(|target| elsewhere.contains(target.as_str()));
            // Fetched bodies are planned by the transfer that uploads them.
            lane.plan_files(local.len(), local.iter().map(|target| sizes[target.as_str()]).sum());
            lane.step(Step::Uploading);
            let mut candidates = BTreeSet::new();
            for target in local
                .iter()
                .filter(|target| !contexts[target.as_str()].base_lease)
            {
                let base_candidates = contexts[target.as_str()].bases.as_ref();
                let size = sizes[target.as_str()];
                candidates.extend(if size > delta::MAX_TARGET_BYTES as u64 {
                    self.large_bases(target, size, base_candidates)?
                } else {
                    self.select_bases(target, Some(size), base_candidates)?
                });
            }
            let mut leased = present.clone();
            leased.extend(candidates);
            let bases_pinned = match self.pin(&leased) {
                Ok(()) => true,
                Err(e) if e.status == 404 => {
                    self.pin(&present)?;
                    false
                }
                Err(e) => return Err(e),
            };
            stage(&local)?;
            self.upload_local_frames(&local, &contexts, &sizes, bases_pinned)?;
            if let Some(held) = self.held.filter(|_| !fetched.is_empty()) {
                self.upload_fetched(held, &fetched, &sizes)?;
            }
        }
        self.ensure_active()
    }
    /// Fetches a bounded group of bodies at a time into a scratch cache and
    /// uploads it from there, so a body this device does not keep never
    /// enters its library.
    fn upload_fetched(
        &self,
        held: &dyn HeldBodies,
        targets: &[String],
        sizes: &std::collections::BTreeMap<&str, u64>,
    ) -> Result<()> {
        const GROUP_BYTES: u64 = 64 * 1024 * 1024;
        let mut remaining = targets.iter().peekable();
        while remaining.peek().is_some() {
            self.ensure_active()?;
            let scratch = held.scratch()?;
            let cache = Cache::open(scratch.path())?;
            let mut group = Vec::new();
            let mut bytes = 0u64;
            while let Some(target) = remaining.next_if(|target| {
                group.is_empty() || bytes.saturating_add(sizes[target.as_str()]) <= GROUP_BYTES
            }) {
                let size = sizes[target.as_str()];
                if !held.fetch(target, size, &cache)? {
                    return Err(SyncError::new("cached-object-missing", 409));
                }
                bytes = bytes.saturating_add(size);
                group.push(target.clone());
            }
            let transfer = Transfer::new(self.client, &cache)?;
            let transfer = match self.check {
                Some(check) => transfer.with_check(check),
                None => transfer,
            };
            transfer.upload_with_hints(&group, &[], false, &std::collections::BTreeMap::new())?;
        }
        Ok(())
    }
    pub fn pin(&self, hashes: &[String]) -> Result<()> {
        for page in hashes.chunks(1024) {
            self.ensure_active()?;
            let reply = self.client.request(
                Method::POST,
                "objects/pins",
                &[],
                Some(canonical::encode(&page)?),
                &[],
                MAX_METADATA_BYTES,
            )?;
            if reply.status != 204 {
                return Err(response_error(reply));
            }
            self.client.progress();
        }
        self.ensure_active()
    }
    fn select_bases(
        &self,
        target: &str,
        target_size: Option<u64>,
        candidates: &[String],
    ) -> Result<Vec<String>> {
        let mut result = Vec::new();
        let mut total = 0;
        // The minimum useful recipe saving is 64 bytes, so no base can help a
        // smaller full object. Avoid repeatedly opening unrelated metadata bases.
        if target_size.is_some_and(|size| size <= 64) {
            return Ok(Vec::new());
        }
        let mut ranked = Vec::new();
        for (candidate, size) in self.candidate_sizes(candidates)? {
            if size <= delta::MAX_TARGET_BYTES as u64 {
                ranked.push((candidate, size));
            }
        }
        ranked.sort_by_key(|(_, size)| {
            target_size
                .map(|target| target.abs_diff(*size))
                .unwrap_or(u64::MAX - *size)
        });
        for (candidate, size) in ranked {
            if candidate == target || result.contains(&candidate) {
                continue;
            }
            if size <= delta::MAX_TARGET_BYTES as u64
                && total + size <= delta::MAX_BASE_BYTES as u64
            {
                result.push(candidate);
                total += size;
                if result.len() == delta::MAX_BASES {
                    break;
                }
            }
        }
        Ok(result)
    }
    fn candidate_sizes(&self, candidates: &[String]) -> Result<Vec<(String, u64)>> {
        if let Some((keys, sizes)) = &*self.base_sizes.borrow() {
            if keys == candidates {
                return Ok(sizes.clone());
            }
        }
        let mut sizes = Vec::new();
        for candidate in candidates {
            if let Some(size) = self.cache.stat_object(candidate)? {
                sizes.push((candidate.clone(), size));
            }
        }
        // Only one record's immutable base inventory is retained. Missing entries
        // are not cached, since a subsequent download may make them available.
        if sizes.len() == candidates.len() {
            *self.base_sizes.borrow_mut() = Some((candidates.to_vec(), sizes.clone()));
        }
        Ok(sizes)
    }
    pub fn download(&self, hashes: &[String], base_candidates: &[String]) -> Result<()> {
        self.download_with_hints(hashes, base_candidates, &std::collections::BTreeMap::new())
    }
    /// One `objects/transfer` request. Frames the server answered in full are
    /// stored; the identities it declined are returned with the size it
    /// reported, so the caller can decide whether they still fit a reply.
    fn transfer_batch(
        &self,
        targets: &[String],
        base_candidates: &[String],
        hints: &std::collections::BTreeMap<String, Vec<String>>,
    ) -> Result<Vec<(String, u64)>> {
        let request = self.batch_request(targets, base_candidates, hints)?;
        let reply = Self::request_download_frames(self.client, request, transfer::MAX_BATCH_BYTES)?;
        self.store_download_frames(targets, reply)
    }

    fn batch_request(&self, targets: &[String], base_candidates: &[String], hints: &std::collections::BTreeMap<String, Vec<String>>) -> Result<Vec<u8>> {
        let mut requests = Vec::new();
        for target in targets {
            let candidates = hints.get(target).map_or(base_candidates, Vec::as_slice);
            requests.push(serde_json::json!({"target":target,"bases":self.select_bases(target,None,candidates)?}));
        }
        Ok(canonical::encode(&requests)?)
    }

    fn request_download_frames(client: &ServerClient, request: Vec<u8>, response_limit: usize) -> Result<super::client::Reply> {
        let reply = client.request(
            Method::POST,
            "objects/transfer",
            &[],
            Some(request),
            &[],
            response_limit,
        )?;
        if reply.status != 200 {
            return Err(response_error(reply));
        }
        Ok(reply)
    }

    fn store_download_frames(&self, targets: &[String], reply: super::client::Reply) -> Result<Vec<(String, u64)>> {
        // The encoded reply has no reader once its frames are owned, and
        // holding both keeps two copies of a batch alive until the last
        // body is stored.
        let frames = decode_frames(&reply.body)?;
        drop(reply);
        if frames.len() != targets.len() {
            return Err(SyncError::new("transfer-count-mismatch", 502));
        }
        let mut declined = Vec::new();
        // One reply's bodies become durable together.
        let batch = self.cache.begin_batch()?;
        for (target, frame) in targets.iter().zip(frames) {
            self.ensure_active()?;
            match frame {
                Frame::Full(body) => {
                    let size = body.as_slice().len();
                    let body = if let Some(accept) = self.hydration_frames.filter(|_| size > super::cache::SMALL_OBJECT_BYTES) {
                        if body.digest() != target { return Err(SyncError::new("transfer-target-mismatch", 502)); }
                        match accept(body)? {
                            Some(body) => body,
                            None => {
                                self.client.verified(size as u64);
                                continue;
                            }
                        }
                    } else { body };
                    let bytes = body.as_slice();
                    if transfer_hash(bytes) != *target {
                        return Err(SyncError::new("transfer-target-mismatch", 502));
                    }
                    self.store_download(target, bytes)?;
                    self.client.verified(bytes.len() as u64);
                }
                Frame::Delta(recipe) => {
                    if recipe.target_hash != *target {
                        return Err(SyncError::new("transfer-target-mismatch", 502));
                    }
                    let bases = recipe
                        .bases
                        .iter()
                        .map(|b| self.cache.read(&b.hash, delta::MAX_TARGET_BYTES))
                        .collect::<Result<Vec<_>>>()?;
                    let bytes =
                        recipe.apply(&bases.iter().map(Vec::as_slice).collect::<Vec<_>>())?;
                    self.store_download(target, &bytes)?;
                    self.client.verified(bytes.len() as u64);
                }
                Frame::FullRequired { hash, size } => {
                    if hash != *target {
                        return Err(SyncError::new("transfer-target-mismatch", 502));
                    }
                    declined.push((hash, size));
                }
            }
        }
        batch.commit()?;
        Ok(declined)
    }

    /// Group declined identities into requests the server can answer inline.
    /// A reply starts at the eight-byte batch header and each full frame adds
    /// its body plus 45 bytes of framing, so a bin fits exactly when that sum
    /// stays within the shared reply target.
    fn inline_bins(declined: Vec<(String, u64)>) -> (Vec<(Vec<String>, usize)>, Vec<(String, u64)>) {
        let (mut bins, mut oversized) = (Vec::new(), Vec::new());
        let (mut bin, mut used) = (Vec::new(), 8usize);
        for (target, size) in declined {
            // A body that cannot fit an empty reply is never answered inline,
            // whatever the budget. Those keep the existing large-object path.
            let Some(framed) = usize::try_from(size)
                .ok()
                .and_then(|size| size.checked_add(45))
                .filter(|framed| *framed <= transfer::PREFERRED_BATCH_BYTES - 8)
            else {
                oversized.push((target, size));
                continue;
            };
            if !bin.is_empty()
                && (used + framed > transfer::PREFERRED_BATCH_BYTES
                    || bin.len() == transfer::MAX_BATCH_OBJECTS)
            {
                bins.push((std::mem::take(&mut bin), used));
                used = 8;
            }
            used += framed;
            bin.push(target);
        }
        if !bin.is_empty() {
            bins.push((bin, used));
        }
        (bins, oversized)
    }

    pub(crate) fn download_with_hints(
        &self,
        hashes: &[String],
        base_candidates: &[String],
        hints: &std::collections::BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        let window = if self.hydration_frames.is_some() { 2 } else { 1 };
        self.download_with_window(hashes, base_candidates, hints, window)
    }

    pub(super) fn download_with_window(
        &self,
        hashes: &[String],
        base_candidates: &[String],
        hints: &std::collections::BTreeMap<String, Vec<String>>,
        window: usize,
    ) -> Result<()> {
        // Page the absent targets, not the full inventory. A few changed hashes
        // scattered among 100k cached objects still belong to one request.
        let absent = hashes
            .iter()
            .filter_map(|h| {
                if let Err(error) = self.ensure_active() {
                    return Some(Err(error));
                }
                match self.cache.stat_object(h) {
                    Ok(Some(_)) => None,
                    Ok(None) => Some(Ok(h.clone())),
                    Err(e) => Some(Err(SyncError::from(e))),
                }
            })
            .collect::<Result<Vec<_>>>()?;
        if !absent.is_empty() {
            let lane = self.client.lane();
            lane.plan_files(absent.len(), 0);
            lane.step(Step::Downloading);
        }
        for missing in absent.chunks(transfer::MAX_BATCH_OBJECTS) {
            let mut pending = self.transfer_batch(missing, base_candidates, hints)?;
            // A filled reply declines the remaining identities even when they
            // would fit one of their own. Re-request those as sized bins
            // instead of falling through to one request per object. The pass
            // limit is the loop guard: a peer that keeps declining a fitting
            // object gets the single-object path rather than another round.
            for _ in 0..REBIN_PASSES {
                if pending.is_empty() {
                    break;
                }
                let (bins, oversized) = Self::inline_bins(std::mem::take(&mut pending));
                pending = oversized;
                if bins.is_empty() {
                    break;
                }
                // Targets with hints can become one another's bases. Only
                // independent full-body bins can be requested together.
                let depth = if base_candidates.is_empty() && hints.is_empty() { window.clamp(1, 2) } else { 1 };
                for group in bins.chunks(depth) {
                    self.ensure_active()?;
                    match group {
                      [(first, first_limit), (second, second_limit)] if first_limit + second_limit <= transfer::MAX_BATCH_BYTES => {
                        let first_request = self.batch_request(first, base_candidates, hints)?;
                        let second_request = self.batch_request(second, base_candidates, hints)?;
                        let client = self.client;
                        std::thread::scope(|scope| -> Result<()> {
                            let worker = std::thread::Builder::new().name("sync-download".into())
                                .spawn_scoped(scope, move || Self::request_download_frames(client, second_request, *second_limit));
                            let first_result = Self::request_download_frames(client, first_request, *first_limit);
                            match worker {
                                Ok(worker) => {
                                    let second_result = worker.join()
                                        .map_err(|_| SyncError::new("transfer-worker-unavailable", 503))?;
                                    if [&first_result, &second_result].into_iter().any(|result| result.as_ref().is_err_and(|error| error.code == "response-too-large")) {
                                        // A peer answered outside its earlier size estimate. Retry
                                        // each reply independently under the ordinary wire ceiling.
                                        drop((first_result, second_result));
                                        for (targets, _) in group {
                                            self.ensure_active()?;
                                            pending.extend(self.transfer_batch(targets, base_candidates, hints)?);
                                        }
                                        return Ok(());
                                    }
                                    pending.extend(self.store_download_frames(first, first_result?)?);
                                    self.ensure_active()?;
                                    pending.extend(self.store_download_frames(second, second_result?)?);
                                }
                                Err(_) => {
                                    pending.extend(self.store_download_frames(first, first_result?)?);
                                    self.ensure_active()?;
                                    pending.extend(self.transfer_batch(second, base_candidates, hints)?);
                                }
                            }
                            Ok(())
                        })?;
                      }
                      _ => {
                        for (targets, _) in group {
                            self.ensure_active()?;
                            pending.extend(self.transfer_batch(targets, base_candidates, hints)?);
                        }
                      }
                    }
                }
            }
            for (target, size) in pending {
                self.ensure_active()?;
                let candidates = hints.get(&target).map_or(base_candidates, Vec::as_slice);
                if !self.download_delta(&target, size, candidates)? {
                    self.download_large(&target, size)?;
                }
                self.client.verified(size);
            }
        }
        self.ensure_active()
    }
    fn large_bases(&self, target: &str, size: u64, candidates: &[String]) -> Result<Vec<String>> {
        let mut ranked = Vec::new();
        for (candidate, bytes) in self.candidate_sizes(candidates)? {
            if candidate == target {
                continue;
            }
            if bytes > delta::MAX_TARGET_BYTES as u64
                && bytes <= risunest_sync_wire::stream_delta::MAX_FILE_BYTES
            {
                ranked.push((candidate, bytes));
            }
        }
        ranked.sort_by_key(|(_, bytes)| size.abs_diff(*bytes));
        let mut total = 0;
        let mut result = Vec::new();
        for (digest, bytes) in ranked {
            if result.contains(&digest)
                || total + bytes > risunest_sync_wire::stream_delta::MAX_FILE_BYTES
            {
                continue;
            }
            total += bytes;
            result.push(digest);
            if result.len() == delta::MAX_BASES {
                break;
            }
        }
        Ok(result)
    }
    fn upload_delta(
        &self,
        id: &str,
        target: &str,
        size: u64,
        candidates: &[String],
    ) -> Result<bool> {
        use risunest_sync_wire::{delta::Base, stream_delta, WireError};
        let candidates = self.large_bases(target, size, candidates)?;
        if candidates.is_empty() {
            return Ok(false);
        }
        let mut sources = candidates
            .iter()
            .map(|h| {
                self.cache
                    .open_object(h)?
                    .ok_or_else(|| SyncError::new("cached-object-missing", 409))
            })
            .collect::<Result<Vec<_>>>()?;
        let identities = candidates
            .iter()
            .zip(&sources)
            .map(|(hash, body)| {
                Ok(Base {
                    hash: hash.clone(),
                    size: body.len()?,
                })
            })
            .collect::<Result<Vec<_>>>()?;
        let mut file = self
            .cache
            .open_object(target)?
            .ok_or_else(|| SyncError::new("cached-object-missing", 409))?;
        let started = std::time::Instant::now();
        let recipe = stream_delta::create(
            &mut sources,
            &identities,
            &mut file,
            Base {
                hash: target.into(),
                size,
            },
            || {
                self.ensure_active().map_err(|_| WireError("cancelled"))?;
                if started.elapsed() > std::time::Duration::from_secs(120) {
                    return Err(WireError("delta-budget"));
                }
                Ok(())
            },
        );
        let recipe = match recipe {
            Ok(recipe) => recipe,
            Err(WireError("delta-limit" | "delta-budget")) => return Ok(false),
            Err(e) => return Err(e.into()),
        };
        let reply = self.client.request(
            Method::PUT,
            &format!("uploads/{id}/delta"),
            &[],
            Some(stream_delta::encode(&recipe)?),
            &[],
            MAX_METADATA_BYTES,
        )?;
        match reply.status {
            202 => Ok(true),
            404 => Ok(false),
            429 if super::client::response_code(&reply).as_deref() == Some("delta-cache-quota") => Ok(false),
            _ => Err(response_error(reply)),
        }
    }
    fn download_delta(&self, target: &str, size: u64, candidates: &[String]) -> Result<bool> {
        use risunest_sync_wire::{stream_delta, WireError};
        if size <= delta::MAX_TARGET_BYTES as u64 {
            return Ok(false);
        }
        let bases = self.large_bases(target, size, candidates)?;
        if bases.is_empty() {
            return Ok(false);
        }
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct Started {
            job_id: String,
        }
        let reply = self.client.request(
            Method::POST,
            "objects/delta",
            &[],
            Some(canonical::encode(
                &serde_json::json!({"target":target,"bases":bases}),
            )?),
            &[],
            MAX_METADATA_BYTES,
        )?;
        if delta_job_falls_back(reply.status) {
            return Ok(false);
        }
        if !(200..300).contains(&reply.status) {
            return Err(response_error(reply));
        }
        let started: Started = canonical::decode(&reply.body, MAX_METADATA_BYTES)?;
        risunest_sync_wire::validate_id(&started.job_id)?;
        let path = format!("object-deltas/{}", started.job_id);
        let pending_since = std::time::Instant::now();
        loop {
            self.ensure_active()?;
            let reply = self.client.request(
                Method::GET,
                &path,
                &[("wait", "true".into())],
                None,
                &[],
                risunest_sync_wire::transfer::MAX_BATCH_BYTES,
            )?;
            self.ensure_active()?;
            match reply.status {
                202 if pending_since.elapsed() < self.pending_timeout() => continue,
                202 | 204 | 410 => {
                    self.client.request(
                        Method::DELETE,
                        &path,
                        &[],
                        None,
                        &[],
                        MAX_METADATA_BYTES,
                    )?;
                    return Ok(false);
                }
                200 => {
                    let recipe = stream_delta::decode(&reply.body)?;
                    if recipe.target_hash != target
                        || recipe.target_size != size
                        || recipe.bases.iter().any(|b| !bases.contains(&b.hash))
                    {
                        return Err(SyncError::new("transfer-target-mismatch", 502));
                    }
                    let mut sources = recipe
                        .bases
                        .iter()
                        .map(|b| {
                            self.cache
                                .open_object(&b.hash)?
                                .ok_or_else(|| SyncError::new("cached-object-missing", 409))
                        })
                        .collect::<Result<Vec<_>>>()?;
                    let mut temporary =
                        tempfile::NamedTempFile::new_in(self.cache.cas.repository_root())?;
                    stream_delta::apply(&recipe, &mut sources, &mut temporary, || {
                        self.ensure_active().map_err(|_| WireError("cancelled"))
                    })?;
                    temporary.seek(SeekFrom::Start(0))?;
                    prepare_checked(
                        self.destination(target, size)?,
                        &mut temporary,
                        target,
                        size,
                        &|| self.ensure_active(),
                    )?;
                    let released = self.client.request(
                        Method::DELETE,
                        &path,
                        &[],
                        None,
                        &[],
                        MAX_METADATA_BYTES,
                    )?;
                    if released.status != 204 {
                        return Err(response_error(released));
                    }
                    return Ok(true);
                }
                status if delta_job_falls_back(status) => {
                    let released = self.client.request(
                        Method::DELETE,
                        &path,
                        &[],
                        None,
                        &[],
                        MAX_METADATA_BYTES,
                    )?;
                    if !matches!(released.status, 204 | 404 | 410) {
                        return Err(response_error(released));
                    }
                    return Ok(false);
                }
                _ => return Err(response_error(reply)),
            }
        }
    }
    fn upload_large(&self, hash: &str, size: u64, base_candidates: &[String]) -> Result<()> {
        self.ensure_active()?;
        let _activity = self.client.transferring();
        let cached: Option<(String, String)> = self
            .db
            .query_row("SELECT id,size FROM uploads WHERE hash=?1", [hash], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()?;
        let mut id = cached
            .filter(|(_, s)| s == &size.to_string())
            .map(|(id, _)| id);
        let mut verified = BTreeSet::new();
        let mut after = None;
        if let Some(upload_id) = id.as_ref() {
            loop {
                self.ensure_active()?;
                let query = after
                    .as_ref()
                    .map(|s: &Sequence| vec![("after", s.as_str().to_owned())])
                    .unwrap_or_default();
                match self.client.json::<UploadProgress>(
                    Method::GET,
                    &format!("uploads/{upload_id}"),
                    &query,
                    None::<&()>,
                    &[],
                ) {
                    Ok((_, progress)) => {
                        if progress.upload_id != *upload_id
                            || progress.manifest.hash != hash
                            || progress.manifest.size != Sequence::from(size)
                            || progress.chunk_bytes != Sequence::from(CHUNK as u64)
                        {
                            return Err(SyncError::new("upload-manifest-mismatch", 409));
                        }
                        if progress.complete {
                            self.db
                                .execute("DELETE FROM uploads WHERE hash=?1", [hash])?;
                            return Ok(());
                        }
                        if progress.finishing || progress.failure.is_some() {
                            return self.wait_upload(upload_id, hash, size);
                        }
                        for part in progress.verified {
                            verified.insert(
                                part.as_str()
                                    .parse::<u64>()
                                    .map_err(|_| SyncError::new("invalid-chunk-index", 502))?,
                            );
                        }
                        if progress.next_after.is_none() {
                            break;
                        }
                        if after == progress.next_after {
                            return Err(SyncError::new("invalid-upload-cursor", 502));
                        }
                        after = progress.next_after;
                    }
                    Err(error) if [404, 410].contains(&error.status) => {
                        id = None;
                        verified.clear();
                        break;
                    }
                    Err(error) => return Err(error),
                }
            }
        }
        let id = if let Some(id) = id {
            id
        } else {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct Started {
                upload_id: String,
            }
            let (_, started): (_, Started) = self.client.json(
                Method::POST,
                "uploads",
                &[],
                Some(&serde_json::json!({"hash":hash,"size":size.to_string()})),
                &[],
            )?;
            risunest_sync_wire::validate_id(&started.upload_id)?;
            self.db.execute("INSERT INTO uploads VALUES(?1,?2,?3) ON CONFLICT(hash) DO UPDATE SET id=excluded.id,size=excluded.size",params![hash,started.upload_id,size.to_string()])?;
            started.upload_id
        };
        if verified.is_empty()
            && size > delta::MAX_TARGET_BYTES as u64
            && self.upload_delta(&id, hash, size, base_candidates)?
        {
            return self.wait_upload(&id, hash, size);
        }
        let mut file = self
            .cache
            .open_object(hash)?
            .ok_or_else(|| SyncError::new("cached-object-missing", 409))?;
        let mut missing = (0..size.div_ceil(CHUNK as u64)).filter(|i| !verified.contains(i));
        loop {
            let mut batch = Vec::with_capacity(2);
            for index in missing.by_ref().take(2) {
                self.ensure_active()?;
                let offset = index * CHUNK as u64;
                file.seek(SeekFrom::Start(offset))?;
                let mut bytes = vec![0; ((size - offset).min(CHUNK as u64)) as usize];
                file.read_exact(&mut bytes)?;
                batch.push((format!("uploads/{id}/chunks/{index}"), bytes));
            }
            if batch.is_empty() {
                break;
            }
            let client = self.client;
            let results = std::thread::scope(|scope| {
                let workers: Vec<_> = batch
                    .into_iter()
                    .map(|(path, bytes)| {
                        #[cfg(test)]
                        let hash_scope = super::hash_metrics::capture();
                        scope.spawn(move || {
                            #[cfg(test)]
                            let _hash_scope = super::hash_metrics::enter(hash_scope);
                            let digest = transfer_hash(&bytes);
                            let reply = client.request(
                                Method::PUT,
                                &path,
                                &[],
                                Some(bytes),
                                &[("x-content-sha256", digest)],
                                MAX_METADATA_BYTES,
                            )?;
                            if reply.status != 204 {
                                return Err(response_error(reply));
                            }
                            client.progress();
                            Ok(())
                        })
                    })
                    .collect();
                workers
                    .into_iter()
                    .map(|worker| {
                        worker
                            .join()
                            .unwrap_or_else(|_| Err(SyncError::new("chunk-worker-failed", 500)))
                    })
                    .collect::<Vec<_>>()
            });
            // Join every request before returning. Accepted chunks remain in
            // the server bitmap even when the other response is lost.
            self.ensure_active()?;
            for result in results {
                result?;
            }
        }
        let (status, result): (_, serde_json::Value) = self.client.json(
            Method::POST,
            &format!("uploads/{id}/complete"),
            &[],
            None::<&()>,
            &[],
        )?;
        if status == 202 {
            if result.get("uploadId").and_then(|v| v.as_str()) != Some(id.as_str())
                || result.get("status").and_then(|v| v.as_str()) != Some("pending")
            {
                return Err(SyncError::new("upload-target-mismatch", 502));
            }
            return self.wait_upload(&id, hash, size);
        }
        if result.get("hash").and_then(|h| h.as_str()) != Some(hash) {
            return Err(SyncError::new("upload-target-mismatch", 502));
        }
        self.db
            .execute("DELETE FROM uploads WHERE hash=?1", [hash])?;
        Ok(())
    }
    fn wait_upload(&self, id: &str, hash: &str, size: u64) -> Result<()> {
        let pending_since = std::time::Instant::now();
        loop {
            if pending_since.elapsed() >= self.pending_timeout() {
                return Err(SyncError::new("upload-finalization-pending", 503));
            }
            self.ensure_active()?;
            let (_, progress): (_, UploadProgress) = self.client.json(
                Method::GET,
                &format!("uploads/{id}"),
                &[("wait", "true".into())],
                None::<&()>,
                &[],
            )?;
            self.ensure_active()?;
            if progress.upload_id != id
                || progress.manifest.hash != hash
                || progress.manifest.size != Sequence::from(size)
                || progress.chunk_bytes != Sequence::from(CHUNK as u64)
            {
                return Err(SyncError::new("upload-manifest-mismatch", 409));
            }
            self.client
                .report_retryable_failure(progress.retryable_failure.as_deref());
            if progress.failure.is_some() {
                let reply = self.client.request(
                    Method::DELETE,
                    &format!("uploads/{id}"),
                    &[],
                    None,
                    &[],
                    MAX_METADATA_BYTES,
                )?;
                if reply.status == 204 || reply.status == 404 || reply.status == 410 {
                    self.db
                        .execute("DELETE FROM uploads WHERE hash=?1", [hash])?;
                }
                return Err(SyncError::new("upload-finalization-failed", 409));
            }
            if progress.complete {
                self.db
                    .execute("DELETE FROM uploads WHERE hash=?1", [hash])?;
                return Ok(());
            }
            if !progress.finishing {
                return Err(SyncError::new("upload-finalization-interrupted", 409));
            }
            self.ensure_active()?;
            std::thread::sleep(std::time::Duration::from_millis(250));
        }
    }
    fn download_large(&self, target: &str, size: u64) -> Result<()> {
        risunest_sync_wire::validate_hash(target)?;
        if size > 1024 * 1024 * 1024 * 1024 {
            return Err(SyncError::new("object-too-large", 413));
        }
        let mut indices = 0..size.div_ceil(CHUNK as u64);
        loop {
            self.ensure_active()?;
            let mut batch = Vec::with_capacity(2);
            for index in indices.by_ref() {
                self.ensure_active()?;
                let offset = index * CHUNK as u64;
                let length = (size - offset).min(CHUNK as u64);
                let cached: Option<(String, i64)> = self
                    .db
                    .query_row(
                        "SELECT hash,size FROM chunks WHERE target=?1 AND part=?2",
                        params![target, index as i64],
                        |r| Ok((r.get(0)?, r.get(1)?)),
                    )
                    .optional()?;
                if let Some((hash, stored)) = cached {
                    if stored >= 0
                        && stored as u64 == length
                        && self.read_chunk(target, index, &hash).is_ok()
                    {
                        continue;
                    }
                }
                batch.push((index, offset, length));
                if batch.len() == 2 {
                    break;
                }
            }
            if batch.is_empty() {
                break;
            }
            let client = self.client;
            let results = std::thread::scope(|scope| {
                let workers: Vec<_> = batch
                    .into_iter()
                    .map(|(index, offset, length)| {
                        #[cfg(test)]
                        let hash_scope = super::hash_metrics::capture();
                        scope.spawn(move || {
                            #[cfg(test)]
                            let _hash_scope = super::hash_metrics::enter(hash_scope);
                            let end = offset + length - 1;
                            let reply = client.request(
                                Method::GET,
                                &format!("objects/{target}/part"),
                                &[("offset", offset.to_string()), ("length", length.to_string())],
                                None,
                                &[],
                                CHUNK,
                            )?;
                            if reply.status != 200 {
                                return Err(response_error(reply));
                            }
                            if reply.object_range.as_deref()
                                != Some(&format!("{offset}-{end}/{size}"))
                                || reply.body.len() as u64 != length
                            {
                                return Err(SyncError::new("invalid-object-range", 502));
                            }
                            Ok((index, length, reply.body))
                        })
                    })
                    .collect();
                workers
                    .into_iter()
                    .map(|worker| {
                        worker
                            .join()
                            .unwrap_or_else(|_| Err(SyncError::new("chunk-worker-failed", 500)))
                    })
                    .collect::<Vec<_>>()
            });
            let mut failure = None;
            for result in results {
                let stored = result.and_then(|(index, length, bytes)| {
                    let hash = transfer_hash(&bytes);
                    let directory = self.chunk_directory(target)?;
                    let mut file = tempfile::NamedTempFile::new_in(&directory)?;
                    std::io::Write::write_all(&mut file, &bytes)?;
                    file.as_file().sync_all()?;
                    file.persist(directory.join(index.to_string())).map_err(|error| error.error)?;
                    self.db.execute("INSERT INTO chunks VALUES(?1,?2,?3,?4) ON CONFLICT(target,part) DO UPDATE SET hash=excluded.hash,size=excluded.size",params![target,index as i64,hash,length as i64])?;
                    self.client.progress();
                    Ok(())
                });
                if let Err(error) = stored {
                    failure.get_or_insert(error);
                }
            }
            // Persist all verified successes, including those after a failed
            // sibling, before the caller retries the remaining ranges.
            self.ensure_active()?;
            if let Some(error) = failure {
                return Err(error);
            }
        }
        let mut reader = ChunkReader {
            transfer: self,
            target,
            index: 0,
            count: size.div_ceil(CHUNK as u64),
            chunk: std::io::Cursor::new(Vec::new()),
        };
        prepare_checked(
            self.destination(target, size)?,
            &mut reader,
            target,
            size,
            &|| self.ensure_active(),
        )?;
        self.db
            .execute("DELETE FROM chunks WHERE target=?1", [target])?;
        std::fs::remove_dir_all(self.chunk_directory(target)?)?;
        Ok(())
    }
    fn chunk_directory(&self, target: &str) -> Result<std::path::PathBuf> {
        risunest_sync_wire::validate_hash(target)?;
        let staging = self.cache.cas.repository_root().join("staging");
        let directory = staging.join(target);
        for path in [&staging, &directory] {
            match std::fs::create_dir(path) {
                Ok(()) => (),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => (),
                Err(error) => return Err(error.into()),
            }
            let metadata = std::fs::symlink_metadata(path)?;
            if !metadata.is_dir() || crate::trust_boundary::is_link_like(&metadata) {
                return Err(SyncError::new("invalid-chunk-staging", 409));
            }
        }
        Ok(directory)
    }
    fn pending_timeout(&self) -> std::time::Duration {
        #[cfg(test)]
        { self.pending_timeout }
        #[cfg(not(test))]
        { std::time::Duration::from_secs(120) }
    }
    fn read_chunk(&self, target: &str, index: u64, hash: &str) -> Result<Vec<u8>> {
        let path = self.chunk_directory(target)?.join(index.to_string());
        let metadata = std::fs::symlink_metadata(&path)?;
        if !metadata.is_file() || crate::trust_boundary::is_link_like(&metadata) || metadata.len() > CHUNK as u64 {
            return Err(SyncError::new("invalid-chunk-staging", 409));
        }
        let mut bytes = Vec::new();
        std::fs::File::open(path)?.take(CHUNK as u64 + 1).read_to_end(&mut bytes)?;
        if bytes.len() > CHUNK || transfer_hash(&bytes) != hash {
            return Err(SyncError::new("invalid-verified-chunk", 409));
        }
        Ok(bytes)
    }
}

fn delta_job_falls_back(status: u16) -> bool {
    matches!(status, 409 | 429)
}

/// Preserve the job's cancellation error across the CAS streaming I/O boundary.
pub(crate) fn prepare_checked(
    cas: &crate::asset_repository::PayloadCas,
    reader: &mut impl Read,
    hash: &str,
    size: u64,
    check: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let staged = stage_checked(cas, reader, hash, size, check)?;
    check()?;
    let outcome = cas.publish_staged(staged);
    check()?;
    outcome?;
    Ok(())
}

pub(crate) fn stage_checked(
    cas: &crate::asset_repository::PayloadCas,
    reader: &mut impl Read,
    hash: &str,
    size: u64,
    check: &dyn Fn() -> Result<()>,
) -> Result<crate::asset_repository::StagedPayload> {
    with_checked_reader(reader, check, |input| cas.stage_reader_expected(input, hash, size))
}

pub(super) fn stage_checked_for_batch(
    cas: &crate::asset_repository::PayloadCas,
    reader: &mut impl Read,
    hash: &str,
    size: u64,
    check: &dyn Fn() -> Result<()>,
) -> Result<crate::asset_repository::StagedPayload> {
    with_checked_reader(reader, check, |input| cas.stage_reader_for_batch(input, hash, size))
}

struct CheckedReader<'a, R> {
    reader: &'a mut R,
    check: &'a dyn Fn() -> Result<()>,
}
impl<R: Read> Read for CheckedReader<'_, R> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        (self.check)().map_err(|error| std::io::Error::other(error.code))?;
        self.reader.read(buffer)
    }
}
fn with_checked_reader<R: Read, T>(
    reader: &mut R,
    check: &dyn Fn() -> Result<()>,
    stage: impl FnOnce(&mut CheckedReader<'_, R>) -> std::io::Result<T>,
) -> Result<T> {
    check()?;
    let outcome = stage(&mut CheckedReader { reader, check });
    check()?;
    Ok(outcome?)
}
struct ChunkReader<'a, 'b> {
    transfer: &'a Transfer<'b>,
    target: &'a str,
    index: u64,
    count: u64,
    chunk: std::io::Cursor<Vec<u8>>,
}
impl Read for ChunkReader<'_, '_> {
    fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        loop {
            let n = self.chunk.read(buffer)?;
            if n != 0 || self.index == self.count {
                return Ok(n);
            }
            let hash: String = self
                .transfer
                .db
                .query_row(
                    "SELECT hash FROM chunks WHERE target=?1 AND part=?2",
                    params![self.target, self.index as i64],
                    |r| r.get(0),
                )
                .map_err(|_| std::io::Error::other("Missing verified chunk"))?;
            self.chunk = std::io::Cursor::new(
                self.transfer
                    .read_chunk(self.target, self.index, &hash)
                    .map_err(|_| std::io::Error::other("Invalid verified chunk"))?,
            );
            self.index += 1;
        }
    }
}

#[cfg(test)]
mod transfer_policy_tests {
    use super::delta_job_falls_back;

    #[test]
    fn cancelled_staging_keeps_cancellation_and_removes_the_unpublished_temp() {
        use sha2::Digest;
        let directory = tempfile::tempdir().unwrap();
        let cas = crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        let bytes = vec![9_u8; 128 * 1024];
        let hash = hex::encode(sha2::Sha256::digest(&bytes));
        let reads = std::cell::Cell::new(0);
        struct Reader<'a> {
            source: std::io::Cursor<Vec<u8>>,
            reads: &'a std::cell::Cell<usize>,
        }
        impl std::io::Read for Reader<'_> {
            fn read(&mut self, buffer: &mut [u8]) -> std::io::Result<usize> {
                self.reads.set(self.reads.get() + 1);
                std::io::Read::read(&mut self.source, buffer)
            }
        }
        let mut reader = Reader { source: std::io::Cursor::new(bytes.clone()), reads: &reads };
        let result = super::stage_checked(&cas, &mut reader, &hash, bytes.len() as u64, &|| {
            if reads.get() > 0 { Err(super::SyncError::new("cancelled", 409)) } else { Ok(()) }
        });
        assert!(matches!(result, Err(ref error) if error.code == "cancelled"));
        assert_eq!(reads.get(), 1);
        assert!(cas.stat_object(&hash).unwrap().is_none());
        assert_eq!(std::fs::read_dir(directory.path().join("assets/staging")).unwrap().count(), 0);
    }

    #[test]
    fn delta_job_capacity_and_generation_failures_use_the_full_transfer_path() {
        assert!(delta_job_falls_back(409));
        assert!(delta_job_falls_back(429));
        for status in [400, 401, 403, 404, 500, 503] {
            assert!(!delta_job_falls_back(status), "status {status}");
        }
    }
}

fn transfer_hash(bytes: &[u8]) -> String {
    #[cfg(test)]
    super::hash_metrics::record("c_transfer_verify", bytes.len());
    risunest_sync_wire::hash(bytes)
}
fn encode_verified_frames(frames: &[Frame<transfer::VerifiedBody>]) -> risunest_sync_wire::Result<Vec<u8>> {
    transfer::encode_verified(frames)
}

fn decode_frames(bytes: &[u8]) -> risunest_sync_wire::Result<Vec<Frame<transfer::VerifiedBody>>> {
    let result = transfer::decode_verified(bytes);
    #[cfg(test)]
    match &result { Ok(frames) => observe_frames(frames, "c_transfer_decode_verify", true), Err(_) => super::hash_metrics::incomplete() }
    result
}
#[cfg(test)]
fn observe_frames(frames: &[Frame<transfer::VerifiedBody>], domain: &str, succeeded: bool) {
    if !succeeded {super::hash_metrics::incomplete(); return;}
    for frame in frames {
        match frame { Frame::Full(body) => super::hash_metrics::record(domain, body.as_slice().len()), Frame::Delta(_) => super::hash_metrics::incomplete(), Frame::FullRequired{..} => () }
    }
}
