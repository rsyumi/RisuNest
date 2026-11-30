//! Target attachment materialization. Only verified, job-owned files reach the writer.
use super::*;
use crate::native_file_jobs::available_payload::{available_payload_size, open_available_payload};
use crate::native_file_jobs::error::asset_missing;
use sha2::{Digest, Sha256};
use std::path::Path;

#[derive(Default)]
pub(super) struct PreparedAttachments {
    pub(super) entries: Vec<LegacyBackupWriteEntry>,
    pub(super) owner_replacement_keys: HashMap<AssetOwnerLocator, Vec<String>>,
    pub(super) replacements: HashMap<String, String>,
    pub(super) inlay_replacements: HashMap<String, String>,
    pub(super) warning_codes: Vec<String>,
    /// Code, affected item count, source bytes. No record content is exposed.
    pub(super) losses: Vec<(String, u64, u64)>,
    pub(super) preserved_files: u64,
    pub(super) preserved_bytes: u64,
    pub(super) affected_conversations: HashMap<String, Option<u64>>,
    owner_playback_unverified: HashSet<AssetOwnerLocator>,
}

enum PlannedFile<'a> {
    Payload { hash: String, size: Option<u64>, role: CasObjectRole, signature: bool },
    Sidecar { alias: &'a AssetAlias, loss_index: usize },
    Provenance { value: Value, loss_index: usize },
}

pub(super) struct AttachmentPlan<'a> {
    entries: Vec<(String, PlannedFile<'a>)>,
    pub(super) attachments: PreparedAttachments,
    unverified_owner_payloads: HashSet<String>,
}

impl AttachmentPlan<'_> {
    pub(super) fn entry_names(&self) -> impl Iterator<Item = &String> {
        self.entries.iter().map(|(name, _)| name)
    }

    pub(super) fn materialize(
        self, directory: &Path, cas: &PayloadCas, pins: &mut DurableCasJob,
        cancellation: &dyn CancellationProbe,
    ) -> Result<PreparedAttachments, NativeJobError> {
        let mut result = self.attachments;
        let mut owner_losses = self.unverified_owner_payloads;
        for (index, (logical_name, file)) in self.entries.into_iter().enumerate() {
            check_cancelled(cancellation).map_err(local_backup_error)?;
            let path = directory.join(format!("compatible-asset-{index}.entry"));
            match file {
                PlannedFile::Payload { hash, size, role, signature } => {
                    let length = match size {
                        Some(length) => length,
                        None => available_payload_size(cas, &hash, cancellation, io_job_error)?
                            .ok_or_else(|| asset_missing("owner attachment object is missing"))?,
                    };
                    copy_verified(cas, pins, &hash, length, role, &path, cancellation)?;
                    if signature {
                        validate_signature(&path, cancellation)?;
                    }
                    if size.is_none() && owner_losses.remove(&hash) {
                        loss(&mut result, "asset-playback-unverified", length);
                    }
                    result.preserved_files += 1;
                    result.preserved_bytes = result.preserved_bytes.saturating_add(length);
                }
                PlannedFile::Sidecar { alias, loss_index } => {
                    let mut value = serde_json::json!({"ext":inlay_extension(&alias.ext),"name":alias.name,"type":alias.inlay_type});
                    for (key, dimension) in [("width", alias.width), ("height", alias.height)] {
                        if let Some(n) = dimension { value[key] = Value::from(n); }
                    }
                    result.losses[loss_index].2 = result.losses[loss_index].2.saturating_add(write_json(&path, &value)?);
                }
                PlannedFile::Provenance { value, loss_index } => {
                    result.losses[loss_index].2 = result.losses[loss_index].2.saturating_add(write_json(&path, &value)?);
                }
            }
            result.entries.push(LegacyBackupWriteEntry { logical_name, source: LegacyBackupWriteSource::File(path) });
        }
        Ok(result)
    }
}

fn invalid_source(message: &'static str) -> NativeJobError {
    NativeJobError::new("invalid-source", message)
}

fn safe_component(value: &str) -> bool {
    if value.is_empty()
        || value.encode_utf16().count() > 255
        || value.ends_with(['.', ' '])
        || value.chars().any(|c| {
            c.is_control() || matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*')
        })
    {
        return false;
    }
    let stem = value
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end_matches(' ')
        .to_uppercase();
    !matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) && !["COM", "LPT"].iter().any(|prefix| {
        stem.strip_prefix(prefix).is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
    })
}

fn name_identity(value: &str) -> String {
    // Reserve case-insensitively even when the export is prepared on Unix.
    value.to_uppercase()
}

fn safe_inlay_id(value: &str) -> bool {
    // Pocket's provenance namespace rejects every `/..` occurrence.
    safe_component(value)
        && safe_component(&format!("{value}.meta.json"))
        && !value.starts_with("..")
}

fn reserve_inlay_files(id: &str, ext: &str, used: &mut HashSet<String>) -> bool {
    let payload = format!("{id}.{ext}");
    let sidecar = format!("{id}.meta.json");
    if !safe_component(&payload) || !safe_component(&sidecar) {
        return false;
    }
    let payload = name_identity(&payload);
    let sidecar = name_identity(&sidecar);
    if payload == sidecar || used.contains(&payload) || used.contains(&sidecar) {
        return false;
    }
    used.insert(payload);
    used.insert(sidecar);
    true
}

fn stable_id(value: &str) -> String {
    hex::encode(Sha256::digest(value.as_bytes()))
}

fn normalized_extension(value: &str) -> String {
    let value = value.trim().to_ascii_lowercase();
    let value: String = value
        .trim_start_matches('.')
        .chars()
        .filter(|c| !matches!(c, '/' | '\\' | '\0'))
        .collect();
    if value.is_empty() {
        "bin".to_owned()
    } else {
        value
    }
}

fn inlay_extension(value: &str) -> String {
    let normalized = normalized_extension(value);
    // Its raw attachment parser splits on the last dot. A multi-part extension
    // would become part of the imported ID and disconnect the sidecar.
    if normalized.contains('.') || !safe_component(&format!("{}.{normalized}", "a".repeat(64))) {
        "bin".to_owned()
    } else {
        normalized
    }
}

fn safe_owner_extension(extension: &str) -> String {
    if !extension.is_empty()
        && extension.len() <= 16
        && extension.bytes().all(|byte| byte.is_ascii_alphanumeric())
    {
        extension.to_ascii_lowercase()
    } else {
        "bin".to_owned()
    }
}

fn read_owner_manifest(
    cas: &PayloadCas,
    hash: &str,
    expected_size: u64,
    cancellation: &dyn CancellationProbe,
) -> Result<Vec<owner_manifest_codec::OwnerManifestEntry>, NativeJobError> {
    check_cancelled(cancellation).map_err(local_backup_error)?;
    if expected_size > MAX_OWNER_MANIFEST_BYTES {
        return Err(NativeJobError::too_large("owner-manifest", "owner manifest exceeds the decode limit"));
    }
    let file = open_available_payload(cas, hash, cancellation, io_job_error)?
        .ok_or_else(|| asset_missing("legacy backup owner manifest is missing"))?;
    let mut bytes = Vec::with_capacity(expected_size as usize);
    CancellationReader::new(file, cancellation)
        .take(MAX_OWNER_MANIFEST_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| local_backup_error(cancellation_io(error, cancellation)))?;
    if bytes.len() as u64 != expected_size || bytes.len() as u64 > MAX_OWNER_MANIFEST_BYTES {
        return Err(NativeJobError::new(
            "invalid-source",
            "legacy backup owner manifest changed while being read",
        ));
    }
    if owner_manifest_codec::owner_manifest_identity(&bytes) != hash {
        return Err(NativeJobError::new(
            "invalid-source",
            "legacy backup owner manifest content hash mismatch",
        ));
    }
    owner_manifest_codec::decode_owner_manifest(&bytes).map_err(|error| {
        NativeJobError::new(
            "invalid-source",
            format!("legacy backup owner manifest is invalid: {error}"),
        )
    })
}

