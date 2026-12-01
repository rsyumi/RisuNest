use super::{
    hydration_lock, lock_with_check, register, transfer_permit, AssetObjectRegistrar,
    AssetObjectRegistration, HydrationOutcome, HydrationSession, RemoteObject, Result, SyncError,
};
use crate::asset_repository::{
    coordinator::lock_repository_mutation, parallel_stage, PayloadCas, StagedPayload,
};
use crate::server_sync::{cache::Cache, client::ServerClient, transfer};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

impl HydrationSession {
    pub(super) fn hydrate_server_groups<'a>(
        &mut self,
        groups: impl Iterator<Item = Vec<&'a RemoteObject>>,
        priority: &BTreeSet<String>,
        display_image: &dyn Fn(&str) -> bool,
        check: &dyn Fn() -> Result<()>,
        opened: &mut dyn FnMut(&str, HydrationOutcome),
    ) -> Result<()> {
        let mut objects = groups.flatten().peekable();
        while let Some(first) = objects.next() {
            let selected = priority.contains(&first.hash);
            let publish_in_order = display_image(&first.hash);
            let mut window = vec![first];
            while window.len() < 2 * parallel_stage::MAX_BATCH {
                let Some(object) = objects.next_if(|next| {
                    next.context == first.context
                        && next.config == first.config
                        && priority.contains(&next.hash) == selected
                        && display_image(&next.hash) == publish_in_order
                }) else {
                    break;
                };
                window.push(object);
            }
            let mut remaining = window.as_slice();
            while !remaining.is_empty() {
                let current = parallel_stage::batch_len(remaining.iter().map(|object| object.size));
                let ahead = parallel_stage::batch_len(
                    remaining[current..].iter().map(|object| object.size),
                );
                let (pair, rest) = remaining.split_at(current + ahead);
                self.hydrate_server_window(pair, publish_in_order, check, opened)?;
                remaining = rest;
            }
        }
        Ok(())
    }

    fn hydrate_server_window(
        &mut self,
        objects: &[&RemoteObject],
        publish_in_order: bool,
        check: &dyn Fn() -> Result<()>,
        opened: &mut dyn FnMut(&str, HydrationOutcome),
    ) -> Result<()> {
        check()?;
        let cas = PayloadCas::new(&self.root)?;
        // Acquire both batches in a single global hash order. Two sessions may
        // request the same pair of batches in opposite priority orders.
        let hashes: BTreeSet<_> = objects.iter().map(|object| &object.hash).collect();
        let locks = hashes
            .into_iter()
            .map(|hash| hydration_lock(&self.root, hash))
            .collect::<Result<Vec<_>>>()?;
        let _guards = locks
            .iter()
            .map(|lock| lock_with_check(lock, check))
            .collect::<Result<Vec<_>>>()?;
        let sizes = {
            let _guard = lock_repository_mutation()?;
            cas.stat_objects(objects.iter().map(|object| object.hash.as_str()))?
        };
        let mut missing = Vec::new();
        for (&object, size) in objects.iter().zip(sizes) {
            check()?;
            if let Some(size) = size {
                if size != object.size {
                    return Err(SyncError::new("hydration-size-mismatch", 409));
                }
                opened(&object.hash, HydrationOutcome::AlreadyLocal);
                continue;
            }
            #[cfg(test)]
            if let Some(body) = super::test_remote::body(&self.root, &object.hash) {
                let staged = transfer::stage_checked_for_batch(
                    &cas,
                    &mut body.as_slice(),
                    &object.hash,
                    object.size,
                    check,
                )?;
                publish(&cas, &mut self.catalog, &self.root, vec![staged], check)?;
                opened(&object.hash, HydrationOutcome::Downloaded);
                continue;
            }
            missing.push(object);
        }
        if missing.is_empty() {
            return Ok(());
        }
        let first = missing[0];
        let key = format!(
            "{}:{}",
            first.context,
            serde_json::to_string(&first.config)
                .map_err(|_| SyncError::new("invalid-server-config", 409))?
        );
        let client = match self.clients.entry(key) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                let client = ServerClient::with_cancellation(
                    first.config.resolve(&self.root)?,
                    self.cancellation.clone(),
                )?;
                #[cfg(test)]
                let client = {
                    let mut client = client;
                    crate::server_sync::client::attach_test_io(&self.root, &mut client);
                    client
                };
                client.resolve_identity()?;
                entry.insert(client)
            }
        };
        if self.cache.is_none() {
            let directory = tempfile::Builder::new()
                .prefix("asset-hydration-")
                .tempdir_in(&self.root)?;
            self.cache = Some(Cache::open(directory.path())?);
            self.directory = Some(directory);
        }
        let cache = self.cache.as_ref().unwrap();
        let count = parallel_stage::batch_len(missing.iter().map(|object| object.size));
        let (current, next) = missing.split_at(count);
        #[cfg(test)]
        let direct_frames = self.direct_frames;
        #[cfg(not(test))]
        let direct_frames = true;
        let frame_budget = &FRAME_BYTES;
        #[cfg(test)]
        let frame_budget = self.frame_budget.unwrap_or(frame_budget);
        let download_batch = |batch: &[&RemoteObject], active: &dyn Fn() -> Result<()>| {
            download(client, cache, batch, active, direct_frames, frame_budget)
        };
        let current_staged = download_batch(current, check)?;
        #[cfg(test)]
        let before_frame_write = self.before_frame_write.clone();
        let mut install = |batch: &[&RemoteObject], frames: HydrationFrames| {
            let cached = batch
                .iter()
                .map(|object| object.hash.as_str())
                .filter(|hash| !frames.contains_key(*hash))
                .collect::<Vec<_>>();
            let staged = parallel_stage::stage_batch(batch, check, &|object, stopped| {
                if let Some(frame) = frames.get(&object.hash) {
                    return Ok(cas.stage_verified_frame_for_batch(
                        &frame.0,
                        &object.hash,
                        object.size,
                        || {
                            #[cfg(test)]
                            if let Some(hook) = &before_frame_write {
                                hook();
                            }
                            worker_check(stopped).map_err(|error| std::io::Error::other(error.code))
                        },
                    )?);
                }
                let mut body = cache
                    .open_derived(&object.hash)?
                    .ok_or_else(|| SyncError::new("hydration-incomplete", 502))?;
                transfer::stage_checked_for_batch(
                    &cas,
                    &mut body,
                    &object.hash,
                    object.size,
                    &|| worker_check(stopped),
                )
            })?;
            drop(frames);
            if publish_in_order {
                // A render or cancellation callback observes each representative
                // image before a later image becomes locally available.
                for (object, body) in batch.iter().zip(staged) {
                    publish(&cas, &mut self.catalog, &self.root, vec![body], check)?;
                    opened(&object.hash, HydrationOutcome::Downloaded);
                }
            } else {
                publish(&cas, &mut self.catalog, &self.root, staged, check)?;
            }
            if !cached.is_empty() {
                cache.remove_derived_batch(&cached)?;
            }
            if !publish_in_order {
                for object in batch {
                    opened(&object.hash, HydrationOutcome::Downloaded);
                }
            }
            Ok(())
        };
        if next.is_empty() {
            return install(current, current_staged);
        }
        let next_staged = prefetch_while_installing(
            |active| download_batch(next, active),
            check,
            || install(current, current_staged),
        )?;
        install(next, next_staged)
    }
}

