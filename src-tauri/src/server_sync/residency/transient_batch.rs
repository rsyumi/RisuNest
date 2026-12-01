use super::{RemoteObject, Result, SyncError};
use crate::server_sync::{cache::{Body, Cache}, client::ServerClient, transfer::Transfer};
use risunest_sync_wire::{transfer::{MAX_BATCH_BYTES, MAX_BATCH_OBJECTS}, validate_hash};
use std::{path::Path, sync::Arc};

/// Verified downloads owned by one job. Removing this directory never evicts a library file.
pub(crate) struct TransientBatch {
    cache: Cache,
    pub(super) directory: tempfile::TempDir,
}

impl TransientBatch {
    pub(crate) fn download(root: &Path, scratch_root: &Path, proofs: &[RemoteObject],
        check: &dyn Fn() -> Result<()>, observer: Option<Arc<dyn Fn(u64) + Send + Sync>>) -> Result<Self> {
        check()?;
        let first = proofs.first().ok_or_else(|| SyncError::new("empty-transient-batch", 409))?;
        let mut bytes = 0_u64;
        for proof in proofs {
            validate_hash(&proof.hash)?;
            if proof.context != first.context || proof.config != first.config {
                return Err(SyncError::new("transient-source-mismatch", 409));
            }
            bytes = bytes.saturating_add(proof.size);
        }
        if proofs.len() > MAX_BATCH_OBJECTS || (proofs.len() > 1 && bytes > MAX_BATCH_BYTES as u64) {
            return Err(SyncError::new("transient-batch-too-large", 409));
        }
        let _permit = super::transfer_permit(check)?;
        let directory = tempfile::Builder::new().prefix("asset-transient-").tempdir_in(scratch_root)?;
        let cache = Cache::open(directory.path())?;
        let mut hashes = Vec::with_capacity(proofs.len());
        for proof in proofs {
            check()?;
            #[cfg(test)]
            if let Some(value) = super::test_remote::body(&std::fs::canonicalize(root)?, &proof.hash) {
                if value.len() > crate::server_sync::cache::SMALL_OBJECT_BYTES {
                    return Err(SyncError::new("transient-fixture-body-too-large", 409));
                }
                if value.len() as u64 != proof.size {
                    return Err(SyncError::new("hydration-size-mismatch", 409));
                }
                if cache.put(&value)? != proof.hash {
                    return Err(SyncError::new("transfer-target-mismatch", 502));
                }
                continue;
            }
            hashes.push(proof.hash.clone());
        }
        if !hashes.is_empty() {
            let mut client = ServerClient::new(first.config.resolve(root)?)?;
            #[cfg(test)]
            crate::server_sync::client::attach_test_io(root, &mut client);
            client.resolve_identity()?;
            client.body_download_observer = observer;
            Transfer::new(&client, &cache)?.with_check(check).download(&hashes, &[])?;
        }
        Ok(Self { cache, directory })
    }

    pub(crate) fn open(&self, proof: &RemoteObject, check: &dyn Fn() -> Result<()>) -> Result<Body> {
        self.cache.verify(&proof.hash, check)?;
        if self.cache.stat_object(&proof.hash)? != Some(proof.size) {
            return Err(SyncError::new("hydration-size-mismatch", 409));
        }
        let body = self.cache.open_object(&proof.hash)?.ok_or_else(|| SyncError::new("hydration-incomplete", 502))?;
        check()?;
        Ok(body)
    }
}