fn supported_image_extension(value: &str) -> bool {
    matches!(
        value.to_ascii_lowercase().as_str(),
        "png" | "jpeg" | "jpg" | "gif" | "webp" | "avif"
    )
}

fn supported_image_mime(value: &str) -> bool {
    matches!(
        value
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .as_str(),
        "image/png" | "image/jpeg" | "image/gif" | "image/webp" | "image/avif"
    )
}

fn warning(result: &mut PreparedAttachments, code: &str) {
    if !result.warning_codes.iter().any(|value| value == code) {
        result.warning_codes.push(code.to_owned());
    }
}

fn loss(result: &mut PreparedAttachments, code: &str, bytes: u64) -> usize {
    warning(result, code);
    if let Some((index, item)) = result.losses.iter_mut().enumerate().find(|(_, item)| item.0 == code) {
        item.1 += 1;
        item.2 = item.2.saturating_add(bytes);
        index
    } else {
        result.losses.push((code.to_owned(), 1, bytes));
        result.losses.len() - 1
    }
}

/// Prefer an existing flat name. Reserve all valid source names before allocation,
/// so generated names cannot steal the name of a later logical source.
fn asset_name(key: &str, target: CompatibilityTarget) -> Option<String> {
    let name = key.strip_prefix("assets/")?;
    let lower = name.to_ascii_lowercase();
    if !safe_component(name)
        || matches!(lower.as_str(), DATABASE_ENTRY | ENCRYPTION_ENTRY)
        || lower.starts_with("coldstorage_")
        || lower.starts_with("inlay_")
    {
        return None;
    }
    if target == CompatibilityTarget::RisuAi && !name.ends_with(".png") {
        return None;
    }
    Some(name.to_owned())
}

fn allocate_asset_name(key: &str, extension: &str, used: &mut HashSet<String>) -> String {
    let mut index = 0u64;
    loop {
        let name = format!("asset-{}.{extension}", stable_id(&format!("{key}:{index}")));
        if used.insert(name_identity(&name)) {
            return name;
        }
        index += 1;
    }
}

/// Downloads a body only the Sync server holds, pins it, then streams it into a
/// private file, checking the exact hash and length.
fn copy_verified(
    cas: &PayloadCas,
    pins: &mut DurableCasJob,
    hash: &str,
    expected: u64,
    role: CasObjectRole,
    destination: &Path,
    cancellation: &dyn CancellationProbe,
) -> Result<(), NativeJobError> {
    if expected > u64::from(u32::MAX) {
        return Err(NativeJobError::too_large("backup-entry", "attachment exceeds the target's 4 GiB entry limit",
        ));
    }
    check_cancelled(cancellation).map_err(local_backup_error)?;
    let mut source = open_available_payload(cas, hash, cancellation, io_job_error)?
        .ok_or_else(|| asset_missing("attachment object is missing"))?;
    pins.pin_existing(cas, hash, expected, role)
        .map_err(io_job_error)?;
    let mut output = std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(destination)
        .map_err(io_job_error)?;
    let mut digest = Sha256::new();
    let mut bytes = 0u64;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        check_cancelled(cancellation).map_err(local_backup_error)?;
        let count = source.read(&mut buffer).map_err(io_job_error)?;
        if count == 0 {
            break;
        }
        bytes += count as u64;
        if bytes > expected {
            return Err(invalid_source("attachment object length changed"));
        }
        digest.update(&buffer[..count]);
        output.write_all(&buffer[..count]).map_err(io_job_error)?;
    }
    if bytes != expected || hex::encode(digest.finalize()) != hash {
        return Err(invalid_source("attachment object hash or length mismatch"));
    }
    // Staging files live only for this job and are discarded on restart; the finished
    // archive and its destination copy are synced instead.
    Ok(())
}

fn validate_signature(path: &Path, cancellation: &dyn CancellationProbe) -> Result<(), NativeJobError> {
    let reader = CancellationReader::new(File::open(path).map_err(io_job_error)?, cancellation);
    let mut decoder = serde_json::Deserializer::from_reader(BufReader::new(reader));
    serde::Deserialize::deserialize(&mut decoder)
        .map(|_: IgnoredAny| ())
        .map_err(|_| invalid_source("signature payload is not valid JSON"))?;
    decoder.end().map_err(|_| invalid_source("signature payload has trailing data"))
}

fn write_json(path: &Path, value: &Value) -> Result<u64, NativeJobError> {
    let bytes = serde_json::to_vec(value)
        .map_err(|_| invalid_source("attachment metadata cannot be serialized"))?;
    std::fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(path)
        .and_then(|mut file| file.write_all(&bytes))
        .map_err(io_job_error)?;
    Ok(bytes.len() as u64)
}

fn provenance(alias: &AssetAlias) -> Option<Value> {
    let mut result = Map::new();
    let pocket = &alias.metadata["pocketRisu"];
    for key in ["createdAt", "charId", "chatId"] {
        let valid = |v: &&Value| if key == "createdAt" {
            v.as_f64().is_some_and(|n| n > 0.0)
        } else { v.is_string() };
        if let Some(value) = alias.metadata.get(key).filter(valid)
            .or_else(|| pocket.get(key).filter(valid)) {
            result.insert(key.to_owned(), value.clone());
        }
    }
    if !result.contains_key("createdAt") && pocket.get("createdAt").is_some_and(|v| v.as_f64() == Some(0.0)) {
        result.insert("createdAt".to_owned(), pocket["createdAt"].clone());
    }
    if let Some(value) = pocket.get("updatedAt").filter(|v| v.as_f64().is_some_and(|n| n >= 0.0)) {
        result.insert("updatedAt".to_owned(), value.clone());
    }
    if result.is_empty() { None } else { Some(Value::Object(result)) }
}

