use super::{contract::*, lww_checkpoint::{self, Checkpoint, PublishedCatalog}, lww_engine::{ExternalLwwEngine, read_bytes}, lww_segment as segment, packaging::RemoteObject};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use risunest_external_storage_format::{crypto::derive_key, snapshot as wire};
use crate::persistent_store::{content_capture::ContentCaptureSink, external_capture::CapturedSnapshot, sync_selection::CaptureIdentity};
use std::{collections::{BTreeMap,BTreeSet}, io::Cursor, path::Path};
#[cfg(test)]
#[path = "lww_checkpoint_cache_tests.rs"]
mod scheduling_cache_tests;

#[cfg(test)]
pub(crate) struct CompactionBarrier { pub reached:tokio::sync::Notify, pub resume:tokio::sync::Notify }
#[cfg(test)]
impl CompactionBarrier {pub(crate) fn new()->std::sync::Arc<Self> {std::sync::Arc::new(Self{reached:tokio::sync::Notify::new(),resume:tokio::sync::Notify::new()})}}
#[cfg(test)]
static BARRIERS:std::sync::LazyLock<std::sync::Mutex<BTreeMap<String,std::sync::Arc<CompactionBarrier>>>>=std::sync::LazyLock::new(||std::sync::Mutex::new(BTreeMap::new()));
#[cfg(test)]
pub(crate) fn install_compaction_barrier(job_id:&str,barrier:std::sync::Arc<CompactionBarrier>) {assert!(BARRIERS.lock().unwrap().insert(job_id.into(),barrier).is_none());}
#[cfg(test)]
async fn pause_compaction(job_id:&str) {
    let barrier=BARRIERS.lock().unwrap().remove(job_id);
    if let Some(barrier)=barrier {barrier.reached.notify_one();barrier.resume.notified().await;}
}
#[cfg(test)]
thread_local! { static RELEASED_PART_CARRIAGE:std::cell::Cell<bool>=const {std::cell::Cell::new(false)}; }
/// Leaves plugin value parts out of checkpoints, as a released compactor does.
#[cfg(test)]
pub(crate) fn set_released_part_carriage_for_test(released:bool) {RELEASED_PART_CARRIAGE.with(|value|value.set(released));}
pub(crate) struct PublishedState {
    pub catalog: PublishedCatalog,
    pub body_spool: super::capture::BackupDependencySpool,
    pub standalone: BTreeMap<String,segment::LargeBody>,
    pub standalone_roots:BTreeMap<String,String>,
    pub asset_catalogs: Vec<wire::StoredObject>,
    pub snapshots: Vec<(RemoteObject,Checkpoint)>,
    /// The uncovered segments read, without their changes and pages.
    pub segments: Vec<(ObjectReceipt,segment::Segment)>,
    /// Every listed segment name as writer, sequence and hash.
    pub listed: Vec<(String,u64,String)>,
    /// The time bound the uncovered segments were checked against.
    pub upper: u64,
}

pub(crate) const COMPACTION_TAKEOVER: std::time::Duration=std::time::Duration::from_secs(60);

struct CompactionPins(crate::asset_repository::job_pins::DurableCasJob);
impl CompactionPins {
    fn release(&mut self)->Result<()> {
        self.0.release(crate::asset_repository::job_pins::CasReleaseOutcome::Aborted).map_err(error)
    }
}
impl Drop for CompactionPins {
    fn drop(&mut self) {
        if !self.0.is_released() && self.release().is_err() {
            crate::nlog!("warn", "Compaction asset journals await cleanup");
        }
    }
}

/// Which device compacts. The device that published last starts at once; any
/// other foreground device takes over once compaction has stayed due for the
/// takeover delay without a new retained checkpoint.
#[derive(Default)]
pub(crate) struct CompactionTurn {
    due_since:Option<(std::time::Instant,BTreeSet<String>)>,
    own_publication:Option<std::time::Instant>,
    foreign_publication:Option<std::time::Instant>,
}
impl CompactionTurn {
    pub(crate) fn published(&mut self,at:std::time::Instant) {self.own_publication=Some(at)}
    pub(crate) fn observed_foreign(&mut self,at:std::time::Instant) {self.foreign_publication=Some(at)}
    /// `due` names the retained checkpoints when compaction is due.
    pub(crate) fn ready(&mut self,due:Option<BTreeSet<String>>,now:std::time::Instant)->bool {
        let Some(coverage)=due else {self.due_since=None;return false};
        if self.due_since.as_ref().is_none_or(|(_,since)|*since!=coverage) {self.due_since=Some((now,coverage));}
        let last=self.own_publication.is_some_and(|own|self.foreign_publication.is_none_or(|foreign|own>=foreign));
        last || self.due_since.as_ref().is_some_and(|(since,_)|now.saturating_duration_since(*since)>=COMPACTION_TAKEOVER)
    }
}

/// The directory one maintenance round stages its compaction in. It is removed
/// when the round drops it, and startup removes what a crash left behind.
pub(crate) fn maintenance_directory(root:&Path)->Result<tempfile::TempDir> {
    super::leftovers::managed_scratch(root,"lww-maintenance-")
}

fn maintenance_due<C:lww_checkpoint::Covering>(checkpoints:&[C],segments:&[ObjectReceipt])->Result<bool> {
    let retained=lww_checkpoint::retained(checkpoints)?;
    if retained.len()>1 {return Ok(true);}
    let checkpoints=checkpoints.iter().filter(|checkpoint|retained.contains(checkpoint.snapshot_id()));
    let mut coverage=super::lww_checkpoint::Coverage::new();
    for checkpoint in checkpoints {
        for (writer,prefix) in checkpoint.covered_prefixes() {
            let current=coverage.entry(writer.clone()).or_insert(risunest_sync_wire::stamp::DecimalU64(0));
            *current=(*current).max(*prefix);
        }
    }
    let mut unique=BTreeMap::new();let mut bytes=0u64;let mut count=0usize;
    for receipt in segments {
        let name=receipt.locator.object.rsplit('/').next().ok_or_else(segment::corrupt)?;
        let (writer,seq,hash)=parse_segment_object_id(name)?;
        if let Some(previous)=unique.insert((writer.to_owned(),seq),hash.to_owned()) {
            if previous!=hash {return Err(segment::corrupt());}
            continue;
        }
        if seq<=coverage.get(writer).map(|prefix|prefix.0).unwrap_or(0) {continue;}
        count=count.checked_add(1).ok_or_else(segment::corrupt)?;
        bytes=bytes.checked_add(receipt.byte_length).ok_or_else(segment::corrupt)?;
    }
    Ok(count>=100 || bytes>=64*1024*1024)
}
impl PublishedState {
    /// The listed segments the published state covers.
    pub(crate) fn covered(&self)->Vec<(String,u64,String)> {
        self.listed.iter().filter(|(writer,seq,_)|self.catalog.coverage.get(writer).is_some_and(|prefix|*seq<=prefix.0)).cloned().collect()
    }
    pub(crate) fn require_complete(&self)->Result<()> {
        if self.segments.iter().any(|(_,segment)|self.catalog.coverage.get(&segment.writer_id).copied().unwrap_or(risunest_sync_wire::stamp::DecimalU64(0))<segment.seq) {
            return Err(ProviderError::new(ErrorKind::PreconditionFailed));
        }
        Ok(())
    }
}fn error(error: impl std::fmt::Display) -> ProviderError { segment::corrupt().caused(&error) }

struct PublishedProbe<'a>(&'a Cancellation);
impl crate::local_backup::CancellationProbe for PublishedProbe<'_> {
    fn is_cancelled(&self)->bool {self.0.check().is_err()}
}

