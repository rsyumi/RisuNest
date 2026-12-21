use super::*;
use crate::{
    asset_repository::{job_pins::DurableCasJob, PayloadCas},
    persistent_store::{device_store::sections::PreparedSectionRows, PersistentStore},
};
use std::path::Path;

mod remote_sources;

pub(crate) struct CapturedLibrary {
    pub(crate) catalog: Catalog,
    pub(crate) repair_required: bool,
}

#[cfg(test)]
pub(crate) fn capture_library(
    store: &mut PersistentStore,
    revision: i64,
    job_directory: &Path,
    pins: &mut DurableCasJob,
    preservation: bool,
    probe: &dyn CancellationProbe,
    source_build: &str,
) -> Result<CapturedLibrary> {
    capture_library_with_ready(store, revision, job_directory, pins, preservation, false, probe, source_build, &|| Ok(()))
}

pub(crate) fn capture_library_with_ready(
    store: &mut PersistentStore,
    revision: i64,
    job_directory: &Path,
    pins: &mut DurableCasJob,
    preservation: bool,
    defer_ordinary_hashes: bool,
    probe: &dyn CancellationProbe,
    source_build: &str,
    ready: &dyn Fn() -> Result<()>,
) -> Result<CapturedLibrary> {
    capture_library_inner(store, revision, job_directory, pins, preservation, defer_ordinary_hashes, probe, source_build, None, ready)
}

/// Captures the library with `sections` as its device sections instead of this device's own.
pub(crate) fn capture_library_with_sections(
    store: &mut PersistentStore,
    revision: i64,
    job_directory: &Path,
    pins: &mut DurableCasJob,
    preservation: bool,
    probe: &dyn CancellationProbe,
    source_build: &str,
    sections: &[PreparedSectionRows],
) -> Result<CapturedLibrary> {
    capture_library_inner(store, revision, job_directory, pins, preservation, false, probe, source_build, Some(sections), &|| Ok(()))
}

fn capture_library_inner(
    store: &mut PersistentStore,
    revision: i64,
    job_directory: &Path,
    pins: &mut DurableCasJob,
    preservation: bool,
    defer_ordinary_hashes: bool,
    probe: &dyn CancellationProbe,
    source_build: &str,
    given_sections: Option<&[PreparedSectionRows]>,
    ready: &dyn Fn() -> Result<()>,
) -> Result<CapturedLibrary> {
    check(probe)?;
    let (capture,local_sections)=match given_sections {
        None => store.lww_acquire_backup_capture(revision)?,
        Some(_) => (store.lww_acquire_library_backup_capture(revision)?, Vec::new()),
    };
    let device_sections=given_sections.unwrap_or(&local_sections);
    let lease = capture.lease;
    let outcome = (|| {
        ready()?;
        #[cfg(test)] super::source_io::capture_scope().capture_ready(&lease,revision,store.lww_backup_device_revision(&lease)?);
        let mut catalog = Catalog::create(job_directory, source_build, revision)?;
        let generation = store.portable_source_generation(&lease)?;
        catalog.db.execute(
            "INSERT INTO backup_info VALUES('sourceGeneration',?1)",
            [&generation],
        )?;
        if let Err(error) = store.capture_portable_records(&lease, &mut catalog.db, probe) {
            check(probe)?;
            if !matches!(error, StoreError::Validation { .. }) {
                return Err(error.into());
            }
            if !preservation {
                return Err(Error::SourceNeedsPreservation);
            }
            // Unknown raw schema is the explicit physical SQLite salvage profile. This snapshot
            // may contain operational tables and is never eligible for normal activation.
            let source = catalog.directory.path().join("source.sqlite");
            store.capture_preservation_database(&lease, &source, probe)?;
            catalog.db.execute(
                "UPDATE backup_info SET value='source-sqlite' WHERE key='profile'",
                [],
            )?;
            catalog.add_file(
                "preserved",
                "source.sqlite",
                "{\"profile\":\"source-sqlite\"}",
                Some((&source, std::fs::metadata(&source)?.len())),
                None,
                probe,
            )?;
        }
        catalog.begin_inventory()?;
        let source_dependencies=store.capture_portable_units(&lease,&catalog.db,probe)?;
        let mut payloads=catalog.db.prepare("SELECT hash,body FROM backup_payload_spool ORDER BY hash")?;
        let mut rows=payloads.query([])?;
        while let Some(row)=rows.next()? {
            check(probe)?;
            let hash:String=row.get(0)?;
            let body:Vec<u8>=row.get(1)?;
            catalog.add_reader("unit",&hash,"{}",&mut body.as_slice(),body.len() as u64,&hash,probe)?;
        }
        drop(rows);
        drop(payloads);
        catalog.db.execute_batch("DROP TABLE backup_payload_spool")?;
        for section in device_sections {
            crate::device_backup::write_native_section(&catalog,section,probe)
                .map_err(|error| match error.code.as_str() {
                    "local-storage-full" => Error::Io(std::io::ErrorKind::StorageFull.into()),
                    "device-cancelled" => Error::Cancelled,
                    _ => Error::Io(std::io::Error::other(error.to_string())),
                })?;
        }
        let cas = PayloadCas::new(store.repository_root())?;
        let owner_manifests = catalog.owner_manifest_hashes()?;
        for (hash,size) in &source_dependencies.payloads {
            if source_dependencies.spooled_payloads.contains(hash) {continue;}
            let size=size.ok_or(Error::Invalid("original payload size is unavailable"))?;
            check(probe)?;
            if cas.stat_object(hash)? == Some(size) {
                // An archived character's references include its owner manifest, which the file
                // inventory below pins as a manifest.
                let owner = owner_manifests.contains(hash);
                let role=if owner {crate::asset_repository::job_pins::CasObjectRole::OwnerManifest} else {crate::asset_repository::job_pins::CasObjectRole::DirectObject};
                pins.pin_existing(&cas,hash,size,role)?;
                let path=cas.object_path(hash)?.ok_or(Error::Invalid("pinned backup payload disappeared"))?;
                catalog.add_pinned_file("unit",hash,"{}",&path,size,hash,probe)?;
            } else {
                // The immutable payload size is in backup_payloads. Resolve it with any aliases.
                catalog.add_file("unit", hash, "{}", None, Some(hash), probe)?;
            }
        }
        match catalog.capture_files(store, &cas, pins, preservation, defer_ordinary_hashes, probe) {
            Err(Error::Invalid("registered source payload differs")) if !preservation => {
                return Err(Error::SourceNeedsPreservation)
            }
            result => result?,
        }
        remote_sources::resolve(&catalog, store.repository_root(), &cas, probe)?;
        let validation = catalog.validate_library(probe);
        check(probe)?;
        let repair_required = match validation {
            Ok(_) => false,
            Err(Error::OwnerManifestTooLarge) if preservation => true,
            Err(
                Error::Invalid(_) | Error::Json(_) | Error::Store(StoreError::Validation { .. }),
            ) => true,
            Err(error) => return Err(error),
        };
        if repair_required {
            if !preservation {
                return Err(Error::SourceNeedsPreservation);
            }
            catalog.db.execute(
                "INSERT INTO diagnostics VALUES('source-preserved-repair-required','library')",
                [],
            )?;
        }
        Ok(CapturedLibrary {
            catalog,
            repair_required,
        })
    })();
    let release = store.release_revision(&lease);
    match (outcome, release) {
        (Ok(capture), Ok(_)) => Ok(capture),
        (Err(error), Ok(_)) => Err(error),
        (_, Err(error)) => Err(error.into()),
    }
}