pub(super) fn plan<'a>(
    target: CompatibilityTarget,
    cas: &PayloadCas,
    inventory: &'a export::PinnedLegacyBackupInventory,
    pins: &mut DurableCasJob,
    cancellation: &dyn CancellationProbe,
) -> Result<AttachmentPlan<'a>, NativeJobError> {
    let mut result = PreparedAttachments::default();
    let mut entries = Vec::new();
    let manifests: HashSet<&str> = inventory
        .owner_heads
        .iter()
        .filter(|h| h.present)
        .filter_map(|h| h.manifest_hash.as_deref())
        .collect();
    let role = |hash: &str| {
        if manifests.contains(hash) {
            CasObjectRole::OwnerManifest
        } else {
            CasObjectRole::DirectObject
        }
    };
    let mut names = HashSet::from([
        name_identity(DATABASE_ENTRY),
        name_identity(ENCRYPTION_ENTRY),
    ]);
    let mut original_asset_names = HashMap::new();
    let mut aliases: Vec<_> = inventory.assets.iter().collect();
    aliases.sort_by(|a, b| a.key.cmp(&b.key).then(a.kind.cmp(&b.kind)));
    for alias in &aliases {
        if alias.kind == "asset" {
            if let Some(name) = asset_name(&alias.key, target) {
                if names.insert(name_identity(&name)) {
                    original_asset_names.insert(alias.key.as_str(), name);
                }
            }
        }
    }
    let mut original_inlay_ids = HashSet::new();
    let mut inlay_files = HashSet::new();
    for alias in aliases.iter().filter(|a| a.kind == "inlay") {
        let ext = inlay_extension(&alias.ext);
        if safe_inlay_id(&alias.key) && reserve_inlay_files(&alias.key, &ext, &mut inlay_files) {
            original_inlay_ids.insert(alias.key.as_str());
        }
    }
    let mut seen_aliases = HashSet::new();
    for alias in aliases {
        check_cancelled(cancellation).map_err(local_backup_error)?;
        if !seen_aliases.insert((&alias.kind, &alias.key)) {
            return Err(invalid_source("duplicate attachment alias"));
        }
        if alias.kind == "inlay" && target == CompatibilityTarget::RisuAi {
            loss(
                &mut result,
                "risuai-inlays-excluded",
                u64::try_from(alias.size).unwrap_or(0),
            );
            continue;
        }
        let hash = alias
            .object_hash
            .as_deref()
            .ok_or_else(|| invalid_source("attachment alias has no payload"))?;
        let size = u64::try_from(alias.size)
            .map_err(|_| invalid_source("attachment length is invalid"))?;
        let payload = PlannedFile::Payload {
            hash: hash.to_owned(), size: Some(size), role: role(hash),
            signature: alias.kind == "inlay" && alias.inlay_type.as_deref() == Some("signature"),
        };
        if alias.kind == "inlay" {
            let ext = inlay_extension(&alias.ext);
            if ext != alias.ext {
                loss(&mut result, "converted-inlay-extension", size);
            }
            let id = if original_inlay_ids.contains(alias.key.as_str()) {
                alias.key.clone()
            } else {
                let mut index = 0u64;
                loop {
                    let value = stable_id(&format!("inlay:{}:{index}", alias.key));
                    if reserve_inlay_files(&value, &ext, &mut inlay_files) {
                        break value;
                    }
                    index += 1;
                }
            };
            if id != alias.key {
                result
                    .inlay_replacements
                    .insert(alias.key.clone(), id.clone());
                warning(&mut result, "inlay-ids-remapped");
                warning(&mut result, "opaque-plugin-inlay-references-unverified");
            }
            let kind = alias
                .inlay_type
                .as_deref()
                .filter(|k| matches!(*k, "image" | "audio" | "video" | "signature"))
                .ok_or_else(|| invalid_source("inlay has an unsupported type"))?;
            if alias.width.is_some_and(|v| v < 0) || alias.height.is_some_and(|v| v < 0) {
                return Err(invalid_source("inlay dimensions are invalid"));
            }
            entries.push((format!("inlay/{id}.{ext}"), payload));
            let loss_index = loss(&mut result, "converted-inlay-sidecars", 0);
            entries.push((format!("inlay_sidecar/{id}"), PlannedFile::Sidecar { alias, loss_index }));
            if let Some(value) = provenance(alias) {
                let loss_index = loss(&mut result, "converted-inlay-provenance", 0);
                entries.push((format!("inlay_meta/{id}"), PlannedFile::Provenance { value, loss_index }));
            }
            if kind != "signature" {
                loss(&mut result, "inlay-codec-playback-unverified", size);
            }
        } else if alias.kind == "asset" {
            if target == CompatibilityTarget::RisuAi && !supported_image_mime(&alias.mime) {
                loss(&mut result, "asset-playback-unverified", size);
            }
            let name = original_asset_names
                .get(alias.key.as_str())
                .cloned()
                .unwrap_or_else(|| {
                    // Preserve a nested source's basename when no flat source or
                    // earlier logical key already owns it.
                    if let Some(basename) = alias
                        .key
                        .strip_prefix("assets/")
                        .and_then(|key| key.rsplit(['/', '\\']).next())
                    {
                        if let Some(candidate) = asset_name(&format!("assets/{basename}"), target) {
                            if names.insert(name_identity(&candidate)) {
                                return candidate;
                            }
                        }
                    }
                    let extension = if target == CompatibilityTarget::RisuAi {
                        "png".to_owned()
                    } else {
                        safe_owner_extension(&alias.ext)
                    };
                    allocate_asset_name(&alias.key, &extension, &mut names)
                });
            let replacement = format!("assets/{name}");
            if replacement != alias.key {
                result.replacements.insert(alias.key.clone(), replacement);
                warning(&mut result, "asset-paths-remapped");
                warning(&mut result, "opaque-plugin-asset-references-unverified");
            }
            entries.push((name, payload));
        } else {
            return Err(invalid_source("unknown attachment alias type"));
        }
    }

    let mut payload_keys = HashMap::<(String, String), String>::new();
    let mut unverified_owner_payloads = HashSet::new();
    for head in inventory.owner_heads.iter().filter(|head| head.present) {
        check_cancelled(cancellation).map_err(local_backup_error)?;
        let hash = head
            .manifest_hash
            .as_deref()
            .ok_or_else(|| invalid_source("owner manifest hash is missing"))?;
        let size = available_payload_size(cas, hash, cancellation, io_job_error)?
            .ok_or_else(|| asset_missing("owner manifest is missing"))?;
        if size > MAX_OWNER_MANIFEST_BYTES {
            return Err(NativeJobError::too_large("owner-manifest", "owner manifest exceeds the decode limit"));
        }
        pins.pin_existing(cas, hash, size, CasObjectRole::OwnerManifest)
            .map_err(io_job_error)?;
        let manifest = read_owner_manifest(cas, hash, size, cancellation)?;
        if manifest.len() as i64 != head.entry_count {
            return Err(invalid_source("owner manifest count mismatch"));
        }
        let mut keys = Vec::with_capacity(manifest.len());
        for entry in manifest {
            let hash = hex::encode(
                entry
                    .payload_hash
                    .ok_or_else(|| invalid_source("owner attachment payload is missing"))?,
            );
            let ext = if target == CompatibilityTarget::RisuAi {
                "png".to_owned()
            } else {
                safe_owner_extension(&entry.tuple[2])
            };
            let identity = (hash.clone(), ext.clone());
            let key = if let Some(key) = payload_keys.get(&identity) {
                key.clone()
            } else {
                let name = allocate_asset_name(&format!("owner:{hash}"), &ext, &mut names);
                let key = format!("assets/{name}");
                entries.push((name, PlannedFile::Payload {
                    hash: hash.clone(), size: None, role: role(&hash), signature: false,
                }));
                payload_keys.insert(identity, key.clone());
                key
            };
            if target == CompatibilityTarget::RisuAi && !supported_image_extension(&entry.tuple[2])
            {
                result.owner_playback_unverified.insert(head.owner.clone());
                unverified_owner_payloads.insert(hash);
            }
            keys.push(key);
        }
        result
            .owner_replacement_keys
            .insert(head.owner.clone(), keys);
    }
    Ok(AttachmentPlan { entries, attachments: result, unverified_owner_payloads })
}

type ImpactCodes = HashSet<String>;

#[derive(Default)]
struct AttachmentImpactIndex {
    assets: HashMap<String, ImpactCodes>,
    inlays: HashMap<String, ImpactCodes>,
    provenance: HashMap<(String, String), ImpactCodes>,
}

fn impact_reference(index: &mut HashMap<String, ImpactCodes>, key: &str, code: &str) {
    index
        .entry(key.to_owned())
        .or_default()
        .insert(code.to_owned());
}

impl AttachmentImpactIndex {
    fn opaque_assets(&self, value: &Value, found: &mut ImpactCodes) {
        match value {
            Value::String(_) => Self::exact(&self.assets, value, found),
            Value::Array(items) => {
                for item in items {
                    self.opaque_assets(item, found);
                }
            }
            Value::Object(items) => {
                for item in items.values() {
                    self.opaque_assets(item, found);
                }
            }
            _ => {}
        }
    }
    fn exact(index: &HashMap<String, ImpactCodes>, value: &Value, found: &mut ImpactCodes) {
        if let Some(codes) = value.as_str().and_then(|key| index.get(key)) {
            found.extend(codes.iter().cloned());
        }
    }