fn live_published_objects(state:&PublishedState,capture:&mut super::capture::CaptureCatalog,anchor:Option<&str>,directory:&Path,cancel:&Cancellation)
    ->Result<(BTreeSet<String>,bool)> {
    use crate::persistent_store::external_capture::{original_unit_dependency_inventory_with_ranges,published_json_asset_roots,published_string_asset_roots,verified_string_control,BackupBodyRole};
    use risunest_sync_wire::unit::UnitValue;
    let mut live=BTreeSet::new();let mut conservative=false;let mut controls=BTreeMap::new();let mut emitted=BTreeSet::new();
    let mut aliases=BTreeSet::new();let mut legacy=BTreeSet::new();let mut inlays=BTreeSet::new();
    fn collect(roots:crate::asset_repository::migration_gc::AssetRootSet,live:&mut BTreeSet<String>,conservative:&mut bool,legacy:&mut BTreeSet<String>,inlays:&mut BTreeSet<String>) {
        live.extend(roots.object_hashes);live.extend(roots.manifest_hashes);
        *conservative|=roots.retain_all_objects || !roots.blockers.is_empty() || !roots.cold_keys.is_empty();
        legacy.extend(roots.legacy_asset_keys);inlays.extend(roots.inlay_ids);
    }
    state.catalog.visit_changes(&mut |change| {
        cancel.check()?;
        // The format level unit references no object.
        if matches!(change.value,UnitValue::Deleted) || risunest_sync_wire::library_format::is_key(&change.key) {return Ok(())}
        if !crate::persistent_store::lww::lww_known_unit_key(&change.key) {conservative=true;}
        if let UnitValue::Inline{bytes}=&change.value {
            let bytes=URL_SAFE_NO_PAD.decode(bytes).map_err(error)?;
            let parts=change.key.components();
            if matches!(parts[0].as_str(),"asset"|"inlay") {aliases.insert((parts[0].clone(),parts[1].clone()));}
            collect(published_json_asset_roots(&bytes).map_err(error)?,&mut live,&mut conservative,&mut legacy,&mut inlays);
        }
        let plugin=change.key.components()[0]=="plugin-local";
        let units=BTreeMap::from([(change.key,change.value)]);
        let mut inventory=original_unit_dependency_inventory_with_ranges(&units,&|hash|state.body_spool.control(hash),
            &|_|Ok(None),&mut |hash| {
                let Some(mut input)=state.body_spool.control_reader(hash)? else { return Ok(None); };
                let length=input.len() as u64;
                Ok(verified_string_control(&mut input,hash,length,"native_backup_large_unit_source")?.then_some(length))
            },&PublishedProbe(cancel),&mut |hash,bytes,role| {
                if role!=BackupBodyRole::Control {return Err(crate::persistent_store::StoreError::Validation{message:"Published control role differs".into()})}
                emitted.insert(hash.to_owned());capture.object(hash,bytes)?;
                if let Some(anchor)=anchor {capture.reference(anchor,hash,bytes.len() as u64)?;}Ok(())
            },&mut |roots| {
                collect(roots,&mut live,&mut conservative,&mut legacy,&mut inlays);
                Ok(())
            }).map_err(error)?;
        // The parts of a structured plugin value are carried as controls, not assets.
        // A part the repository no longer holds stays out, and receivers leave its value out.
        let parts=if plugin {std::mem::take(&mut inventory.payloads)} else {BTreeMap::new()};
        for part in parts.into_keys() {
            #[cfg(test)]
            if RELEASED_PART_CARRIAGE.with(std::cell::Cell::get) {continue}
            if emitted.contains(&part) {continue}
            let Some(mut input)=state.body_spool.control_reader(&part).map_err(error)? else {continue};
            emitted.insert(part.clone());
            let length=input.len() as u64;
            capture.object_reader(&part,&mut input,length).map_err(error)?;
            if let Some(anchor)=anchor {capture.reference(anchor,&part,length).map_err(error)?;}
        }
        controls.extend(inventory.controls);
        live.extend(inventory.payloads.into_keys());
        // A content body can carry references that metadata alone cannot interpret.
        conservative|=!inventory.record_payloads.is_empty();
        Ok(())
    })?;
    for (hash,size) in controls {
        cancel.check()?;
        if let Some(mut input)=state.body_spool.control_reader(&hash).map_err(error)? {
            if let Some(roots)=published_string_asset_roots(&mut input,&hash,size).map_err(error)? {
                capture.object_reader(&hash,&mut input,size).map_err(error)?;
                if let Some(anchor)=anchor {capture.reference(anchor,&hash,size).map_err(error)?;}
                collect(roots,&mut live,&mut conservative,&mut legacy,&mut inlays);
                continue;
            }
        }
        let bytes=state.body_spool.control(&hash).map_err(error)?;
        if let Some(bytes)=bytes {
            if bytes.len() as u64!=size {return Err(segment::corrupt())}
            capture.object(&hash,&bytes).map_err(error)?;
            if let Some(anchor)=anchor {capture.reference(anchor,&hash,size).map_err(error)?;}
            collect(published_json_asset_roots(&bytes).map_err(error)?,&mut live,&mut conservative,&mut legacy,&mut inlays);
        } else if !emitted.contains(&hash) {return Err(segment::corrupt())}
    }
    conservative|=legacy.into_iter().any(|key|!aliases.contains(&("asset".into(),key)))
        || inlays.into_iter().any(|key|!aliases.contains(&("inlay".into(),key)));
    let cas=crate::asset_repository::PayloadCas::new(directory).map_err(error)?;
    for hash in &live {
        cancel.check()?;
        if let Some(bytes)=state.body_spool.payload(hash).map_err(error)? {
            let prepared=cas.prepare_bytes(&bytes).map_err(error)?;
            if prepared.content_hash!=*hash {return Err(segment::corrupt())}
            if let Some(anchor)=anchor {capture.reference(anchor,hash,prepared.byte_size).map_err(error)?;}
        }
    }
    Ok((live,conservative))
}
/// The snapshots one connection already classified, keyed by the receipt that
/// names their bytes. An ordinary snapshot is kept as not a checkpoint.
#[derive(Default)]
pub(crate) struct CheckpointSummaries {
    scope:String,
    classified:BTreeMap<ReceiptKey,Option<lww_checkpoint::CheckpointSummary>>,
    revision:u64,
}
impl CheckpointSummaries {
    pub(crate) fn invalidate(&mut self) {
        self.revision=self.revision.wrapping_add(1);
        self.scope.clear();
        self.classified.clear();
    }
}
type ReceiptKey=(String,Option<String>,String,u64,Option<String>);
fn receipt_key(receipt:&ObjectReceipt)->ReceiptKey {
    (receipt.locator.connection_identity.clone(),receipt.locator.collection.clone(),receipt.locator.object.clone(),
        receipt.byte_length,receipt.version.as_ref().map(|version|version.0.clone()))
}
impl ExternalLwwEngine {
    /// The retained checkpoints when compaction is due.
    #[cfg(test)]
    pub(crate) async fn maintenance_needed(&self,cancel:&Cancellation)->Result<Option<BTreeSet<String>>> {
        self.maintenance_needed_cached(&Default::default(),cancel).await
    }
    /// `maintenance_needed` reading only the snapshots `cache` has not classified.
    pub(crate) async fn maintenance_needed_cached(&self,cache:&tokio::sync::Mutex<CheckpointSummaries>,cancel:&Cancellation)->Result<Option<BTreeSet<String>>> {
        let checkpoints=self.checkpoint_summaries(cache,cancel).await?;
        if !maintenance_due(&checkpoints,&self.listing(cancel).await?)? {return Ok(None)}
        Ok(Some(lww_checkpoint::retained(&checkpoints)?))
    }
    /// Every published checkpoint's summary. Only a snapshot whose receipt
    /// `cache` has not classified is read.
    pub(crate) async fn checkpoint_summaries(&self,cache:&tokio::sync::Mutex<CheckpointSummaries>,cancel:&Cancellation)->Result<Vec<lww_checkpoint::CheckpointSummary>> {
        let scope=format!("{}\n{}\n{}",self.target_scope(),self.repository.repository_id,self.descriptor.repository_id);
        let (revision,known)={
            let mut cache=cache.lock().await;
            cancel.check()?;
            if cache.scope!=scope {cache.invalidate();cache.scope=scope.clone();}
            cache.revision=cache.revision.wrapping_add(1);
            (cache.revision,cache.classified.clone())
        };
        let mut classified=BTreeMap::new();let mut output=Vec::new();
        for receipt in self.checkpoint_receipts(cancel).await? {
            receipt.locator.validate_for(&self.repository)?;
            let key=receipt_key(&receipt);
            // An incomplete receipt is never answered from the cache, so it is refused.
            let cached=if receipt.complete {known.get(&key).cloned()} else {None};
            let summary=match cached {
                Some(summary)=>summary,
                None=>self.classified_checkpoint(&receipt,cancel).await?.map(|(_,checkpoint)|lww_checkpoint::CheckpointSummary::of(&checkpoint)),
            };
            output.extend(summary.clone());
            classified.insert(key,summary);
        }
        cancel.check()?;
        let mut cache=cache.lock().await;
        if cache.scope==scope && cache.revision==revision {cache.classified=classified;}
        Ok(output)
    }
    pub(super) async fn refresh_packed_sources(&self,sources:&[super::lww_residency::PackedSource],directory:&Path,cancel:&Cancellation)->Result<Vec<super::lww_residency::PackedSource>> {
        let mut wanted=BTreeMap::new();
        for source in sources {
            if source.library_id!=self.library || source.connection_id!=self.connection_id || source.connection_root!=self.connection_root {
                return Err(segment::corrupt());
            }
            if wanted.insert(source.hash.clone(),source.byte_length).is_some() {return Err(segment::corrupt());}
        }
        let mut checkpoints=self.checkpoints(cancel).await?.into_iter().map(|(_,checkpoint)|checkpoint).collect::<Vec<_>>();
        let retained=lww_checkpoint::retained(&checkpoints)?;
        checkpoints.sort_by(|a,b|a.snapshot_id.cmp(&b.snapshot_id));
        let mut refreshed=BTreeMap::new();let mut catalogs=BTreeMap::new();
        for checkpoint in checkpoints.iter().filter(|checkpoint|retained.contains(&checkpoint.snapshot_id)) {
            for catalog in std::iter::once(&checkpoint.library.asset_catalog).chain(&checkpoint.asset_catalogs) {
                cancel.check()?;
                if let Some(previous)=catalogs.insert(catalog.header.object_id.clone(),catalog.clone()) {
                    if previous!=*catalog {return Err(segment::corrupt());}
                    continue;
                }
                let object=RemoteObject::from_stored(catalog,&self.repository)?;
                let (entries,packs,_)=super::snapshot_restore::read_catalog(&object,wire::CatalogKind::Assets,&self.root_key,
                    directory,self.provider.as_ref(),&self.repository,cancel).await?;
                for entry in entries {
                    let hash=hex::encode(entry.content_sha256);
                    let Some(size)=wanted.get(&hash) else {continue;};
                    if *size!=entry.byte_length {return Err(segment::corrupt());}
                    let selected=entry.chunks.iter().map(|chunk|chunk.pack_id.as_str()).collect::<BTreeSet<_>>();
                    let references=packs.iter().filter(|(id,_)|selected.contains(id.as_str())).map(|(_,pack)|pack.stored(&self.repository)).collect::<Result<Vec<_>>>()?;
                    let source=super::lww_residency::PackedSource {hash:hash.clone(),byte_length:entry.byte_length,library_id:self.library.clone(),
                        connection_id:self.connection_id.clone(),connection_root:self.connection_root.clone(),protected_snapshot:checkpoint.snapshot_id.clone(),
                        catalog:catalog.clone(),chunks:entry.chunks,packs:references};
                    super::lww_residency::validate_packed_source(&source,&self.repository)?;
                    refreshed.entry(hash).or_insert(source);
                }
            }
        }
        sources.iter().map(|source|refreshed.remove(&source.hash).ok_or_else(||ProviderError::new(ErrorKind::NotFound))).collect()
    }
    async fn compact_asset_catalogs(&self,mut roots:Vec<wire::StoredObject>,live:&BTreeSet<String>,conservative:bool,
        directory:&Path,limits:super::packaging::PackageLimits,journal:&mut super::journal::TransferJournal,
        cancel:&Cancellation,protection:Option<(&super::leases::LeaseOwner,&super::leases::LeaseContext<'_>)>)
        ->Result<(Vec<wire::StoredObject>,Option<CompactionPins>)> {
        use super::packaging::{EntryPlan,AssetCatalogSource};
        use crate::asset_repository::job_pins::{DurableCasJob,CasJobKind,CasObjectRole};
        if conservative {return Ok((roots,None))}
        let format_repository_id=segment::format_repository_id(&self.repository.repository_id);
        roots.sort_by(|a,b|a.header.object_id.cmp(&b.header.object_id));
        roots.dedup_by(|a,b|a.header.object_id==b.header.object_id);
        let mut plans=BTreeMap::<String,EntryPlan>::new();let mut sources=BTreeMap::new();
        let mut pack_chunks=BTreeMap::<(String,u64), (wire::StoredChunk,bool)>::new();let mut pack_sizes=BTreeMap::new();
        for root in roots {
            cancel.check()?;
            let remote=RemoteObject::from_stored(&root,&self.repository)?;
            let (entries,packs,_)=super::snapshot_restore::read_catalog(&remote,wire::CatalogKind::Assets,
                &self.root_key,&directory.join("asset-inputs"),self.provider.as_ref(),&self.repository,cancel).await?;
            for (id,pack) in &packs {
                if pack_sizes.insert(id.clone(),pack.plaintext_length).is_some_and(|old|old!=pack.plaintext_length) {return Err(segment::corrupt())}
            }
            for entry in entries {
                let hash=hex::encode(entry.content_sha256);let retained=live.contains(&hash);
                for chunk in &entry.chunks {
                    let item=pack_chunks.entry((chunk.pack_id.clone(),chunk.offset)).or_insert((chunk.clone(),false));
                    if item.0!=*chunk {return Err(segment::corrupt())}item.1|=retained;
                }
                if !retained {continue}
                let ids=entry.chunks.iter().map(|chunk|chunk.pack_id.as_str()).collect::<BTreeSet<_>>();
                let selected=packs.iter().filter(|(id,_)|ids.contains(id.as_str())).map(|(_,pack)|pack.clone()).collect::<Vec<_>>();
                let plan=EntryPlan{kind:entry.kind,key:entry.key,content_sha256:hash.clone(),byte_length:entry.byte_length,
                    chunks:entry.chunks,packs:selected};
                plan.validate(&format_repository_id,&self.repository)?;
                if let Some(old)=plans.get(&hash) {
                    if old.byte_length!=plan.byte_length {return Err(segment::corrupt())}continue;
                }
                let source=super::lww_residency::PackedSource{hash:hash.clone(),byte_length:plan.byte_length,
                    library_id:self.library.clone(),connection_id:self.connection_id.clone(),connection_root:self.connection_root.clone(),
                    protected_snapshot:remote.object_id.clone(),catalog:root.clone(),chunks:plan.chunks.clone(),
                    packs:plan.packs.iter().map(|pack|pack.stored(&self.repository)).collect::<Result<Vec<_>>>()?};
                sources.insert(hash.clone(),source);plans.insert(hash,plan);
            }
        }
        let mut pack_live=pack_sizes.into_iter().map(|(id,size)|(id,(size,0u64))).collect::<BTreeMap<_,_>>();
        for ((pack,_),(chunk,retained)) in pack_chunks {
            let item=pack_live.get_mut(&pack).ok_or_else(segment::corrupt)?;
            if retained {item.1=item.1.checked_add(chunk.stored_length).ok_or_else(segment::corrupt)?;}
            if item.1>item.0 {return Err(segment::corrupt())}
        }
        let sparse=pack_live.into_iter().filter_map(|(id,(total,live))|if live<total-live {Some(id)}else{None}).collect::<BTreeSet<_>>();
        let cas=crate::asset_repository::PayloadCas::new(&self.connection_root).map_err(error)?;
        let mut repack=Vec::new();
        for group in super::lww_residency::packed_body_groups(sources.into_values().collect(),&BTreeSet::new()) {
            if !group.iter().any(|source|source.chunks.iter().any(|chunk|sparse.contains(&chunk.pack_id))) {continue}
            let mut available=true;
            for source in &group {
                if cas.stat_object(&source.hash).map_err(error)?.is_none_or(|size|size!=source.byte_length) {available=false;break}
            }
            if available {repack.extend(group)}
        }
        let mut pins=None;
        if !repack.is_empty() {
            let id=journal.job_id();
            let mut job=CompactionPins(match DurableCasJob::open(&self.connection_root,id) {
                Ok(job)=>job,Err(failure) if failure.kind()==std::io::ErrorKind::NotFound=>DurableCasJob::begin(&self.connection_root,id,
                    CasJobKind::OfficialPublicationOrExportPreparation,crate::asset_repository::job_pins::CasJobOwner::external_compaction(id),self.renewable_upper(cancel).await? as i64).map_err(error)?,
                Err(failure)=>return Err(error(failure)),
            });
            #[cfg(test)] tests::run_pin_hook(id,false);
            job.0.pin_existing_batch(&cas,&repack.iter().map(|source|(source.hash.clone(),source.byte_length,CasObjectRole::DirectObject)).collect::<Vec<_>>()).map_err(error)?;
            pins=Some(job);
            #[cfg(test)] tests::run_pin_hook(id,true);
        }
        let mut catalogs=Vec::new();
        if !repack.is_empty() {
            let sources=repack.into_iter().map(|source| {
                plans.remove(&source.hash);AssetCatalogSource{content_hash:source.hash.clone(),byte_length:source.byte_length,
                    source:super::content_store::ObjectSource::Library(source.hash)}
            }).collect();
            let completed=super::packaging::package_and_upload_asset_catalog(sources,&self.connection_root,
                &directory.join("asset-repack"),&self.root_key,limits,journal,self.provider.as_ref(),&self.repository,
                &self.provider.preparation_progress(),cancel,protection).await?;
            catalogs.push(completed.catalog);
        }
        if !plans.is_empty() {
            let completed=super::packaging::carry_asset_catalog(plans.into_values().collect(),&self.connection_root,
                &directory.join("asset-carry"),&self.root_key,limits,journal,self.provider.as_ref(),&self.repository,cancel).await?;
            catalogs.push(completed.catalog);
        }
        Ok((catalogs,pins))
    }
    pub(crate) async fn stage_published_objects(&self,store:&mut crate::persistent_store::PersistentStore,state:&mut PublishedState,directory:&Path,cancel:&Cancellation)->Result<()> {
        let root=store.external_lww_root();
        let cas=crate::asset_repository::PayloadCas::new(&root).map_err(error)?;
        let staged=state.body_spool.visit_ranged(&mut |hash,bytes,length,role| {
            if cancel.check().is_err() {return Err(crate::persistent_store::StoreError::Validation{message:"Published source staging cancelled".into()});}
            match role {
                crate::persistent_store::external_capture::BackupBodyRole::Control=>store.lww_put_object_reader(hash,bytes,length)?,
                crate::persistent_store::external_capture::BackupBodyRole::Payload=>if cas.stat_object(hash)?.is_none() {
                    let mut buffer=Vec::new(); std::io::Read::read_to_end(bytes,&mut buffer)?;
                    store.lww_put_managed_object(hash,&buffer)?;
                },
            }
            Ok(())
        });
        cancel.check()?;
        staged.map_err(error)?;
        for (hash,body) in &state.standalone {
            if cas.stat_object(hash).map_err(error)?.is_none() {
                super::lww_residency::register(&root,&super::lww_residency::Source {hash:hash.clone(),library_id:self.library.clone(),connection_id:self.connection_id.clone(),connection_root:self.connection_root.clone(),protected_segment:state.standalone_roots.get(hash).cloned().ok_or_else(segment::corrupt)?,body:body.clone()})?;
            }
        }
        let mut seen=BTreeSet::new();
        let retained=lww_checkpoint::retained(&state.snapshots.iter().map(|(_,snapshot)|snapshot.clone()).collect::<Vec<_>>())?;
        for (snapshot,document) in &state.snapshots {
            if !retained.contains(&document.snapshot_id) {continue;}
            let mut catalogs=document.asset_catalogs.clone(); catalogs.push(document.library.asset_catalog.clone());
            for catalog in catalogs {
                if !seen.insert(catalog.header.object_id.clone()) {continue;}
                let object=RemoteObject::from_stored(&catalog,&self.repository)?;
                let (entries,packs,_)=super::snapshot_restore::read_catalog(&object,wire::CatalogKind::Assets,&self.root_key,directory,self.provider.as_ref(),&self.repository,cancel).await?;
                let mut sources=Vec::new();
                for entry in entries {
                    let hash=hex::encode(entry.content_sha256);
                    if cas.stat_object(&hash).map_err(error)?.is_some() {continue;}
                    let selected=entry.chunks.iter().map(|c|c.pack_id.as_str()).collect::<BTreeSet<_>>();
                    let packs=packs.iter().filter(|(id,_)|selected.contains(id.as_str())).map(|(_,pack)|pack.stored(&self.repository)).collect::<Result<Vec<_>>>()?;
                    sources.push(super::lww_residency::PackedSource {hash,byte_length:entry.byte_length,library_id:self.library.clone(),connection_id:self.connection_id.clone(),connection_root:self.connection_root.clone(),protected_snapshot:snapshot.object_id.clone(),catalog:catalog.clone(),chunks:entry.chunks,packs});
                    if sources.len()==super::lww_residency::PACKED_REGISTRATION_BATCH {
                        super::lww_residency::register_packed_many(&root,&std::mem::take(&mut sources),&self.repository)?;
                    }
                }
                super::lww_residency::register_packed_many(&root,&sources,&self.repository)?;
            }
        }
        for (receipt,document) in &state.segments {
            let protected_segment=receipt.locator.object.rsplit('/').next().ok_or_else(segment::corrupt)?;
            super::snapshot_restore::admit_asset_catalogs(&document.asset_catalogs,store,&self.target_scope(),&self.library,
                protected_segment,&self.connection_id,&self.connection_root,&self.root_key,
                self.provider.as_ref(),&self.repository,cancel).await?;
        }
        Ok(())
    }
    pub(crate) async fn snapshot_listing(&self,cancel:&Cancellation) -> Result<Vec<ObjectReceipt>> {
        Ok(self.checkpoints(cancel).await?.into_iter().map(|(object,_)|object.receipt).collect())
    }
    /// Every published checkpoint, each read once.
    pub(crate) async fn checkpoints(&self,cancel:&Cancellation) -> Result<Vec<(RemoteObject,Checkpoint)>> {
        let mut output=Vec::new();
        for receipt in self.checkpoint_receipts(cancel).await? {
            if let Some(found)=self.classified_checkpoint(&receipt,cancel).await? {output.push(found);}
        }
        Ok(output)
    }
    pub(crate) async fn checkpoint_receipts(&self,cancel:&Cancellation) -> Result<Vec<ObjectReceipt>> {
        let mut output=Vec::new(); let mut cursor=None; let mut visited=BTreeSet::new();
        loop {
            let page=self.provider.list_objects(&self.repository,Collection::Checkpoints,cursor.as_deref(),super::lww_engine::LISTING_PAGE,cancel).await?;
            output.extend(page.objects);
            match page.next_cursor { Some(next) => { if !visited.insert(next.clone()) { return Err(segment::corrupt()); } cursor=Some(next); }, None=>break }
        }
        Ok(output)
    }
    #[cfg(test)]
    pub(crate) async fn checkpoint(&self,receipt:&ObjectReceipt,cancel:&Cancellation)->Result<(RemoteObject,Checkpoint)> {self.classified_checkpoint(receipt,cancel).await?.ok_or_else(segment::corrupt)}
    pub(super) async fn classified_checkpoint(&self, receipt:&ObjectReceipt,cancel:&Cancellation) -> Result<Option<(RemoteObject,Checkpoint)>> {
        receipt.locator.validate_for(&self.repository)?;
        let bytes=read_bytes(self.provider.as_ref(),&self.repository,&receipt.locator,cancel).await?;
        let (advertised,_)=wire::read_public_header(&mut Cursor::new(&bytes)).map_err(error)?;
        if !advertised.object_id.starts_with("snapshot-") {
            let (reference,document)=lww_checkpoint::open(&bytes,receipt,&self.repository,&self.root_key)?;
            if document.library_id!=self.library {return Err(segment::corrupt());}
            return Ok(Some((reference,document)));
        }
        let repository_id=self.descriptor.repository_id.as_str();
        if advertised.repository_id!=repository_id
            || !matches!(advertised.role,wire::ObjectRole::SyncState|wire::ObjectRole::BackupBundle) {return Err(segment::corrupt())}
        let key=derive_key(&self.root_key,repository_id,"metadata").map_err(error)?;
        let mut plaintext=Vec::new();
        let header=wire::open_envelope(&mut Cursor::new(&bytes),&mut plaintext,&key,wire::MAX_METADATA_BYTES as u64).map_err(error)?;
        if header!=advertised || receipt.byte_length!=bytes.len() as u64 || !receipt.complete {return Err(segment::corrupt());}
        let backup=super::control::SnapshotView::read(&plaintext,header.role,repository_id)?;
        if header.object_id!=format!("snapshot-{}",backup.snapshot_id) {return Err(segment::corrupt());}
        Ok(None)
    }
    /// The published state from the retained checkpoints and the segments
    /// above their coverage. Covered segments are never read: their versions
    /// were checked when they were published or received, and the versions
    /// this device recorded join the checkpoint winners as the history the
    /// uncovered segments are checked against.
    pub(crate) async fn published_state(&self,store:&mut crate::persistent_store::PersistentStore,directory:&Path,cancel:&Cancellation) -> Result<PublishedState> {
        std::fs::create_dir_all(directory).map_err(error)?;
        let mut catalog=PublishedCatalog::create(&directory.join("published.sqlite"))?;
        let snapshots=self.checkpoints(cancel).await?;
        let retained=lww_checkpoint::retained(&snapshots.iter().map(|(_,s)|s.clone()).collect::<Vec<_>>())?;
        let mut body_spool=super::capture::BackupDependencySpool::new(directory).map_err(error)?;
        let mut standalone=BTreeMap::new(); let mut standalone_roots=BTreeMap::new(); let mut asset_catalogs=Vec::new();
        for (index,(root,snapshot)) in snapshots.iter().enumerate() {
            if !retained.contains(&snapshot.snapshot_id) { continue; }
            let data=RemoteObject::from_stored(&snapshot.library.record_catalog,&self.repository)?;
            let stage=directory.join(format!("c{index}"));
            let (records,objects)=super::snapshot_restore::download_checkpoint_data(&data,&stage,&self.root_key,Some(&super::runtime::connection_directory(&self.connection_root,&self.connection_id).join("package-cache")),self.provider.as_ref(),&self.repository,&super::phase_progress::PhaseProgress::silent(),cancel).await?;
            let mut proof=PublishedCatalog::create(&stage.join("proof.sqlite"))?;
            let content=super::content_store::ContentStore::open(&stage.join("external-storage")).map_err(error)?;
            for record in records {
                cancel.check()?;
                if record.byte_length > risunest_sync_wire::MAX_METADATA_BYTES as u64 {return Err(segment::corrupt());}
                let body=content.read_all(&record.content_hash).map_err(error)?;
                let change:crate::persistent_store::lww::Change=risunest_sync_wire::canonical::decode(&body,risunest_sync_wire::MAX_METADATA_BYTES).map_err(error)?;
                if record.key!=change.key.as_str() { return Err(segment::corrupt()); }
                self.require_readable_format(std::slice::from_ref(&change))?;
                proof.merge(&change)?; catalog.merge(&change)?;
            }
            if proof.identity()?!=snapshot.state_identity { return Err(segment::corrupt()); }
            for object in objects {
                cancel.check()?;
                if !matches!(&object.source, super::content_store::ObjectSource::Captured(_) | super::content_store::ObjectSource::File(_)) { return Err(segment::corrupt()); }
                let mut input=content.open_source(&object.source).map_err(error)?;
                if body_spool.push_ranged_control(&object.content_hash,&mut input,object.byte_length).map_err(error)? { continue; }
                let bytes=match object.source { super::content_store::ObjectSource::Captured(hash)=>content.read_all(&hash).map_err(error)?, super::content_store::ObjectSource::File(path)=>std::fs::read(path).map_err(error)?, _=>return Err(segment::corrupt()) };
                if bytes.len() as u64!=object.byte_length || segment::digest(&bytes)!=object.content_hash { return Err(segment::corrupt()); }
                body_spool.push(&object.content_hash,&bytes,crate::persistent_store::external_capture::BackupBodyRole::Control).map_err(error)?;
            }
            catalog.include_prefixes(&snapshot.covered_prefixes);
            asset_catalogs.push(snapshot.library.asset_catalog.clone());
            asset_catalogs.extend(snapshot.asset_catalogs.clone());
            for (hash,source) in &snapshot.standalone_bodies { standalone.insert(hash.clone(),source.clone()); standalone_roots.insert(hash.clone(),root.object_id.clone()); }
        }
        let checkpoint_coverage=catalog.coverage.clone();
        let groups=super::lww_engine::segment_groups(self.listing(cancel).await?)?;
        let listed=groups.iter().map(|((writer,seq),(hash,_))|(writer.clone(),*seq,hash.clone())).collect::<Vec<_>>();
        let mut segments=Vec::new();
        let mut history=PublishedCatalog::create(&directory.join("history.sqlite"))?;
        catalog.visit_changes(&mut |change|history.merge(&change))?;
        let mut conflict=false;
        store.external_lww_visit_versions(&self.target_scope(),&mut |key,stamp,identity| {
            if history.add_version(key,stamp,identity).is_err() {conflict=true;}
            Ok(())
        }).map_err(super::lww_engine::store_error)?;
        if conflict {return Err(segment::corrupt());}
        let upper=self.renewable_upper(cancel).await?.checked_add(300_000).ok_or_else(segment::corrupt)?;
        for (index,((writer,seq),(hash,receipt))) in groups.into_iter().enumerate() {
            if seq<=checkpoint_coverage.get(&writer).map_or(0,|prefix|prefix.0) {continue;}
            let bytes=read_bytes(self.provider.as_ref(),&self.repository,&receipt.locator,cancel).await?;
            if segment::digest(&bytes)!=hash { return Err(segment::corrupt()); }
            let mut payload=segment::open(&bytes,&self.library,&writer,seq,&self.root_key)?;
            drop(bytes);
            self.require_readable_format(&payload.changes)?;
            for change in &payload.changes { if change.stamp.physical_ms.0>upper { return Err(super::clock::future_change("compaction",change.stamp.physical_ms.0,upper)); } history.merge(change)?; }
            if catalog.include_segment(&payload)? {
                for (hash,bytes) in &payload.message_pages { body_spool.push(hash,&URL_SAFE_NO_PAD.decode(bytes).map_err(error)?,crate::persistent_store::external_capture::BackupBodyRole::Control).map_err(error)?; }
                let controls=super::snapshot_restore::download_control_catalogs(&payload.data_catalogs,
                    &directory.join(format!("s{index}")),&self.root_key,Some(&super::runtime::connection_directory(&self.connection_root,&self.connection_id).join("package-cache")),self.provider.as_ref(),&self.repository,cancel).await?;
                for control in controls {
                    let super::content_store::ObjectSource::File(path)=control.source else {return Err(segment::corrupt());};
                    let mut input=crate::trust_boundary::open_regular_source(&path).map_err(error)?;
                    if body_spool.push_ranged_control(&control.content_hash,&mut input,control.byte_length).map_err(error)? { continue; }
                    let bytes=std::fs::read(path).map_err(error)?;
                    if bytes.len() as u64!=control.byte_length {return Err(segment::corrupt());}
                    body_spool.push(&control.content_hash,&bytes,crate::persistent_store::external_capture::BackupBodyRole::Control).map_err(error)?;
                }
                asset_catalogs.extend(payload.asset_catalogs.clone());
                for (body_hash,source) in &payload.large_bodies { standalone.insert(body_hash.clone(),source.clone()); standalone_roots.insert(body_hash.clone(),super::contract::segment_object_id(&payload.writer_id,payload.seq.0,&hash)?); }
            }
            payload.message_pages.clear();
            payload.changes.clear();
            segments.push((receipt,payload));
        }
        body_spool.seal().map_err(error)?;
        Ok(PublishedState {catalog,body_spool,standalone,standalone_roots,asset_catalogs,snapshots,segments,listed,upper})
    }
    /// Publishes a checkpoint of the published state. `store` supplies only
    /// the versions the uncovered segments are checked against.
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn compact_published(&self,store:&mut crate::persistent_store::PersistentStore,directory:&Path,job_id:&str,writer:&str,capabilities:&super::capabilities::Capabilities,cancel:&Cancellation,protection:Option<(&super::leases::LeaseOwner,&super::leases::LeaseContext<'_>)>) -> Result<super::packaging::CompletedSnapshot> {
        let mut state=self.published_state(store,&directory.join("inputs"),cancel).await?;
        if let Some((owner,context))=protection {if let Some(reason)=owner.recheck(context,cancel).await? {return Err(super::leases::yield_error(reason));}}
        #[cfg(test)] pause_compaction(job_id).await;
        cancel.check()?;
        let identity=CaptureIdentity {store_id:writer.into(),library_epoch:self.library.clone(),generation:job_id.into(),selection_epoch:job_id.into(),revision:0};
        let external=directory.join("external-storage");
        let mut capture=super::capture::CaptureCatalog::create(&directory.join("capture"),&external,None).map_err(error)?;
        capture.begin(&identity,None).map_err(error)?;
        let mut first_key=None;
        let mut count=0usize;
        state.catalog.visit_changes(&mut |change| {
            cancel.check()?;
            let bytes=risunest_sync_wire::canonical::encode(&serde_json::to_value(&change).map_err(error)?).map_err(error)?;
            capture.record(change.key.as_str(),&bytes).map_err(error)?;
            if first_key.is_none() {first_key=Some(change.key.as_str().to_owned());}
            count=count.checked_add(1).ok_or_else(segment::corrupt)?;
            Ok(())
        })?;
        let (live,conservative)=live_published_objects(&state,&mut capture,first_key.as_deref(),directory,cancel)?;
        capture.finish().map_err(error)?;
        let fingerprint=capture.content_fingerprint(&risunest_external_storage_format::format::library_fingerprint_domain()).map_err(error)?;
        let mut journal=super::journal::TransferJournal::open(&directory.join("journal"),super::journal::JobIdentity{job_id:job_id.into(),connection_id:self.connection_id.clone(),repository_id:self.repository.repository_id.clone(),capture_id:job_id.into(),capture:identity.clone()}).map_err(error)?;
        let limits=super::packaging::PackageLimits::from_capabilities(capabilities)?;
        let (asset_catalogs,mut pins)=self.compact_asset_catalogs(std::mem::take(&mut state.asset_catalogs),&live,conservative,directory,limits,&mut journal,cancel,protection).await?;
        let standalone_bodies=state.standalone.into_iter().filter(|(hash,_)|conservative || live.contains(hash)).collect();
        let created_at_ms=self.renewable_upper(cancel).await?;
        let metadata=super::packaging::SnapshotMetadata { snapshot_id:job_id.into(),repository_id:segment::format_repository_id(&self.repository.repository_id).into_owned(),library_id:self.library.clone(),author_device_id:writer.into(),created_at_ms,logical_revision:0,parent_snapshot_id:None,content_fingerprint:fingerprint,
            purpose:super::packaging::SnapshotPurpose::LwwCheckpoint { covered_prefixes:state.catalog.coverage.clone(),state_identity:state.catalog.identity()?,asset_catalogs,standalone_bodies } };
        let captured=CapturedSnapshot{id:job_id.into(),identity:identity.clone(),catalog:capture,projected_records:count,shared:true};
        let completed=super::packaging::package_and_upload_protected(captured,Vec::new(),directory,&directory.join("cache"),metadata,&self.root_key,limits,None,&mut journal,self.provider.as_ref(),&self.repository,&self.provider.preparation_progress(),cancel,protection).await?;
        #[cfg(test)]
        let completed={
            let mut completed=completed;
            completed.compaction_catalog_merge_visits=Some(state.catalog.visited);
            completed.compaction_capture_rows=Some(u64::try_from(count).map_err(error)?);
            completed
        };
        if let Some(pins)=pins.as_mut() {pins.release()?;}
        Ok(completed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::super::{fake,lww_tests::{CycleFixture,small_asset}};

    type PinHook=Box<dyn FnOnce()+Send>;
    static PIN_HOOKS:std::sync::LazyLock<std::sync::Mutex<BTreeMap<(String,bool),PinHook>>>=
        std::sync::LazyLock::new(||std::sync::Mutex::new(BTreeMap::new()));
    pub(super) fn run_pin_hook(id:&str,after:bool) {
        let hook=PIN_HOOKS.lock().unwrap().remove(&(id.to_owned(),after));
        if let Some(hook)=hook {hook();}
    }

    #[test]
    fn compaction_settles_pins_after_pin_repack_upload_and_cancel_failures() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            for failure in 0..5 {
                let mut f=CycleFixture::new();
                let mut hashes=Vec::new();
                for n in 0..4 {hashes.push(small_asset(&mut f.a,&format!("asset-{n}"),format!("synthetic failure body {n}").as_bytes()));}
                f.publish_a().await;
                for n in 1..4 {f.a.delete_asset_alias("asset",&format!("asset-{n}"),f.a.revision().unwrap()).unwrap();}
                f.publish_a().await;
                let id=uuid::Uuid::new_v4().to_string();
                let cancel=Cancellation::default();
                if failure==0 {
                    let path=crate::asset_repository::PayloadCas::new(f.directory_a.path()).unwrap().object_path(&hashes[0]).unwrap().unwrap();
                    PIN_HOOKS.lock().unwrap().insert((id.clone(),false),Box::new(move || std::fs::remove_file(path).unwrap()));
                } else if failure==1 {
                    let cancel=cancel.clone();
                    PIN_HOOKS.lock().unwrap().insert((id.clone(),true),Box::new(move || cancel.cancel()));
                } else {
                    f.provider.fail_upload_number(f.provider.upload_count()+failure-1,ErrorKind::LocalPermissionDenied);
                }
                let writer=f.a.lww_clock_state().unwrap().writer_id;
                let work=tempfile::tempdir().unwrap();
                let result=f.sender.compact_published(&mut f.a,work.path(),&id,&writer,&fake::capabilities(true),&cancel,None).await;
                assert!(result.is_err(),"failure {failure} must interrupt actual compaction");
                assert!(!PIN_HOOKS.lock().unwrap().keys().any(|(job,_)|job==&id));
                assert!(crate::asset_repository::job_pins::durable_cas_job_ids(f.directory_a.path()).unwrap().is_empty(),"failure {failure} left an ended journal");
            }
        });
    }

    #[test]
    fn a_compaction_that_outlives_its_clock_admission_renews_it_and_completes() {
        use super::super::{http::{HttpClockSample,RequestState},lww_engine::{ClockRenewal,ExternalLwwEngine}};
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            // Each case lets the admission age just before a different read of it.
            for (aged,repack) in [("published inputs",false),("pin job",true),("snapshot time",false)] {
                let mut f=CycleFixture::new();
                if repack {
                    for n in 0..4 {small_asset(&mut f.a,&format!("asset-{n}"),format!("synthetic renewal body {n}").as_bytes());}
                    f.publish_a().await;
                    for n in 1..4 {f.a.delete_asset_alias("asset",&format!("asset-{n}"),f.a.revision().unwrap()).unwrap();}
                } else {
                    use crate::persistent_store::{WorkingSetCommit,lww::UnitMutation};
                    f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),unit_mutations:Some(vec![UnitMutation::Set{
                        key:risunest_sync_wire::unit::UnitKey::new(&["root","language"]).unwrap(),value:serde_json::json!("ko")}]),..Default::default()}).unwrap();
                }
                f.publish_a().await;
                let requests=std::sync::Arc::new(RequestState::default());
                f.sender.clock_renewal=ClockRenewal::from_requests(requests.clone());
                let age=|engine:&ExternalLwwEngine| {
                    engine.age_clock_for_test(std::time::Duration::from_secs(16*60));
                    requests.record_sample_for_test(&engine.repository.account,HttpClockSample::current_for_test());
                };
                let id=uuid::Uuid::new_v4().to_string();
                let barrier=CompactionBarrier::new();
                if aged=="published inputs" {age(&f.sender);} else {install_compaction_barrier(&id,barrier.clone());}
                let writer=f.a.lww_clock_state().unwrap().writer_id;
                let work=tempfile::tempdir().unwrap();let cancel=Cancellation::default();let capabilities=fake::capabilities(true);
                let (sender,store)=(&f.sender,&mut f.a);
                let compaction=sender.compact_published(store,work.path(),&id,&writer,&capabilities,&cancel,None);
                let ageing=async {
                    if aged!="published inputs" {barrier.reached.notified().await;age(sender);barrier.resume.notify_one();}
                };
                tokio::pin!(compaction);
                // A compaction that fails before the barrier must not leave the test waiting on it.
                let completed=tokio::select! {completed=&mut compaction=>completed,()=ageing=>compaction.await};
                let completed=completed.unwrap_or_else(|failure|panic!("{aged}: {failure:?}"));
                assert!(f.sender.admitted_upper().is_ok(),"{aged}: the renewed admission stays installed");
                let (_,checkpoint)=f.sender.checkpoint(&completed.reference.receipt,&cancel).await.unwrap();
                assert_eq!(checkpoint.covered_prefixes.get(&writer).unwrap().0,if repack {2} else {1},"{aged}");
            }
        });
    }

    #[test]
    fn the_last_publisher_compacts_first_and_another_device_takes_over_after_sixty_seconds() {
        use std::time::{Duration,Instant};
        let start=Instant::now();
        let at=|seconds:u64|start+Duration::from_secs(seconds);
        let coverage=|id:&str|Some(BTreeSet::from([id.to_owned()]));
        let mut follower=CompactionTurn::default();
        follower.published(at(0));follower.observed_foreign(at(1));
        assert!(!follower.ready(coverage("a"),at(2)));
        assert!(!follower.ready(coverage("a"),at(61)));
        assert!(follower.ready(coverage("a"),at(62)),"no new checkpoint for sixty seconds");
        assert!(!follower.ready(coverage("b"),at(70)),"a new retained checkpoint is published progress");
        assert!(!follower.ready(coverage("b"),at(129)));
        assert!(follower.ready(coverage("b"),at(130)));
        assert!(!follower.ready(None,at(131)));
        assert!(!follower.ready(coverage("b"),at(132)),"compaction that stopped being due starts a new wait");
        let mut fresh=CompactionTurn::default();
        assert!(!fresh.ready(coverage("a"),at(0)),"a restarted device does not know it published last");
        assert!(fresh.ready(coverage("a"),at(60)));
        let mut leader=CompactionTurn::default();
        leader.observed_foreign(at(0));leader.published(at(1));
        assert!(leader.ready(coverage("a"),at(2)));
        assert!(!leader.ready(None,at(3)));
    }

    #[test]
    fn current_published_payload_is_captured_and_unreferenced_payload_is_left_out() {
        use risunest_sync_wire::{unit::{UnitKey,UnitValue},descriptor::RecordDescriptor,stamp::{Stamp,DecimalU64}};
        let directory=tempfile::tempdir().unwrap();let bytes=b"\"synthetic current data\"";let dead=b"\"synthetic retired data\"";
        let hash=risunest_sync_wire::hash(bytes);let dead_hash=risunest_sync_wire::hash(dead);
        let mut catalog=PublishedCatalog::create(&directory.path().join("published.sqlite")).unwrap();
        catalog.merge(&crate::persistent_store::lww::Change{key:UnitKey::new(&["future-unit","current"]).unwrap(),
            stamp:Stamp{physical_ms:DecimalU64(1),logical:0,writer_id:"00000000-0000-4000-8000-000000000001".into()},
            value:UnitValue::object(RecordDescriptor::content(hash.clone())).unwrap()}).unwrap();
        let mut body_spool=super::super::capture::BackupDependencySpool::new(directory.path()).unwrap();
        for (hash,body) in [(&hash,bytes.as_slice()),(&dead_hash,dead.as_slice())] {
            body_spool.push(hash,body,crate::persistent_store::external_capture::BackupBodyRole::Payload).unwrap();
        }
        use risunest_sync_wire::value_parts::{BytesParts, MAX_PART_BYTES};
        let asset="a".repeat(64);
        let text=format!("{} assets/objects/aa/{} {}", "x".repeat(MAX_PART_BYTES-40), &asset[2..], "y".repeat(2*MAX_PART_BYTES));
        let mut parts=BytesParts::default();
        let mut save=|hash:&str,body:&[u8]|body_spool.push(hash,body,crate::persistent_store::external_capture::BackupBodyRole::Control);
        parts.write(&serde_json::to_vec(&text).unwrap(),&mut save).unwrap();
        let list=parts.finish(&mut save).unwrap();
        assert_eq!(list.parts[0].byte_length.0,MAX_PART_BYTES as u64,"the asset reference must cross the cut");
        save(&list.hash().unwrap(),&list.encode().unwrap()).unwrap();
        catalog.merge(&crate::persistent_store::lww::Change{key:UnitKey::new(&["root","additionalPrompt"]).unwrap(),
            stamp:Stamp{physical_ms:DecimalU64(1),logical:0,writer_id:"00000000-0000-4000-8000-000000000001".into()},
            value:UnitValue::object(list.descriptor(&[]).unwrap().0).unwrap()}).unwrap();
        body_spool.seal().unwrap();
        let state=PublishedState{catalog,body_spool,standalone:Default::default(),standalone_roots:Default::default(),
            asset_catalogs:vec![],snapshots:vec![],segments:vec![],listed:vec![],upper:u64::MAX};
        let mut capture=super::super::capture::CaptureCatalog::create(&directory.path().join("external-storage/captures/current-payload"),&directory.path().join("external-storage"),None).unwrap();
        let identity=CaptureIdentity{store_id:"synthetic".into(),library_epoch:"synthetic".into(),generation:"synthetic".into(),selection_epoch:"synthetic".into(),revision:0};
        capture.begin(&identity,None).unwrap();capture.record("current",b"synthetic record").unwrap();
        let (live,_)=live_published_objects(&state,&mut capture,Some("current"),directory.path(),&Cancellation::default()).unwrap();
        capture.finish().unwrap();
        let cas=crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        assert_eq!(cas.read_object(&hash).unwrap().unwrap(),bytes);
        assert!(cas.stat_object(&dead_hash).unwrap().is_none());assert!(live.contains(&hash));assert!(!live.contains(&dead_hash));
        assert!(live.contains(&asset));
        assert!(list.parts.iter().all(|part|!live.contains(&part.hash)));
        let reference=capture.durable_reference("synthetic",directory.path()).unwrap();
        let roots=super::super::capture::registered_capture_roots([&reference],directory.path()).unwrap();
        assert!(roots.assets.object_hashes.contains(&hash));assert!(!roots.assets.object_hashes.contains(&dead_hash));
    }

    /// The longest path below `directory`, in the UTF-16 units Windows counts.
    fn deepest_path(directory:&Path)->usize {
        let units=|path:&Path|path.to_string_lossy().encode_utf16().count();
        let mut deepest=units(directory);
        for entry in std::fs::read_dir(directory).unwrap() {
            let path=entry.unwrap().path();
            deepest=deepest.max(if path.is_dir() {deepest_path(&path)} else {units(&path)});
        }
        deepest
    }

    #[test]
    fn maintenance_compaction_stays_within_windows_path_limits_under_a_long_app_data_root() {
        // macOS puts the default temporary directory under a long /var/folders path, and its /tmp is a link the provider refuses.
        let base=if cfg!(windows) {tempfile::tempdir()} else {tempfile::tempdir_in(std::fs::canonicalize("/tmp").unwrap())}.unwrap();
        let base_length=base.path().as_os_str().len();
        assert!(base_length<59,"temporary directory {base_length} characters long");
        let root=base.path().join("r".repeat(66-base_length-1));
        assert_eq!(root.as_os_str().len(),66);
        // The longest data folder the installer accepts for a new location.
        let longest=crate::external_storage::runtime_restore::tests::resolved_root(base.path(),96,"데이터 😀 ");
        for root in [root,longest] {compact_twice_below(&root)}
    }

    fn compact_twice_below(root:&Path) {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            use crate::persistent_store::{WorkingSetCommit,ConversationMutation,lww::UnitMutation};
            use risunest_sync_wire::unit::UnitKey;
            let mut f=CycleFixture::new();let cancel=Cancellation::default();
            f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),unit_mutations:Some(vec![
                UnitMutation::Set{key:UnitKey::new(&["exists","character","char"]).unwrap(),value:serde_json::json!({"type":"character"})},
                UnitMutation::Set{key:UnitKey::new(&["exists","conversation","char","conv"]).unwrap(),value:serde_json::json!(true)},
            ]),..Default::default()}).unwrap();
            let messages=(0..40).map(|index|serde_json::json!({"chatId":format!("synthetic-depth-{index}"),"data":"x".repeat(128*1024)})).collect();
            f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),conversations:Some(vec![ConversationMutation::ReplaceRange{
                character_id:"char".into(),conversation_id:"conv".into(),start:0,delete_count:0,messages,conversation:None,patch:None,configured_index:None,
            }]),..Default::default()}).unwrap();
            f.publish_a().await;
            let writer=f.a.lww_clock_state().unwrap().writer_id;
            let published=f.sender.listing(&cancel).await.unwrap().remove(0);
            let (_,seq,_)=parse_segment_object_id(&published.locator.object).unwrap();
            let payload=segment::open(&f.provider.contents(&published.locator.object).unwrap(),&f.sender.library,&writer,seq,&f.sender.root_key).unwrap();
            assert_eq!(payload.data_catalogs.len(),1,"the compacted segment carries a data catalog");
            let first="00000000-0000-4000-8000-000000000084";
            let directory=maintenance_directory(root).unwrap();
            let completed=f.sender.compact_published(&mut f.a,directory.path(),first,&writer,&fake::capabilities(true),&cancel,None).await.unwrap();
            let (_,checkpoint)=f.sender.checkpoint(&completed.reference.receipt,&cancel).await.unwrap();
            assert_eq!(checkpoint.covered_prefixes.get(&writer).unwrap().0,seq);
            f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),unit_mutations:Some(vec![
                UnitMutation::Set{key:UnitKey::new(&["root","language"]).unwrap(),value:serde_json::json!("en")},
            ]),..Default::default()}).unwrap();
            f.publish_a().await;
            let second="00000000-0000-4000-8000-000000000083";
            let again=maintenance_directory(root).unwrap();
            let completed=f.sender.compact_published(&mut f.a,again.path(),second,&writer,&fake::capabilities(true),&cancel,None).await.unwrap();
            let (_,checkpoint)=f.sender.checkpoint(&completed.reference.receipt,&cancel).await.unwrap();
            assert_eq!(checkpoint.covered_prefixes.get(&writer).unwrap().0,seq+1);
            let deepest=deepest_path(root);
            assert!(deepest<260,"staging path reaches {deepest} characters");
        });
    }

    #[test]
    fn compaction_prunes_dead_assets_and_repacks_only_locally_available_sparse_packs() {
        tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(async {
            for local in [false,true] {
                let mut f=CycleFixture::new();let cancel=Cancellation::default();let mut hashes=Vec::new();
                for n in 0..4 {hashes.push(small_asset(&mut f.a,&format!("asset-{n}"),format!("synthetic pack body {n}").as_bytes()));}
                use crate::persistent_store::{WorkingSetCommit,ConversationMutation,lww::UnitMutation};
                use risunest_sync_wire::unit::UnitKey;
                f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),unit_mutations:Some(vec![
                    UnitMutation::Set{key:UnitKey::new(&["exists","character","char"]).unwrap(),value:serde_json::json!({"type":"character"})},
                    UnitMutation::Set{key:UnitKey::new(&["exists","conversation","char","conv"]).unwrap(),value:serde_json::json!(true)},
                ]),..Default::default()}).unwrap();
                f.a.commit(&WorkingSetCommit{expected_revision:f.a.revision().unwrap(),conversations:Some(vec![ConversationMutation::ReplaceRange{
                    character_id:"char".into(),conversation_id:"conv".into(),start:0,delete_count:0,
                    messages:vec![serde_json::json!({"data":"synthetic retained message","chatId":"synthetic-message"})],
                    conversation:None,patch:None,configured_index:None,
                }]),..Default::default()}).unwrap();
                f.publish_a().await;
                let input=tempfile::tempdir().unwrap();
                let state=f.sender.published_state(&mut f.a,input.path(),&cancel).await.unwrap();
                assert_eq!(state.asset_catalogs.len(),1);
                let root=RemoteObject::from_stored(&state.asset_catalogs[0],&f.sender.repository).unwrap();
                let (_,old_packs,_)=super::super::snapshot_restore::read_catalog(&root,wire::CatalogKind::Assets,&[7;32],
                    input.path(),f.provider.as_ref(),&f.sender.repository,&cancel).await.unwrap();
                assert_eq!(old_packs.len(),1);
                for n in 1..4 {f.a.delete_asset_alias("asset",&format!("asset-{n}"),f.a.revision().unwrap()).unwrap();}
                f.publish_a().await;
                let unpublished=small_asset(&mut f.a,"unpublished",b"unpublished native asset");
                let before=old_packs.keys().map(|id|(id.clone(),f.provider.read_attempts(id))).collect::<BTreeMap<_,_>>();
                let compactor_writer=f.a.lww_clock_state().unwrap().writer_id;
                let (engine,store)=if local {(&f.sender,&mut f.a)}else{(&f.receiver,&mut f.b)};
                let work=tempfile::tempdir().unwrap();
                let completed=engine.compact_published(store,work.path(),"00000000-0000-4000-8000-000000000087",
                    &compactor_writer,&fake::capabilities(true),&cancel,None).await.unwrap();
                assert!(completed.compaction_capture_rows.unwrap()>0);
                assert!(completed.compaction_catalog_merge_visits.unwrap()>=completed.compaction_capture_rows.unwrap());
                let (_,checkpoint)=engine.checkpoint(&completed.reference.receipt,&cancel).await.unwrap();
                assert!(engine.maintenance_needed(&cancel).await.unwrap().is_none());
                if local {
                    engine.compact_published(store,&work.path().join("equivalent"),"00000000-0000-4000-8000-000000000086",
                        &compactor_writer,&fake::capabilities(true),&cancel,None).await.unwrap();
                    assert!(engine.maintenance_needed(&cancel).await.unwrap().is_none(),"equal-coverage checkpoints awaiting grace do not trigger compaction");
                    let writer=f.a.lww_clock_state().unwrap().writer_id;
                    let mut covered=checkpoint.clone();covered.covered_prefixes.insert(writer.clone(),risunest_sync_wire::stamp::DecimalU64(100));
                    let receipts=(1..=100).map(|seq| {let mut receipt=completed.reference.receipt.clone();
                        receipt.locator.object=segment_object_id(&writer,seq,&"a".repeat(64)).unwrap();receipt.byte_length=1024*1024;receipt}).collect::<Vec<_>>();
                    assert!(!maintenance_due(&[covered.clone()],&receipts).unwrap(),"covered grace history is excluded from both trigger budgets");
                    let mut dominated=covered.clone();dominated.snapshot_id="00000000-0000-4000-8000-000000000085".into();
                    dominated.covered_prefixes.insert(writer.clone(),risunest_sync_wire::stamp::DecimalU64(101));
                    assert!(!maintenance_due(&[covered,dominated],&receipts).unwrap());
                }
                assert_eq!(checkpoint.asset_catalogs.len(),1);
                let root=RemoteObject::from_stored(&checkpoint.asset_catalogs[0],&engine.repository).unwrap();
                let (entries,packs,_)=super::super::snapshot_restore::read_catalog(&root,wire::CatalogKind::Assets,&[7;32],
                    work.path(),f.provider.as_ref(),&engine.repository,&cancel).await.unwrap();
                assert_eq!(entries.len(),1);assert_eq!(hex::encode(entries[0].content_sha256),hashes[0]);
                assert_ne!(hex::encode(entries[0].content_sha256),unpublished);
                assert_eq!(packs.keys().collect::<Vec<_>>()==old_packs.keys().collect::<Vec<_>>(),!local);
                for (id,reads) in before {assert_eq!(f.provider.read_attempts(&id),reads,"compaction never fetches old Asset packs");}
                for old in old_packs.values() {assert!(f.provider.state.lock().unwrap().objects.contains_key(&old.object_id),"old packs remain until retention/grace GC");}
                for segment in engine.listing(&cancel).await.unwrap() {f.provider.delete_object(&engine.repository,&segment.locator,&cancel).await.unwrap();}
                assert!(f.receive_b().await>0);
                let restored=f.b.materialize(None).unwrap();
                assert_eq!(restored["characters"][0]["chats"][0]["message"][0]["data"],"synthetic retained message");
            }
        });
    }
}
