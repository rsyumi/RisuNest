use super::*;
use std::collections::{BTreeMap, VecDeque};
use std::sync::mpsc;
use std::time::{Duration, Instant};

struct Pending {
    hashes: VecDeque<String>,
    chunks: bool,
}

enum Prepared {
    Frames(Vec<u8>, Vec<String>),
    Chunk(String),
}

struct Completed {
    hashes: Vec<String>,
    raw_bytes: usize,
    elapsed: Duration,
    reply: Result<super::super::client::Reply>,
}

impl Transfer<'_> {
    pub(super) fn upload_presence(
        &self,
        hashes: &[String],
        sizes: &BTreeMap<&str, u64>,
    ) -> Result<(Vec<String>, Vec<String>)> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Missing {
            missing: Vec<String>,
        }
        let objects: Vec<_> = hashes.iter()
            .map(|hash| serde_json::json!({"hash": hash, "size": sizes[hash.as_str()].to_string()}))
            .collect();
        let (_, reply): (_, Missing) = self.client.json(
            Method::POST, "objects/missing", &[], Some(&objects), &[],
        )?;
        let requested: BTreeSet<_> = hashes.iter().collect();
        let missing: BTreeSet<_> = reply.missing.iter().collect();
        if missing.len() != reply.missing.len() || !missing.is_subset(&requested) {
            return Err(SyncError::new("invalid-missing-response", 502));
        }
        let present = hashes.iter().filter(|hash| !missing.contains(*hash)).cloned().collect();
        Ok((present, reply.missing))
    }

    pub(super) fn upload_local_frames(
        &self,
        local: &[String],
        contexts: &BTreeMap<&str, &UploadTarget>,
        sizes: &BTreeMap<&str, u64>,
        bases_pinned: bool,
    ) -> Result<()> {
        if local.is_empty() {
            return Ok(());
        }
        let mut pending = VecDeque::from([Pending {
            hashes: local.iter().cloned().collect(),
            chunks: false,
        }]);
        #[cfg(test)]
        let depth = self.frame_depth;
        #[cfg(not(test))]
        let depth = 2;
        let _activity = self.client.transferring();
        let client = self.client;
        let (sender, replies) = mpsc::channel::<Completed>();
        std::thread::scope(|scope| {
            let mut active = 0;
            let mut failures = Vec::new();
            let mut preparing = Ok(());
            let mut ready_group = None;
            while active > 0 || ready_group.is_some() || !pending.is_empty() {
                // Settle the entire outstanding set on a failure. A successful
                // reply counts only the objects assigned to its own request.
                let needs_network = matches!(ready_group, Some(Prepared::Chunk(_)))
                    || (ready_group.is_none()
                        && pending.front().is_some_and(|group| {
                            group.chunks
                                || group.hashes.front().is_some_and(|hash| {
                                    sizes[hash.as_str()].saturating_add(53)
                                        > self.frame_limit.get() as u64
                                        || (!bases_pinned && !contexts[hash.as_str()].bases.is_empty())
                                })
                        }));
                let drain = active >= depth
                    || (pending.is_empty() && ready_group.is_none())
                    || !failures.is_empty()
                    || preparing.is_err()
                    || needs_network;
                let ready = if active == 0 {
                    None
                } else if drain {
                    Some(
                        replies
                            .recv()
                            .map_err(|_| SyncError::new("frame-worker-failed", 500))?,
                    )
                } else {
                    replies.try_recv().ok()
                };
                if let Some(completed) = ready {
                    active -= 1;
                    if completed.reply.as_ref().is_ok_and(|r| r.status == 204) {
                        let rate_limit = (completed.raw_bytes as f64 * 60.0
                            / completed.elapsed.as_secs_f64().max(0.001))
                            as usize;
                        self.frame_limit.set(
                            self.frame_limit
                                .get()
                                .min(rate_limit.clamp(64 * 1024, FRAME_TARGET_BYTES)),
                        );
                        for hash in completed.hashes {
                            client.verified(sizes[hash.as_str()]);
                        }
                    } else {
                        failures.push(completed);
                    }
                    if active == 0 {
                        if let Err(error) = preparing {
                            return Err(error);
                        }
                        self.ensure_active()?;
                        for failed in failures.drain(..) {
                            self.recover_frame_request(failed, sizes, &mut pending)?;
                        }
                    }
                    continue;
                }

                preparing = (|| {
                    self.ensure_active()?;
                    let Some(prepared) = ready_group.take() else {
                        let work = pending.front_mut().expect("pending upload group");
                        ready_group =
                            Some(self.prepare_upload_group(work, contexts, sizes, bases_pinned)?);
                        if work.hashes.is_empty() {
                            pending.pop_front();
                        }
                        // Poll the first worker again after local I/O and encoding.
                        return Ok(());
                    };
                    match prepared {
                        Prepared::Chunk(hash) => {
                            let size = sizes[hash.as_str()];
                            self.upload_large(&hash, size, &contexts[hash.as_str()].bases)?;
                            client.verified(size);
                        }
                        Prepared::Frames(bytes, hashes) => {
                            if bytes.len() > self.frame_limit.get() {
                                pending.push_front(Pending {
                                    hashes: hashes.into(),
                                    chunks: false,
                                });
                                return Ok(());
                            }
                            let sender = sender.clone();
                            #[cfg(test)]
                            let hash_scope = super::super::hash_metrics::capture();
                            scope.spawn(move || {
                                #[cfg(test)]
                                let _hash_scope = super::super::hash_metrics::enter(hash_scope);
                                let raw_bytes = bytes.len();
                                let started = Instant::now();
                                let reply =
                                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                        client.frame_request(bytes)
                                    }))
                                    .unwrap_or_else(|_| {
                                        Err(SyncError::new("frame-worker-failed", 500))
                                    });
                                let _ = sender.send(Completed {
                                    hashes,
                                    raw_bytes,
                                    elapsed: started.elapsed(),
                                    reply,
                                });
                            });
                            active += 1;
                        }
                    }
                    Ok(())
                })();
                if active == 0 {
                    if let Err(error) = preparing {
                        return Err(error);
                    }
                }
            }
            self.ensure_active()
        })
    }

    fn prepare_upload_group(
        &self,
        pending: &mut Pending,
        contexts: &BTreeMap<&str, &UploadTarget>,
        sizes: &BTreeMap<&str, u64>,
        bases_pinned: bool,
    ) -> Result<Prepared> {
        let limit = self.frame_limit.get();
        let mut used = 8usize;
        let mut materialized = 0u64;
        let mut frames = Vec::new();
        let mut hashes = Vec::new();
        while let Some(target) = pending.hashes.front() {
            self.ensure_active()?;
            let size = sizes[target.as_str()];
            // The full-frame upper bound is known before reading the body.
            // Only an object alone in this group may need a larger delta input.
            if !frames.is_empty()
                && ((!bases_pinned && !contexts[target.as_str()].bases.is_empty())
                    || size.saturating_add(45) > (limit - used) as u64
                    || materialized.saturating_add(size) > 32 * 1024 * 1024)
            {
                break;
            }
            let hash = pending.hashes.pop_front().unwrap();
            if pending.chunks || size > delta::MAX_TARGET_BYTES as u64 {
                return Ok(Prepared::Chunk(hash));
            }
            let candidates =
                self.select_bases(&hash, Some(size), &contexts[hash.as_str()].bases)?;
            let use_bases = if candidates.is_empty() {
                false
            } else if bases_pinned {
                true
            } else {
                match self.pin(&candidates) {
                    Ok(()) => true,
                    Err(error) if error.status == 404 => false,
                    Err(error) => return Err(error),
                }
            };
            if !use_bases && size.saturating_add(53) > limit as u64 {
                return Ok(Prepared::Chunk(hash));
            }
            let body = self.cache.read_verified(&hash, delta::MAX_TARGET_BYTES)?;
            if body.as_slice().len() as u64 != size {
                return Err(SyncError::new("cached-object-corrupt", 409));
            }
            let mut recipe = None;
            if use_bases {
                let bases = candidates
                    .iter()
                    .map(|base| self.cache.read(base, delta::MAX_TARGET_BYTES))
                    .collect::<Result<Vec<_>>>()?;
                if let Ok(delta) = delta::create(
                    &bases.iter().map(Vec::as_slice).collect::<Vec<_>>(),
                    body.as_slice(),
                ) {
                    if delta.encoded_len()? + 64 < body.as_slice().len() {
                        recipe = Some(delta);
                    }
                }
            }
            let frame = recipe.map(Frame::Delta).unwrap_or(Frame::Full(body));
            let length = match transfer::encoded_len_verified(std::slice::from_ref(&frame)) {
                Ok(length) if length <= limit => length - 8,
                Ok(_) => return Ok(Prepared::Chunk(hash)),
                Err(_) if size >= CHUNK as u64 => return Ok(Prepared::Chunk(hash)),
                Err(error) => return Err(error.into()),
            };
            used += length;
            materialized += size;
            frames.push(frame);
            hashes.push(hash);
        }
        Ok(Prepared::Frames(encode_verified_frames(&frames)?, hashes))
    }

    fn recover_frame_request(
        &self,
        failed: Completed,
        sizes: &BTreeMap<&str, u64>,
        pending: &mut VecDeque<Pending>,
    ) -> Result<()> {
        let client = self.client;
        match failed.reply {
            Ok(reply) if super::super::client::retryable_response(&reply) => {
                let _ = client.resolve_identity();
                client.wait_transient_response(
                    reply.retry_after,
                    "server-unreachable",
                    failed.elapsed,
                )?;
            }
            Err(error) if super::super::client::is_ambiguous_transient(&error) => {
                let _ = client.resolve_identity();
                client.wait_after_ambiguous(&error, failed.elapsed)?;
            }
            Ok(reply) => return Err(response_error(reply)),
            Err(error) => return Err(error),
        }
        self.ensure_active()?;
        self.frame_limit
            .set((self.frame_limit.get() / 2).max(64 * 1024));
        let (present, absent) = self.upload_presence(&failed.hashes, sizes)?;
        self.pin(&present)?;
        for hash in present {
            client.verified(sizes[hash.as_str()]);
        }
        let max_count = (failed.hashes.len() / 2).max(1);
        for group in absent.chunks(max_count).rev() {
            pending.push_front(Pending {
                hashes: group.iter().cloned().collect(),
                chunks: failed.hashes.len() == 1,
            });
        }
        Ok(())
    }
}