    fn assets(&self, value: &Value, found: &mut ImpactCodes) {
        match value {
            Value::Array(items) => {
                for item in items {
                    self.assets(item, found);
                }
            }
            Value::Object(object) => {
                for (key, item) in object {
                    match key.as_str() {
                        "image" | "icon" | "customBackground" | "userIcon" | "imgFile" | "img" => {
                            Self::exact(&self.assets, item, found)
                        }
                        "additionalAssets" | "emotionImages" | "assets" => {
                            if let Some(items) = item.as_array() {
                                for tuple in items {
                                    if let Some(value) = tuple.get(1) {
                                        Self::exact(&self.assets, value, found);
                                    }
                                }
                            }
                        }
                        "ccAssets" => {
                            if let Some(items) = item.as_array() {
                                for asset in items {
                                    if let Some(value) = asset.get("uri") {
                                        Self::exact(&self.assets, value, found);
                                    }
                                }
                            }
                        }
                        "vits" => {
                            if let Some(files) = item.get("files").and_then(Value::as_object) {
                                for value in files.values() {
                                    Self::exact(&self.assets, value, found);
                                }
                            }
                        }
                        "modules" | "personas" | "embeddedModule" | "characterOrder" => {
                            self.assets(item, found)
                        }
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    fn text(
        &self,
        value: &Value,
        found: &mut ImpactCodes,
        visiting: &mut HashSet<String>,
        cancel: &dyn CancellationProbe,
    ) -> Result<(), NativeJobError> {
        match value {
            Value::String(text) => {
                // Scan the exact inlay grammar, never arbitrary ID substrings.
                for fragment in text.split("{{").skip(1) {
                    let Some(token) = fragment.split_once("}}").map(|part| part.0) else {
                        continue;
                    };
                    let Some((kind, id)) = token.split_once("::") else {
                        continue;
                    };
                    if matches!(kind, "inlay" | "inlayed" | "inlayeddata") {
                        if let Some(codes) = self.inlays.get(id) {
                            found.extend(codes.iter().cloned());
                        }
                    }
                }
            }
            Value::Array(items) => {
                for item in items {
                    self.text(item, found, visiting, cancel)?;
                }
            }
            _ => {}
        }
        Ok(())
    }

    fn value(
        &self,
        value: &Value,
        found: &mut ImpactCodes,
        visiting: &mut HashSet<String>,
        cancel: &dyn CancellationProbe,
    ) -> Result<(), NativeJobError> {
        check_cancelled(cancel).map_err(local_backup_error)?;
        self.assets(value, found);
        match value {
            Value::Array(items) => {
                for item in items {
                    self.value(item, found, visiting, cancel)?;
                }
            }
            Value::Object(object) => {
                // These are the app's structural message/conversation boundaries.
                for key in [
                    "message",
                    "messages",
                    "character",
                    "chats",
                    "responseVariants",
                    "candidates",
                    "rerollRecovery",
                    "original",
                    "outputs",
                ] {
                    if let Some(item) = object.get(key) {
                        if key == "outputs" {
                            if let Some(outputs) = item.as_object() {
                                for item in outputs.values() {
                                    self.value(item, found, visiting, cancel)?;
                                }
                            }
                        } else {
                            self.value(item, found, visiting, cancel)?;
                        }
                    }
                }
                if object.contains_key("role") {
                    for key in ["data", "swipes"] {
                        if let Some(item) = object.get(key) {
                            self.text(item, found, visiting, cancel)?;
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }
}

/// Counts identities from the same leased source as the exporter. Registered but
/// unreferenced attachments prove zero; opaque plugin ownership stays unknown.
pub(super) fn count_affected_conversations(
    prepared: &mut PreparedAttachments,
    connection: &rusqlite::Connection,
    target: &crate::persistent_store::ReadTarget,
    inventory: &export::PinnedLegacyBackupInventory,
    cancel: &dyn CancellationProbe,
) -> Result<(), NativeJobError> {
    let mut index = AttachmentImpactIndex::default();
    let excluded_inlays = prepared
        .warning_codes
        .iter()
        .any(|c| c == "risuai-inlays-excluded");
    for alias in &inventory.assets {
        if alias.kind == "asset" {
            if prepared.replacements.contains_key(&alias.key) {
                impact_reference(&mut index.assets, &alias.key, "asset-paths-remapped");
            }
            if excluded_inlays
                || prepared
                    .losses
                    .iter()
                    .any(|item| item.0 == "asset-playback-unverified")
            {
                if !supported_image_mime(&alias.mime) {
                    impact_reference(&mut index.assets, &alias.key, "asset-playback-unverified");
                }
            }
        } else if alias.kind == "inlay" {
            if excluded_inlays {
                impact_reference(&mut index.inlays, &alias.key, "risuai-inlays-excluded");
            } else {
                impact_reference(&mut index.inlays, &alias.key, "converted-inlay-sidecars");
                if provenance(alias).is_some() {
                    impact_reference(&mut index.inlays, &alias.key, "converted-inlay-provenance");
                }
                if alias.inlay_type.as_deref() != Some("signature") {
                    impact_reference(
                        &mut index.inlays,
                        &alias.key,
                        "inlay-codec-playback-unverified",
                    );
                }
                if inlay_extension(&alias.ext) != alias.ext {
                    impact_reference(&mut index.inlays, &alias.key, "converted-inlay-extension");
                }
                if prepared.inlay_replacements.contains_key(&alias.key) {
                    impact_reference(&mut index.inlays, &alias.key, "inlay-ids-remapped");
                }
            }
        }
    }
    for alias in inventory
        .assets
        .iter()
        .filter(|alias| alias.kind == "inlay")
    {
        let metadata = provenance(alias);
        if let (Some(character), Some(chat), Some(codes)) = (
            metadata.as_ref()
                .and_then(|value| value.get("charId"))
                .and_then(Value::as_str),
            metadata.as_ref()
                .and_then(|value| value.get("chatId"))
                .and_then(Value::as_str),
            index.inlays.get(&alias.key),
        ) {
            index
                .provenance
                .entry((character.to_owned(), chat.to_owned()))
                .or_default()
                .extend(codes.iter().cloned());
        }
    }
    let mut known_codes: ImpactCodes = index
        .assets
        .values()
        .chain(index.inlays.values())
        .flat_map(|codes| codes.iter().cloned())
        .collect();
    if !prepared.owner_replacement_keys.is_empty() {
        known_codes.insert("owner-asset-arrays-rehydrated".to_owned());
    }
    if !prepared.owner_playback_unverified.is_empty() {
        known_codes.insert("asset-playback-unverified".to_owned());
    }
    let mut affected: HashMap<String, HashSet<(String, String)>> = known_codes
        .iter()
        .map(|code| (code.clone(), HashSet::new()))
        .collect();
    let sql_error = |error| store_job_error(crate::persistent_store::StoreError::from(error));
    let parse_json = |text: String| {
        serde_json::from_str::<Value>(&text)
            .map_err(|_| invalid_source("snapshot record JSON is invalid"))
    };
    let mut root = parse_json(
        connection
            .query_row(
                "SELECT value FROM root WHERE generation=?1",
                [&target.generation],
                |row| row.get(0),
            )
            .map_err(sql_error)?,
    )?;
    let mut global = ImpactCodes::new();
    // Module/persona ownership depends on runtime activation and cannot be inferred
    // from an owner inventory alone. Avoid a fabricated count for these categories.
    let mut unknown = ImpactCodes::new();
    for key in ["plugins", "pluginCustomStorage"] {
        if let Some(value) = root.get(key) {
            index.opaque_assets(value, &mut unknown);
        }
    }
    if let Some(root) = root.as_object_mut() {
        for key in ["modules", "personas"] {
            if let Some(scoped) = root.remove(key) {
                index.assets(&scoped, &mut unknown);
            }
        }
    }
    index.assets(&root, &mut global);
    let mut presets = connection
        .prepare("SELECT value FROM bot_presets WHERE generation=?1")
        .map_err(sql_error)?;
    let mut preset_rows = presets.query([&target.generation]).map_err(sql_error)?;
    while let Some(row) = preset_rows.next().map_err(sql_error)? {
        check_cancelled(cancel).map_err(local_backup_error)?;
        index.assets(&parse_json(row.get(0).map_err(sql_error)?)?, &mut unknown);
    }
    let mut plugin_storage = connection
        .prepare("SELECT value FROM plugin_storage WHERE generation=?1")
        .map_err(sql_error)?;
    let mut plugin_rows = plugin_storage
        .query([&target.generation])
        .map_err(sql_error)?;
    while let Some(row) = plugin_rows.next().map_err(sql_error)? {
        check_cancelled(cancel).map_err(local_backup_error)?;
        index.opaque_assets(&parse_json(row.get(0).map_err(sql_error)?)?, &mut unknown);
    }
    for owner in prepared.owner_replacement_keys.keys() {
        if !matches!(owner, AssetOwnerLocator::CharacterAdditionalAssets { .. }) {
            unknown.insert("owner-asset-arrays-rehydrated".to_owned());
        }
    }
    for owner in &prepared.owner_playback_unverified {
        if !matches!(owner, AssetOwnerLocator::CharacterAdditionalAssets { .. }) {
            unknown.insert("asset-playback-unverified".to_owned());
        }
    }
    for code in &prepared.warning_codes {
        if code.starts_with("opaque-plugin-") {
            unknown.insert(code.clone());
        }
    }
    let mut characters = connection.prepare("SELECT character_id,detail FROM characters WHERE generation=?1 ORDER BY configured_index").map_err(sql_error)?;
    let mut rows = characters.query([&target.generation]).map_err(sql_error)?;
    while let Some(row) = rows.next().map_err(sql_error)? {
        check_cancelled(cancel).map_err(local_backup_error)?;
        let character_id: String = row.get(0).map_err(sql_error)?;
        let character = parse_json(row.get(1).map_err(sql_error)?)?;
        let mut shared = global.clone();
        let owner = AssetOwnerLocator::CharacterAdditionalAssets {
            character_id: character_id.clone(),
        };
        if prepared.owner_replacement_keys.contains_key(&owner) {
            shared.insert("owner-asset-arrays-rehydrated".to_owned());
        }
        if prepared.owner_playback_unverified.contains(&owner) {
            shared.insert("asset-playback-unverified".to_owned());
        }
        index.assets(&character, &mut shared);
        let mut record = |conversation_id: String, codes: ImpactCodes| {
            for code in codes {
                affected
                    .entry(code)
                    .or_default()
                    .insert((character_id.clone(), conversation_id.clone()));
            }
        };
        let mut statement = connection.prepare("SELECT conversation_id,detail FROM conversations WHERE generation=?1 AND character_id=?2 ORDER BY configured_index").map_err(sql_error)?;
        let mut chats = statement
            .query(rusqlite::params![&target.generation, &character_id])
            .map_err(sql_error)?;
        while let Some(row) = chats.next().map_err(sql_error)? {
            let conversation_id: String = row.get(0).map_err(sql_error)?;
            let mut found = shared.clone();
            if let Some(codes) = index
                .provenance
                .get(&(character_id.clone(), conversation_id.clone()))
            {
                found.extend(codes.iter().cloned());
            }
            index.value(
                &parse_json(row.get(1).map_err(sql_error)?)?,
                &mut found,
                &mut HashSet::new(),
                cancel,
            )?;
            let mut statement = connection.prepare("SELECT value FROM messages WHERE generation=?1 AND character_id=?2 AND conversation_id=?3 ORDER BY message_index").map_err(sql_error)?;
            let mut messages = statement
                .query(rusqlite::params![
                    &target.generation,
                    &character_id,
                    &conversation_id
                ])
                .map_err(sql_error)?;
            while let Some(row) = messages.next().map_err(sql_error)? {
                index.value(
                    &parse_json(row.get(0).map_err(sql_error)?)?,
                    &mut found,
                    &mut HashSet::new(),
                    cancel,
                )?;
            }
            record(conversation_id, found);
        }
    }
    for (code, identities) in affected {
        prepared
            .affected_conversations
            .insert(code, Some(identities.len() as u64));
    }
    for code in unknown {
        prepared.affected_conversations.insert(code, None);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prepare(
        target: CompatibilityTarget, directory: &Path, cas: &PayloadCas,
        inventory: &export::PinnedLegacyBackupInventory, pins: &mut DurableCasJob,
        cancellation: &dyn CancellationProbe,
    ) -> Result<PreparedAttachments, NativeJobError> {
        plan(target, cas, inventory, pins, cancellation)?.materialize(directory, cas, pins, cancellation)
    }

    fn synthetic_alias(cas: &PayloadCas, key: &str, kind: &str, bytes: &[u8]) -> AssetAlias {
        let payload = cas.prepare_bytes(bytes).unwrap();
        AssetAlias {
            key: key.to_owned(),
            object_hash: Some(payload.content_hash),
            kind: kind.to_owned(),
            size: payload.byte_size as i64,
            mime: "image/png".to_owned(),
            name: "synthetic.png".to_owned(),
            ext: "png".to_owned(),
            inlay_type: (kind == "inlay").then(|| "image".to_owned()),
            width: Some(1),
            height: Some(1),
            metadata: serde_json::json!({"pocketRisu":{"createdAt":123,"updatedAt":124,"charId":"synthetic-character","chatId":"synthetic-chat","unsupported":"discard"}}),
        }
    }

    fn read_entry(result: &PreparedAttachments, name: &str) -> Vec<u8> {
        let entry = result
            .entries
            .iter()
            .find(|e| e.logical_name == name)
            .unwrap();
        let LegacyBackupWriteSource::File(path) = &entry.source else {
            panic!("file expected");
        };
        std::fs::read(path).unwrap()
    }

    #[test]
    fn target_attachments_preserve_bytes_expand_owners_and_exclude_risuai_inlays() {
        let root = std::env::temp_dir().join(format!("compatible-assets-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("repository")).unwrap();
        let cas = PayloadCas::new(root.join("repository")).unwrap();
        let alias = synthetic_alias(&cas, "assets/flat.png", "asset", b"synthetic first");
        let mut nested =
            synthetic_alias(&cas, "assets/nested/flat.png", "asset", b"synthetic second");
        nested.mime = "audio/mpeg".to_owned();
        let inlay = synthetic_alias(&cas, "bad/inlay", "inlay", b"synthetic image");
        let owner = AssetOwnerLocator::CharacterAdditionalAssets {
            character_id: "synthetic-character".to_owned(),
        };
        let mut payload_hash = [0u8; 32];
        payload_hash.copy_from_slice(&hex::decode(alias.object_hash.as_ref().unwrap()).unwrap());
        let manifest = owner_manifest_codec::encode_owner_manifest(&[
            owner_manifest_codec::OwnerManifestEntry {
                tuple: [
                    "synthetic asset".to_owned(),
                    "assets/prior.png".to_owned(),
                    "mp3".to_owned(),
                ],
                payload_hash: Some(payload_hash),
            },
        ])
        .unwrap();
        let manifest = cas.prepare_bytes(&manifest).unwrap();
        let inventory = export::PinnedLegacyBackupInventory {
            revision: 1,
            assets: vec![alias, nested, inlay],
            owner_heads: vec![AssetOwnerHead {
                owner: owner.clone(),
                present: true,
                manifest_hash: Some(manifest.content_hash),
                entry_count: 1,
            }],
        };
        for target in [CompatibilityTarget::RisuAi, CompatibilityTarget::PocketRisu] {
            let output = root.join(if target == CompatibilityTarget::RisuAi {
                "risu"
            } else {
                "pocket"
            });
            std::fs::create_dir(&output).unwrap();
            let mut pins = DurableCasJob::begin(
                &root.join("repository"),
                &Uuid::new_v4().to_string(),
                CasJobKind::OfficialPublicationOrExportPreparation,
                crate::asset_repository::job_pins::CasJobOwner::for_test(),
                0,
            )
            .unwrap();
            let result = prepare(
                target,
                &output,
                &cas,
                &inventory,
                &mut pins,
                &crate::local_backup::NeverCancelled,
            )
            .unwrap();
            assert_eq!(read_entry(&result, "flat.png"), b"synthetic first");
            let mapped = result.replacements.get("assets/nested/flat.png").unwrap();
            assert_eq!(
                read_entry(&result, mapped.strip_prefix("assets/").unwrap()),
                b"synthetic second"
            );
            let owner_key = &result.owner_replacement_keys[&owner][0];
            assert_eq!(
                read_entry(&result, owner_key.strip_prefix("assets/").unwrap()),
                b"synthetic first"
            );
            if target == CompatibilityTarget::RisuAi {
                assert!(result
                    .entries
                    .iter()
                    .all(|e| e.logical_name.ends_with(".png") && !e.logical_name.contains('/')));
                assert_eq!(
                    result.losses,
                    vec![
                        ("asset-playback-unverified".to_owned(), 2, 31),
                        ("risuai-inlays-excluded".to_owned(), 1, 15),
                    ]
                );
            } else {
                let id = &result.inlay_replacements["bad/inlay"];
                assert_eq!(
                    read_entry(&result, &format!("inlay/{id}.png")),
                    b"synthetic image"
                );
                let sidecar: Value =
                    serde_json::from_slice(&read_entry(&result, &format!("inlay_sidecar/{id}")))
                        .unwrap();
                assert_eq!(
                    sidecar,
                    serde_json::json!({"ext":"png","name":"synthetic.png","type":"image","width":1,"height":1})
                );
                let meta: Value =
                    serde_json::from_slice(&read_entry(&result, &format!("inlay_meta/{id}")))
                        .unwrap();
                assert_eq!(
                    meta,
                    serde_json::json!({"createdAt":123,"updatedAt":124,"charId":"synthetic-character","chatId":"synthetic-chat"})
                );
                assert!(!result
                    .entries
                    .iter()
                    .any(|e| e.logical_name.ends_with(".risuinlay")
                        || e.logical_name.starts_with("inlay_info/")
                        || e.logical_name.starts_with("inlay_thumb/")));
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn provenance_survives_export_and_reimport_with_per_field_precedence() {
        let root = tempfile::tempdir().unwrap();
        let cas = PayloadCas::new(root.path()).unwrap();
        let cases = [
            (serde_json::json!({"createdAt":456,"charId":"nest-character","chatId":"nest-chat"}),
             serde_json::json!({"createdAt":456,"charId":"nest-character","chatId":"nest-chat"})),
            (serde_json::json!({"pocketRisu":{"createdAt":123,"updatedAt":124,"charId":"pocket-character","chatId":"pocket-chat"}}),
             serde_json::json!({"createdAt":123,"updatedAt":124,"charId":"pocket-character","chatId":"pocket-chat"})),
            (serde_json::json!({"createdAt":456,"charId":"nest-character","pocketRisu":{"createdAt":123,"updatedAt":124,"charId":"pocket-character","chatId":"pocket-chat"}}),
             serde_json::json!({"createdAt":456,"updatedAt":124,"charId":"nest-character","chatId":"pocket-chat"})),
            (serde_json::json!({"pocketRisu":{"createdAt":0,"updatedAt":0,"charId":"pocket-character","chatId":"pocket-chat"}}),
             serde_json::json!({"createdAt":0,"updatedAt":0,"charId":"pocket-character","chatId":"pocket-chat"})),
        ];
        for (index, (metadata, expected)) in cases.into_iter().enumerate() {
            let mut alias = synthetic_alias(&cas, "remapped/inlay", "inlay", b"synthetic image");
            alias.metadata = metadata;
            let inventory = export::PinnedLegacyBackupInventory { revision: 1, assets: vec![alias], owner_heads: vec![] };
            let output = root.path().join(index.to_string());
            std::fs::create_dir(&output).unwrap();
            let mut pins = DurableCasJob::begin(
                root.path(), &Uuid::new_v4().to_string(), CasJobKind::OfficialPublicationOrExportPreparation,
                crate::asset_repository::job_pins::CasJobOwner::for_test(), 0,
            ).unwrap();
            let prepared = prepare(CompatibilityTarget::PocketRisu, &output, &cas, &inventory, &mut pins, &crate::local_backup::NeverCancelled).unwrap();
            let id = &prepared.inlay_replacements["remapped/inlay"];
            let exported: Value = serde_json::from_slice(&read_entry(&prepared, &format!("inlay_meta/{id}"))).unwrap();
            assert_eq!(exported, expected);
            let staged = prepared.entries.iter().map(|entry| {
                let bytes = read_entry(&prepared, &entry.logical_name);
                let LegacyBackupWriteSource::File(path) = &entry.source else { panic!("file expected"); };
                StagedLocalBackupEntry {
                    logical_name: entry.logical_name.clone(), byte_length: bytes.len() as u64,
                    sha256: hex::encode(Sha256::digest(&bytes)), staged_path: Some(path.clone()),
                }
            }).collect::<Vec<_>>();
            let metadata = pocket_risu::index_metadata(&staged, &crate::local_backup::NeverCancelled).unwrap();
            let entry = staged.iter().find(|entry| entry.logical_name == format!("inlay/{id}.png")).unwrap();
            let restored = pocket_risu::prepare(entry, id, "png", &metadata, &crate::local_backup::NeverCancelled).unwrap().unwrap();
            assert_eq!(restored.metadata, serde_json::json!({"pocketRisu": expected}));
            assert_eq!(provenance(&restored), Some(exported));
        }
    }

    #[test]
    fn generated_names_cannot_steal_original_asset_names_or_inlay_ids() {
        let root = std::env::temp_dir().join(format!("compatible-assets-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("repository")).unwrap();
        let cas = PayloadCas::new(root.join("repository")).unwrap();
        let reserved_name = format!("asset-{}.png", stable_id("assets/nested/flat.png:0"));
        let reserved_id = stable_id("inlay:bad/inlay:0");
        let inventory = export::PinnedLegacyBackupInventory {
            revision: 1,
            assets: vec![
                synthetic_alias(&cas, "assets/flat.png", "asset", b"flat"),
                synthetic_alias(&cas, "assets/nested/flat.png", "asset", b"nested"),
                synthetic_alias(
                    &cas,
                    &format!("assets/{reserved_name}"),
                    "asset",
                    b"reserved asset",
                ),
                synthetic_alias(&cas, "bad/inlay", "inlay", b"remapped inlay"),
                synthetic_alias(&cas, &reserved_id, "inlay", b"reserved inlay"),
            ],
            owner_heads: vec![],
        };
        let mut pins = DurableCasJob::begin(
            &root.join("repository"),
            &Uuid::new_v4().to_string(),
            CasJobKind::OfficialPublicationOrExportPreparation,
            crate::asset_repository::job_pins::CasJobOwner::for_test(),
            0,
        )
        .unwrap();
        let result = prepare(
            CompatibilityTarget::PocketRisu,
            &root,
            &cas,
            &inventory,
            &mut pins,
            &crate::local_backup::NeverCancelled,
        )
        .unwrap();
        assert_eq!(read_entry(&result, &reserved_name), b"reserved asset");
        let mapped_asset = result.replacements["assets/nested/flat.png"]
            .strip_prefix("assets/")
            .unwrap();
        assert_ne!(mapped_asset, reserved_name);
        assert_eq!(read_entry(&result, mapped_asset), b"nested");
        let mapped_id = &result.inlay_replacements["bad/inlay"];
        assert_ne!(mapped_id, &reserved_id);
        assert_eq!(
            read_entry(&result, &format!("inlay/{mapped_id}.png")),
            b"remapped inlay"
        );
        assert_eq!(
            read_entry(&result, &format!("inlay/{reserved_id}.png")),
            b"reserved inlay"
        );
        assert_eq!(
            result
                .entries
                .iter()
                .map(|e| &e.logical_name)
                .collect::<HashSet<_>>()
                .len(),
            result.entries.len()
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn windows_names_and_case_collisions_keep_distinct_payload_references() {
        let root = std::env::temp_dir().join(format!("compatible-assets-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("repository")).unwrap();
        let cas = PayloadCas::new(root.join("repository")).unwrap();
        let mut assets: Vec<_> = [
            "assets/Test.png",
            "assets/test.png",
            "assets/CON.png",
            "assets/a:b.png",
            "assets/trailing.png ",
        ]
        .iter()
        .map(|key| synthetic_alias(&cas, key, "asset", key.as_bytes()))
        .collect();
        for id in [
            "Clip",
            "clip",
            "NUL",
            "trailing.",
            "item",
            "item.meta",
            "custom",
        ] {
            let mut alias = synthetic_alias(&cas, id, "inlay", id.as_bytes());
            if id == "item.meta" {
                alias.ext = "json".to_owned();
            }
            if id == "custom" {
                alias.ext = "mp:3".to_owned();
            }
            assets.push(alias);
        }
        let inventory = export::PinnedLegacyBackupInventory {
            revision: 1,
            assets,
            owner_heads: vec![],
        };
        for target in [CompatibilityTarget::RisuAi, CompatibilityTarget::PocketRisu] {
            let output = root.join(if target == CompatibilityTarget::RisuAi {
                "risu"
            } else {
                "pocket"
            });
            std::fs::create_dir(&output).unwrap();
            let mut pins = DurableCasJob::begin(
                &root.join("repository"),
                &Uuid::new_v4().to_string(),
                CasJobKind::OfficialPublicationOrExportPreparation,
                crate::asset_repository::job_pins::CasJobOwner::for_test(),
                0,
            )
            .unwrap();
            let result = prepare(
                target,
                &output,
                &cas,
                &inventory,
                &mut pins,
                &crate::local_backup::NeverCancelled,
            )
            .unwrap();
            assert!(!result.replacements.contains_key("assets/Test.png"));
            assert!(result.replacements.contains_key("assets/test.png"));
            let mut flat_names = HashSet::new();
            let imported_assets = output.join("imported-assets");
            let imported_inlays = output.join("imported-inlays");
            std::fs::create_dir(&imported_assets).unwrap();
            std::fs::create_dir(&imported_inlays).unwrap();
            for alias in inventory.assets.iter().filter(|a| a.kind == "asset") {
                let mapped = result
                    .replacements
                    .get(&alias.key)
                    .unwrap_or(&alias.key)
                    .strip_prefix("assets/")
                    .unwrap();
                assert!(safe_component(mapped));
                assert!(flat_names.insert(name_identity(mapped)));
                assert_eq!(read_entry(&result, mapped), alias.key.as_bytes());
                std::fs::OpenOptions::new()
                    .create_new(true)
                    .write(true)
                    .open(imported_assets.join(mapped))
                    .unwrap();
            }
            if target == CompatibilityTarget::PocketRisu {
                assert!(!result.inlay_replacements.contains_key("Clip"));
                for id in ["clip", "NUL", "trailing.", "item.meta"] {
                    assert!(result.inlay_replacements.contains_key(id));
                }
                let mut files = HashSet::new();
                for alias in inventory.assets.iter().filter(|a| a.kind == "inlay") {
                    let id = result
                        .inlay_replacements
                        .get(&alias.key)
                        .unwrap_or(&alias.key);
                    let ext = inlay_extension(&alias.ext);
                    assert!(reserve_inlay_files(id, &ext, &mut files));
                    for name in [format!("{id}.{ext}"), format!("{id}.meta.json")] {
                        std::fs::OpenOptions::new()
                            .create_new(true)
                            .write(true)
                            .open(imported_inlays.join(name))
                            .unwrap();
                    }
                    assert_eq!(
                        read_entry(&result, &format!("inlay/{id}.{ext}")),
                        alias.key.as_bytes()
                    );
                    assert!(result
                        .entries
                        .iter()
                        .any(|e| e.logical_name == format!("inlay_sidecar/{id}")));
                }
            }
        }
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn attachment_impact_counts_leased_conversations_and_true_zero() {
        let root = std::env::temp_dir().join(format!("compatible-impact-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("repository")).unwrap();
        let cas = PayloadCas::new(root.join("repository")).unwrap();
        let mut asset = synthetic_alias(&cas, "assets/bad.png", "asset", b"synthetic asset");
        asset.mime = "audio/mpeg".to_owned();
        let inlay = synthetic_alias(&cas, "bad/id", "inlay", b"synthetic inlay");
        let mut unused = synthetic_alias(&cas, "unused", "inlay", b"unused inlay");
        unused.ext = "mp:3".to_owned();
        let mut inventory = export::PinnedLegacyBackupInventory {
            revision: 1,
            assets: vec![asset, inlay, unused],
            owner_heads: vec![],
        };
        let mut prepared = PreparedAttachments::default();
        prepared
            .replacements
            .insert("assets/bad.png".into(), "assets/mapped.png".into());
        prepared
            .inlay_replacements
            .insert("bad/id".into(), "mapped".into());
        prepared
            .warning_codes
            .push("opaque-plugin-inlay-references-unverified".into());
        prepared
            .losses
            .push(("asset-playback-unverified".into(), 1, 15));
        let owner = AssetOwnerLocator::CharacterAdditionalAssets {
            character_id: "c3".into(),
        };
        prepared
            .owner_replacement_keys
            .insert(owner.clone(), vec!["assets/owner.png".into()]);
        prepared.owner_playback_unverified.insert(owner);
        let connection = rusqlite::Connection::open_in_memory().unwrap();
        connection.execute_batch("CREATE TABLE root(generation TEXT,value TEXT); CREATE TABLE bot_presets(generation TEXT,value TEXT); CREATE TABLE plugin_storage(generation TEXT,value TEXT); CREATE TABLE characters(generation TEXT,character_id TEXT,detail TEXT,configured_index INTEGER); CREATE TABLE conversations(generation TEXT,character_id TEXT,conversation_id TEXT,detail TEXT,configured_index INTEGER); CREATE TABLE messages(generation TEXT,character_id TEXT,conversation_id TEXT,value TEXT,message_index INTEGER);").unwrap();
        connection
            .execute("INSERT INTO root VALUES('leased','{}')", [])
            .unwrap();
        for (id, detail) in [
            ("c1", serde_json::json!({"image":"assets/bad.png"})),
            ("c3", serde_json::json!({})),
        ] {
            connection
                .execute(
                    "INSERT INTO characters VALUES('leased',?1,?2,0)",
                    rusqlite::params![id, detail.to_string()],
                )
                .unwrap();
        }
        for (character, chat, messages) in [
            (
                "c1",
                "a",
                serde_json::json!([{"role":"char","data":"{{inlay::bad/id}}"},{"role":"char","data":"{{inlay::bad/id}}"}]),
            ),
            (
                "c1",
                "b",
                serde_json::json!([{"role":"char","data":"\u{ef01}COLDSTORAGE\u{ef01}outer-raw"}]),
            ),
            (
                "c3",
                "a",
                serde_json::json!([{"role":"char","data":"bare bad/id and unused are not references","responseVariants":{"candidates":[{"messages":[{"role":"char","data":"{{inlay::bad/id}}"}]}]}}]),
            ),
        ] {
            connection
                .execute(
                    "INSERT INTO conversations VALUES('leased',?1,?2,'{}',0)",
                    rusqlite::params![character, chat],
                )
                .unwrap();
            for (ordinal, message) in messages.as_array().unwrap().iter().enumerate() {
                connection
                    .execute(
                        "INSERT INTO messages VALUES('leased',?1,?2,?3,?4)",
                        rusqlite::params![character, chat, message.to_string(), ordinal as i64],
                    )
                    .unwrap();
            }
        }
        let target = crate::persistent_store::ReadTarget {
            revision: 1,
            generation: "leased".into(),
        };
        count_affected_conversations(
            &mut prepared,
            &connection,
            &target,
            &inventory,
            &crate::local_backup::NeverCancelled,
        )
        .unwrap();
        for code in [
            "inlay-ids-remapped",
            "inlay-codec-playback-unverified",
            "converted-inlay-sidecars",
            "converted-inlay-provenance",
        ] {
            assert_eq!(
                prepared.affected_conversations[code],
                Some(2),
                "unexpected synthetic count category"
            );
        }
        assert_eq!(
            prepared.affected_conversations["converted-inlay-extension"],
            Some(0)
        );
        assert_eq!(
            prepared.affected_conversations["asset-paths-remapped"],
            Some(2)
        );
        assert_eq!(
            prepared.affected_conversations["asset-playback-unverified"],
            Some(3)
        );
        assert_eq!(
            prepared.affected_conversations["owner-asset-arrays-rehydrated"],
            Some(1)
        );
        assert_eq!(
            prepared.affected_conversations["opaque-plugin-inlay-references-unverified"],
            None
        );
        inventory.assets[1].metadata = serde_json::json!({
            "createdAt":456,"charId":"c1","chatId":"b",
            "pocketRisu":{"createdAt":123,"charId":"missing","chatId":"missing"},
        });
        count_affected_conversations(&mut prepared, &connection, &target, &inventory, &crate::local_backup::NeverCancelled).unwrap();
        assert_eq!(prepared.affected_conversations["converted-inlay-provenance"], Some(3));

        connection
            .execute(
                "INSERT INTO bot_presets VALUES('leased',?1)",
                [serde_json::json!({"image":"assets/bad.png"}).to_string()],
            )
            .unwrap();
        count_affected_conversations(
            &mut prepared,
            &connection,
            &target,
            &inventory,
            &crate::local_backup::NeverCancelled,
        )
        .unwrap();
        assert_eq!(
            prepared.affected_conversations["asset-paths-remapped"],
            None
        );
        assert_eq!(
            prepared.affected_conversations["asset-playback-unverified"],
            None
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn names_and_extensions_match_target_rules() {
        assert_eq!(safe_owner_extension("PNG"), "png");
        assert_eq!(safe_owner_extension(&"a".repeat(16)), "a".repeat(16));
        for extension in ["", "../png", "custom.codec", "a\\png", "abcdefghijklmnopq"] {
            assert_eq!(safe_owner_extension(extension), "bin");
        }
        assert_eq!(
            asset_name("assets/a.png", CompatibilityTarget::RisuAi).as_deref(),
            Some("a.png")
        );
        for key in [
            "assets/a.jpg",
            "assets/a/b.png",
            "assets/database.risudat",
            "assets/coldstorage_x.json",
        ] {
            assert!(asset_name(key, CompatibilityTarget::RisuAi).is_none());
        }
        assert_eq!(normalized_extension(" ..MP/3\\\0 "), "mp3");
        assert_eq!(normalized_extension("..."), "bin");
        assert_eq!(inlay_extension("custom.codec"), "bin");
        assert!(!safe_inlay_id("..metadata"));
        for name in [
            "CON",
            "nul.png",
            "AUX.jpeg",
            "COM1.txt",
            "LPT9",
            "COM¹.png",
            "trailing.",
            "trailing ",
            "bad:name",
            "a?b",
            "a\u{0001}b",
        ] {
            assert!(!safe_component(name), "unsafe synthetic name accepted");
        }
        assert!(safe_component("console.png"));
        assert!(safe_component("COM10.png"));
        assert!(supported_image_mime("image/png; charset=binary"));
        assert!(!supported_image_mime("audio/mpeg"));
        assert!(supported_image_extension("JPEG"));
        assert!(!supported_image_extension("mp3"));
        let mut names = HashSet::new();
        assert_ne!(
            allocate_asset_name("a", "png", &mut names),
            allocate_asset_name("a", "png", &mut names)
        );
    }

    #[test]
    fn copied_payload_hash_is_verified_and_source_is_isolated() {
        let root = std::env::temp_dir().join(format!("compatible-assets-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(root.join("repository")).unwrap();
        let cas = PayloadCas::new(root.join("repository")).unwrap();
        let payload = cas.prepare_bytes(b"synthetic attachment").unwrap();
        let mut pins = DurableCasJob::begin(
            &root.join("repository"),
            &Uuid::new_v4().to_string(),
            CasJobKind::OfficialPublicationOrExportPreparation,
            crate::asset_repository::job_pins::CasJobOwner::for_test(),
            0,
        )
        .unwrap();
        let path = root.join("copy");
        assert!(copy_verified(
            &cas,
            &mut pins,
            &payload.content_hash,
            u64::from(u32::MAX) + 1,
            CasObjectRole::DirectObject,
            &root.join("overflow"),
            &crate::local_backup::NeverCancelled,
        )
        .is_err());
        assert!(!root.join("overflow").exists());
        let missing = copy_verified(
            &cas,
            &mut pins,
            &"0".repeat(64),
            1,
            CasObjectRole::DirectObject,
            &root.join("missing"),
            &crate::local_backup::NeverCancelled,
        )
        .unwrap_err();
        assert_eq!(missing.code, "asset-missing");
        assert!(!root.join("missing").exists());
        copy_verified(
            &cas,
            &mut pins,
            &payload.content_hash,
            payload.byte_size,
            CasObjectRole::DirectObject,
            &path,
            &crate::local_backup::NeverCancelled,
        )
        .unwrap();
        let original = cas.object_path(&payload.content_hash).unwrap().unwrap();
        std::fs::write(&original, vec![0; payload.byte_size as usize]).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"synthetic attachment");
        assert!(copy_verified(
            &cas,
            &mut pins,
            &payload.content_hash,
            payload.byte_size,
            CasObjectRole::DirectObject,
            &root.join("corrupt"),
            &crate::local_backup::NeverCancelled
        )
        .is_err());
        // A body that only the Sync server holds is downloaded before it is pinned.
        use crate::server_sync::residency::test_remote;
        let store = crate::persistent_store::PersistentStore::open(&root.join("repository")).unwrap();
        let remote = cas.prepare_bytes(b"synthetic server-held attachment").unwrap();
        let interrupted = cas.prepare_bytes(b"synthetic interrupted attachment").unwrap();
        for (object, body) in [
            (&remote, b"synthetic server-held attachment"),
            (&interrupted, b"synthetic interrupted attachment"),
        ] {
            std::fs::remove_file(cas.object_path(&object.content_hash).unwrap().unwrap()).unwrap();
            test_remote::serve(&root.join("repository"), &object.content_hash, body.to_vec());
        }
        test_remote::hold(
            &root.join("repository"),
            &[
                (&remote.content_hash, remote.byte_size),
                (&interrupted.content_hash, interrupted.byte_size),
            ],
        );
        copy_verified(
            &cas,
            &mut pins,
            &remote.content_hash,
            remote.byte_size,
            CasObjectRole::DirectObject,
            &root.join("remote"),
            &crate::local_backup::NeverCancelled,
        )
        .unwrap();
        assert_eq!(std::fs::read(root.join("remote")).unwrap(), b"synthetic server-held attachment");
        assert_eq!(test_remote::fetched(&root.join("repository")), 1);
        // Cancelling once that download has started stops it before the body is stored.
        struct CancelWhileDownloading<'a>(&'a Path);
        impl CancellationProbe for CancelWhileDownloading<'_> {
            fn is_cancelled(&self) -> bool { test_remote::fetched(self.0) > 1 }
        }
        let error = copy_verified(
            &cas,
            &mut pins,
            &interrupted.content_hash,
            interrupted.byte_size,
            CasObjectRole::DirectObject,
            &root.join("interrupted"),
            &CancelWhileDownloading(&root.join("repository")),
        )
        .unwrap_err();
        assert_eq!(error.code, "cancelled");
        assert_eq!(test_remote::fetched(&root.join("repository")), 2);
        assert!(cas.stat_object(&interrupted.content_hash).unwrap().is_none());
        assert!(!root.join("interrupted").exists());
        drop(store);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn owner_manifest_reader_checks_bounds_hash_size_and_cancellation() {
        struct Cancel;
        impl CancellationProbe for Cancel {
            fn is_cancelled(&self) -> bool { true }
        }
        let root = tempfile::tempdir().unwrap();
        let repository = root.path().join("repository");
        std::fs::create_dir(&repository).unwrap();
        let cas = PayloadCas::new(&repository).unwrap();
        let bytes = owner_manifest_codec::encode_owner_manifest(&[]).unwrap();
        let manifest = cas.prepare_bytes(&bytes).unwrap();
        let never = crate::local_backup::NeverCancelled;
        assert!(read_owner_manifest(&cas, &manifest.content_hash, manifest.byte_size, &never).unwrap().is_empty());
        let oversized = read_owner_manifest(&cas, &manifest.content_hash, MAX_OWNER_MANIFEST_BYTES + 1, &never).unwrap_err();
        assert_eq!(oversized.code, "payload-too-large");
        assert_eq!(oversized.item_kind.as_deref(), Some("owner-manifest"));
        assert_eq!(read_owner_manifest(&cas, &manifest.content_hash, manifest.byte_size + 1, &never).unwrap_err().code, "invalid-source");
        assert_eq!(read_owner_manifest(&cas, &manifest.content_hash, manifest.byte_size, &Cancel).unwrap_err().code, "cancelled");
        let path = cas.object_path(&manifest.content_hash).unwrap().unwrap();
        std::fs::write(path, vec![0; bytes.len()]).unwrap();
        assert_eq!(read_owner_manifest(&cas, &manifest.content_hash, manifest.byte_size, &never).unwrap_err().code, "invalid-source");
    }
}