use risunest_sync_wire::transfer::VerifiedBody;
use std::sync::atomic::AtomicUsize;

// All hydration sessions together may retain one wire batch of immutable
// full frames while their network turn is free and their local workers write.
static FRAME_BYTES: AtomicUsize = AtomicUsize::new(0);
struct HeldFrame(VerifiedBody, &'static AtomicUsize);
type HydrationFrames = BTreeMap<String, HeldFrame>;

impl Drop for HeldFrame {
    fn drop(&mut self) {
        self.1.fetch_sub(self.0.as_slice().len(), Ordering::Relaxed);
    }
}

fn download(
    client: &ServerClient,
    cache: &Cache,
    batch: &[&RemoteObject],
    check: &dyn Fn() -> Result<()>,
    direct_frames: bool,
    frame_budget: &'static AtomicUsize,
) -> Result<HydrationFrames> {
    let hashes = batch
        .iter()
        .map(|object| object.hash.clone())
        .collect::<Vec<_>>();
    let expected = batch
        .iter()
        .map(|object| (object.hash.as_str(), object.size))
        .collect::<BTreeMap<_, _>>();
    let received = std::cell::RefCell::new(HydrationFrames::new());
    let accept = |body: VerifiedBody| -> Result<Option<VerifiedBody>> {
        let size = body.as_slice().len();
        if expected.get(body.digest()) != Some(&(size as u64)) {
            return Err(SyncError::new("hydration-size-mismatch", 409));
        }
        if frame_budget
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                used.checked_add(size)
                    .filter(|&total| total <= risunest_sync_wire::transfer::MAX_BATCH_BYTES)
            })
            .is_err()
        {
            return Ok(Some(body));
        }
        received
            .borrow_mut()
            .insert(body.digest().to_owned(), HeldFrame(body, frame_budget));
        Ok(None)
    };
    {
        let _turn = transfer_permit(check)?;
        let mut transfer = transfer::Transfer::new(client, cache)?.with_check(check);
        if direct_frames {
            transfer = transfer.with_hydration_frames(&accept);
        }
        transfer.download(&hashes, &[])?;
    }
    Ok(received.into_inner())
}

