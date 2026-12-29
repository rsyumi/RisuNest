use super::classification::{
    APPEARANCE_PRESET_FIELDS, CHARACTER_FIELDS, CONVERSATION_FIELDS, PRESET_FIELDS, ROOT_FIELDS,
};
use super::*;

/// The shared fields whose stored units this library has projected.
const META_KEY: &str = "projectedSharedFields";

/// Fields this build shares that app-v1.0.0 did not. A library without a record was last
/// opened by a build sharing at most the others.
const LISTED_SINCE_FIRST_RELEASE: &[(&str, &str)] = &[
    ("root", "appearancePresetId"),
    ("root", "authorNotePresets"),
    ("root", "blockedRealmCreators"),
    ("root", "hideRelatedLinks"),
    ("root", "inlayPreserveMetadata"),
    ("root", "loadoutApplyOptions"),
    ("root", "messageActions"),
    ("root", "moduleDisplayOrder"),
    ("root", "moduleFolders"),
    ("root", "nanogptInputMode"),
    ("root", "openrouterInputMode"),
    ("root", "radiusScale"),
    ("root", "risunestGoogleSearchBaseUrl"),
    ("root", "risunestScrollNavigation"),
    ("root", "risunestSyncStatusUi"),
    ("character", "onboarding"),
    ("conversation", "authorNotePreset"),
    ("conversation", "onboardingDone"),
    ("conversation", "promptPresetId"),
    ("preset", "openrouterRequestModelName"),
];

#[derive(Serialize, Deserialize, PartialEq)]
struct Projected {
    root: BTreeSet<String>,
    character: BTreeSet<String>,
    conversation: BTreeSet<String>,
    preset: BTreeSet<String>,
    #[serde(default)]
    appearance_preset: BTreeSet<String>,
}

impl Projected {
    fn current() -> Self {
        let set = |fields: &[&str]| fields.iter().map(|field| (*field).to_owned()).collect();
        Self {
            root: set(ROOT_FIELDS),
            character: set(CHARACTER_FIELDS),
            conversation: set(CONVERSATION_FIELDS),
            preset: set(PRESET_FIELDS),
            appearance_preset: set(APPEARANCE_PRESET_FIELDS),
        }
    }

    fn first_release() -> Self {
        let mut projected = Self::current();
        for (kind, field) in LISTED_SINCE_FIRST_RELEASE {
            projected.fields_mut(kind).remove(*field);
        }
        projected.appearance_preset.clear();
        projected
    }

    fn recorded(db: &Connection) -> StoreResult<Self> {
        let recorded: Option<String> = db
            .query_row("SELECT value FROM meta WHERE key=?1", [META_KEY], |r| r.get(0))
            .optional()?;
        // Projecting again finds nothing to fill, so a record this build cannot read starts over.
        Ok(recorded
            .and_then(|recorded| serde_json::from_str(&recorded).ok())
            .unwrap_or_else(Self::first_release))
    }

    fn fields_mut(&mut self, kind: &str) -> &mut BTreeSet<String> {
        match kind {
            "root" => &mut self.root,
            "character" => &mut self.character,
            "conversation" => &mut self.conversation,
            _ => &mut self.preset,
        }
    }
}

/// Whether the document a field unit patches exists and lacks that field.
fn lacks_field(tx: &Transaction<'_>, generation: &str, key: &UnitKey) -> StoreResult<bool> {
    use super::super::{query, record_fields, root_store};
    let p = key.components();
    let field = p.last().unwrap().as_str();
    if p[0] == "root" {
        return Ok(root_store::read_header(tx, generation)?.is_some()
            && matches!(root_store::read_field(tx, generation, field)?, root_store::RootFieldValue::Absent));
    }
    let owner = match p[0].as_str() {
        "character" => query::character_owner(&p[1]),
        "conversation" => query::conversation_owner(&p[1], &p[2]),
        _ => query::preset_owner(&p[1]),
    };
    Ok(query::record_exists(tx, generation, owner)?
        && matches!(
            record_fields::read_fields(tx, generation, owner, &[field])?.as_slice(),
            [record_fields::FieldValue::Absent]
        ))
}