fn worker_check(stopped: &AtomicBool) -> Result<()> {
    if stopped.load(Ordering::Acquire) {
        Err(SyncError::new("cancelled", 409))
    } else {
        Ok(())
    }
}

// The coordinator owns SQLite catalog access and the caller's thread-local
// authority checks. The lookahead only holds verified frames or private cache files.
fn prefetch_while_installing(
    download: impl Fn(&dyn Fn() -> Result<()>) -> Result<HydrationFrames> + Sync,
    check: &dyn Fn() -> Result<()>,
    install: impl FnOnce() -> Result<()>,
) -> Result<HydrationFrames> {
    use std::{sync::mpsc, time::Duration};
    let stopped = AtomicBool::new(false);
    std::thread::scope(|scope| {
        let (sender, receiver) = mpsc::sync_channel(1);
        let stopped = &stopped;
        let download = &download;
        let Ok(worker) = crate::asset_repository::spawn_worker(scope, move || {
            let result = download(&|| worker_check(stopped));
            let _ = sender.send(result);
        }) else {
            install()?;
            return download(check);
        };
        let result = install().and_then(|()| loop {
            check()?;
            match receiver.recv_timeout(Duration::from_millis(20)) {
                Ok(result) => return result,
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(SyncError::new("hydration-unavailable", 503))
                }
            }
        });
        stopped.store(true, Ordering::Release);
        worker
            .join()
            .map_err(|_| SyncError::new("hydration-unavailable", 503))?;
        result
    })
}

// Re-register under the same hold in case a release removed the catalog rows
// while the bodies were in flight.
fn publish(
    cas: &PayloadCas,
    catalog: &mut Option<AssetObjectRegistrar>,
    root: &Path,
    staged: Vec<StagedPayload>,
    check: &dyn Fn() -> Result<()>,
) -> Result<()> {
    let _guard = lock_repository_mutation()?;
    check()?;
    let published = cas.publish_staged_batch(staged)?;
    let rows = published
        .into_iter()
        .map(|body| AssetObjectRegistration {
            object_hash: body.content_hash,
            byte_size: body.byte_size,
        })
        .collect::<Vec<_>>();
    register(catalog, root, &rows)?;
    check()
}