/// Whether a large unit's body is stored. A build that did not share a field kept no body for
/// its large units, so such a unit waits for a later receive.
pub(in crate::persistent_store) fn body_stored(db: &Connection, value: &UnitValue) -> StoreResult<bool> {
    let UnitValue::Object { descriptor, .. } = value else { return Ok(true) };
    let Some(dependencies) = super::super::message_pages::dependency_objects(db, descriptor)? else { return Ok(false) };
    let mut present = db.prepare_cached("SELECT EXISTS(SELECT 1 FROM message_page_objects WHERE hash=?1)")?;
    for hash in std::iter::once(&descriptor.object_hash).chain(&dependencies) {
        if !present.query_row([hash], |row| row.get::<_, bool>(0))? { return Ok(false); }
    }
    Ok(true)
}

/// Stored units of the fields `projected` does not list, for documents of `generation` that
/// lack the field. Also returns whether `order/appearancePresets` should be refreshed after
/// applying those units.
fn lacking_units(
    tx: &Transaction<'_>,
    generation: &str,
    projected: &Projected,
) -> StoreResult<(Vec<(UnitKey, UnitValue)>, bool)> {
    let current = Projected::current();
    let mut lacking = Vec::new();
    let mut pending_appearance_presets = BTreeSet::new();
    let has_root = super::super::root_store::read_header(tx, generation)?.is_some();

    if has_root && projected.appearance_preset.is_empty() && !current.appearance_preset.is_empty() {
        let mut statement = tx.prepare(
            "SELECT key FROM lww_units WHERE json_extract(key,'$[0]')='exists' AND json_extract(key,'$[1]')='appearance-preset' ORDER BY key",
        )?;
        let keys = statement
            .query_map([], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        for key in keys {
            let key: UnitKey = wire(key.try_into())?;
            if !projection::known(&key) {
                continue;
            }
            let Some((_, value)) = read_unit(tx, &key)? else { continue };
            if matches!(value, UnitValue::Deleted) || !body_stored(tx, &value)? {
                continue;
            }
            let p = key.components();
            let id = &p[2];
            if parent_status_in_generation(tx, &key, Some(generation))? == "ready"
                && !projection::has_root_member(tx, generation, "appearancePresets", "id", id)?
            {
                pending_appearance_presets.insert(id.clone());
                lacking.push((key, value));
            }
        }
    }

    if has_root {
        let added: Vec<&String> = current
            .appearance_preset
            .difference(&projected.appearance_preset)
            .collect();
        if !added.is_empty() {
            let mut statement = tx.prepare(
                "SELECT key FROM lww_units WHERE json_extract(key,'$[0]')='appearance-preset' AND json_extract(key,'$[2]') IN (SELECT value FROM json_each(?1)) ORDER BY key",
            )?;
            let keys = statement
                .query_map(params![serde_json::to_string(&added)?], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
            for key in keys {
                let key: UnitKey = wire(key.try_into())?;
                if !projection::known(&key) {
                    continue;
                }
                let Some((_, value)) = read_unit(tx, &key)? else { continue };
                if matches!(value, UnitValue::Deleted) || !body_stored(tx, &value)? {
                    continue;
                }
                let p = key.components();
                if parent_status_in_generation(tx, &key, Some(generation))? == "ready"
                    && (pending_appearance_presets.contains(&p[1])
                        || projection::root_member_lacks_field(
                            tx,
                            generation,
                            "appearancePresets",
                            "id",
                            &p[1],
                            &p[2],
                        )?)
                {
                    lacking.push((key, value));
                }
            }
        }
    }

    let mut candidates = BTreeSet::new();
    for (kind, column, now, then) in [
        ("root", 1, &current.root, &projected.root),
        ("character", 2, &current.character, &projected.character),
        ("conversation", 3, &current.conversation, &projected.conversation),
        ("preset", 2, &current.preset, &projected.preset),
    ] {
        let added: Vec<&String> = now.difference(then).collect();
        if added.is_empty() {
            continue;
        }
        let mut statement = tx.prepare(&format!(
            "SELECT key FROM lww_units WHERE json_extract(key,'$[0]')=?1 AND json_extract(key,'$[{column}]') IN (SELECT value FROM json_each(?2))"
        ))?;
        let keys = statement.query_map(params![kind, serde_json::to_string(&added)?], |r| r.get::<_, String>(0))?;
        for key in keys {
            candidates.insert(key?);
        }
    }
    for key in candidates {
        let key: UnitKey = wire(key.try_into())?;
        if !projection::known(&key) {
            continue;
        }
        let Some((_, value)) = read_unit(tx, &key)? else { continue };
        if matches!(value, UnitValue::Deleted) || !body_stored(tx, &value)? {
            continue;
        }
        // Restoring an archived character projects every unit it holds.
        if parent_status_in_generation(tx, &key, Some(generation))? == "ready" && lacks_field(tx, generation, &key)? {
            lacking.push((key, value));
        }
    }
    let needs_appearance_order = has_root
        && projected.appearance_preset.is_empty()
        && !current.appearance_preset.is_empty()
        && read_unit(tx, &unit_key(&["order", "appearancePresets"])?)?
            .is_some_and(|(_, value)| !matches!(value, UnitValue::Deleted))
        && (!pending_appearance_presets.is_empty()
            || !matches!(
                super::super::root_store::read_field(tx, generation, "appearancePresets")?,
                super::super::root_store::RootFieldValue::Absent
            ));
    Ok((lacking, needs_appearance_order))
}

/// A backup an earlier build made holds units of fields that build did not share, while its
/// documents lack them.
pub(in crate::persistent_store) fn project_replacement_listed_fields(tx: &Transaction<'_>, generation: &str) -> StoreResult<()> {
    let (pending, needs_appearance_order) = lacking_units(tx, generation, &Projected::first_release())?;
    for (key, value) in pending {
        projection::apply(tx, generation, &key, &value)?;
    }
    if needs_appearance_order {
        projection::refresh_orders(tx, generation, &[unit_key(&["order", "appearancePresets"])?])?;
    }
    Ok(())
}

impl PersistentStore {
    /// A build that did not share a field kept its received units opaque, so the documents
    /// lack them. Projects those units once a build shares the field, without publishing them.
    pub(in crate::persistent_store) fn lww_project_listed_fields(&mut self) -> StoreResult<()> {
        let current = Projected::current();
        // Most opens find the record current, so they take no write lock.
        if Projected::recorded(&self.connection)? == current {
            return Ok(());
        }
        let tx = self.connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let recorded = Projected::recorded(&tx)?;
        if recorded == current {
            return Ok(());
        }
        let generation = active_generation(&tx)?;
        let (pending, needs_appearance_order) = lacking_units(&tx, &generation, &recorded)?;
        if !pending.is_empty() || needs_appearance_order {
            let revision = current_revision(&tx)? + 1;
            super::super::content_change_index::begin_mutation(&tx, &generation, revision, "server")?;
            for (key, value) in &pending {
                projection::apply(&tx, &generation, key, value)?;
            }
            if needs_appearance_order {
                projection::refresh_orders(&tx, &generation, &[unit_key(&["order", "appearancePresets"])?])?;
            }
            super::super::content_change_index::finish_mutation(&tx)?;
            commit::set_active(&tx, revision, &generation)?;
        }
        tx.execute(
            "INSERT INTO meta(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![META_KEY, serde_json::to_string(&current)?],
        )?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // app-v1.0.0 shared 295 root, 78 character, 22 conversation and 79 preset fields; the digest
    // covers the names of the first three as `kind:field` lines in order. A field listed after it and missing from
    // `LISTED_SINCE_FIRST_RELEASE` would stay out of the documents after an upgrade from a
    // build without a record, and after restoring an earlier backup.
    #[test]
    fn the_first_release_baseline_lists_only_what_app_v1_0_0_shared() {
        let baseline = Projected::first_release();
        assert_eq!((baseline.root.len(), baseline.character.len(), baseline.conversation.len()), (295, 78, 22));
        assert_eq!(baseline.preset.len(), 79);
        let names: String = [("root", &baseline.root), ("character", &baseline.character), ("conversation", &baseline.conversation)]
            .into_iter()
            .flat_map(|(kind, fields)| fields.iter().map(move |field| format!("{kind}:{field}
")))
            .collect();
        assert_eq!(risunest_sync_wire::hash(names.as_bytes()), "fc8aa6ccca3d53c942ff8e2c911f949e4f567ec6395a36dc4ad4147740153e4a");
    }
}
