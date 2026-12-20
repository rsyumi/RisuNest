//! Raw generation projection for portable archives. Never execute source DDL.
use super::record_fields::{self, RecordFamily, RecordOwner};
use super::{root_store, PersistentStore, StoreError, StoreResult, LOGICAL_V1_TABLES};
use crate::local_backup::CancellationProbe;
use rusqlite::{types::ValueRef, Connection, OptionalExtension, Row};
use sha2::{Digest, Sha256};

pub(crate) struct PortableTable {
    pub(crate) name: &'static str,
    /// SQL declaration types describe the live schema. Archive columns intentionally have no
    /// affinity: a damaged source's actual storage class must survive capture unchanged.
    pub(crate) columns: &'static [(&'static str, &'static str)],
    pub(crate) order: &'static str,
}

pub(crate) const TABLES: &[PortableTable] = &[
    PortableTable {
        name: "root",
        columns: &[("value", "TEXT")],
        order: "value",
    },
    PortableTable {
        name: "bot_presets",
        columns: &[
            ("preset_id", "TEXT"),
            ("configured_index", "INTEGER"),
            ("name", "TEXT"),
            ("image", "TEXT"),
            ("value", "TEXT"),
        ],
        order: "preset_id",
    },
    PortableTable {
        name: "characters",
        columns: &[
            ("character_id", "TEXT"),
            ("configured_index", "INTEGER"),
            ("recent_at", "INTEGER"),
            ("trashed", "INTEGER"),
            ("name", "TEXT"),
            ("image", "TEXT"),
            ("conversation_count", "INTEGER"),
            ("type", "TEXT"),
            ("creator_notes", "TEXT"),
            ("trash_time", "INTEGER"),
            ("detail", "TEXT"),
            ("archived_object", "TEXT"),
        ],
        order: "character_id",
    },
    PortableTable {
        name: "conversations",
        columns: &[
            ("character_id", "TEXT"),
            ("conversation_id", "TEXT"),
            ("configured_index", "INTEGER"),
            ("recent_at", "INTEGER"),
            ("name", "TEXT"),
            ("message_count", "INTEGER"),
            ("detail", "TEXT"),
        ],
        order: "character_id, conversation_id",
    },
    PortableTable {
        name: "messages",
        columns: &[
            ("character_id", "TEXT"),
            ("conversation_id", "TEXT"),
            ("message_index", "INTEGER"),
            ("message_id", "TEXT"),
            ("value", "TEXT"),
        ],
        order: "character_id, conversation_id, message_index",
    },
    PortableTable {
        name: "plugin_storage",
        columns: &[
            ("owner", "TEXT"),
            ("storage_key", "TEXT"),
            ("byte_size", "INTEGER"),
            ("ordinal", "INTEGER"),
            ("value", "TEXT"),
            ("claimed_from", "TEXT"),
            ("import_batch_id", "TEXT"),
            ("assigned_at", "INTEGER"),
        ],
        order: "owner, storage_key",
    },
    PortableTable {
        name: "asset_aliases",
        columns: &[
            ("logical_key", "TEXT"),
            ("object_hash", "TEXT"),
            ("kind", "TEXT"),
            ("size", "INTEGER"),
            ("mime", "TEXT"),
            ("name", "TEXT"),
            ("ext", "TEXT"),
            ("inlay_type", "TEXT"),
            ("width", "INTEGER"),
            ("height", "INTEGER"),
            ("metadata", "TEXT"),
        ],
        order: "kind, logical_key",
    },
    PortableTable {
        name: "asset_owner_heads",
        columns: &[
            ("owner_kind", "TEXT"),
            ("owner_locator", "TEXT"),
            ("present", "INTEGER"),
            ("manifest_hash", "TEXT"),
            ("entry_count", "INTEGER"),
        ],
        order: "owner_kind, owner_locator",
    },
];

impl PortableTable {
    pub(crate) fn column_list(&self) -> String {
        self.columns
            .iter()
            .map(|(name, _)| format!("\"{name}\""))
            .collect::<Vec<_>>()
            .join(", ")
    }

    fn names(&self) -> Vec<&'static str> {
        self.columns.iter().map(|(name, _)| *name).collect()
    }

    pub(crate) fn create_sql(&self) -> String {
        format!("CREATE TABLE {} ({})", self.name, self.column_list())
    }

    pub(crate) fn index_sql(&self) -> Option<(String, String)> {
        if self.columns.len() == 1 {
            return None;
        }
        let name = format!("portable_{}_order", self.name);
        Some((
            name.clone(),
            format!("CREATE INDEX {name} ON {} ({})", self.name, self.order),
        ))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) struct RawTableDigest {
    pub(crate) table: &'static str,
    pub(crate) rows: u64,
    pub(crate) sha256: [u8; 32],
}

pub(crate) fn create_raw_tables(destination: &Connection) -> StoreResult<()> {
    for table in TABLES {
        destination.execute_batch(&table.create_sql())?;
        if let Some((_, sql)) = table.index_sql() {
            destination.execute_batch(&sql)?;
        }
    }
    Ok(())
}

/// The released column of a table that holds its records' bodies, and their family.
fn record_column(table: &str) -> Option<(&'static str, RecordFamily)> {
    match table {
        "bot_presets" => Some(("value", RecordFamily::Preset)),
        "characters" => Some(("detail", RecordFamily::Character)),
        "conversations" => Some(("detail", RecordFamily::Conversation)),
        _ => None,
    }
}

/// The released tables a generation keeps under their own names: all but `root`.
fn generation_tables() -> impl Iterator<Item = &'static str> {
    LOGICAL_V1_TABLES.iter().map(|table| table.name).filter(|name| *name != "root")
}

fn quoted(generation: &str) -> String {
    generation.replace('\'', "''")
}

/// Where rows of the released shape come from: the raw tables of a portable archive, or one
/// generation of a library, whose root and record bodies are read through their stores.
#[derive(Clone, Copy)]
pub(crate) enum PortableSource<'a> {
    Raw(&'a Connection),
    Generation(&'a Connection, &'a str),
}

impl<'a> PortableSource<'a> {
    pub(crate) fn connection(&self) -> &'a Connection {
        match self {
            Self::Raw(db) | Self::Generation(db, _) => db,
        }
    }

    /// `sql` over this source's rows. A generation binds each released table name except
    /// `root` to its rows, so the SQL leaves the root to `root` and record bodies, named by
    /// `body_column`, to `body` and `record`.
    pub(crate) fn sql(&self, sql: &str) -> String {
        match self {
            Self::Raw(_) => sql.to_owned(),
            Self::Generation(_, generation) => {
                let generation = quoted(generation);
                let tables = generation_tables()
                    .map(|table| {
                        format!("{table} AS NOT MATERIALIZED (SELECT * FROM main.{table} WHERE generation = '{generation}')")
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                format!("WITH {tables} {sql}")
            }
        }
    }

    /// What SQL over this source selects for a table's record bodies: the released column of
    /// raw tables, and `NULL` for a generation.
    pub(crate) fn body_column(&self, table: &str) -> &'static str {
        match (self, record_column(table)) {
            (Self::Raw(_), Some((column, _))) => column,
            _ => "NULL",
        }
    }

    /// The root text, or `None` without a root. A raw source with several roots gives the first.
    pub(crate) fn root(&self) -> StoreResult<Option<String>> {
        match self {
            Self::Raw(db) => Ok(db.query_row("SELECT value FROM root", [], |row| row.get(0)).optional()?),
            Self::Generation(db, generation) => super::query::root_text(db, generation),
        }
    }

    /// The body of the record in `row` of `table`, with the column `body_column` names at `index`.
    pub(crate) fn body(&self, row: &Row<'_>, index: usize, table: &str, key1: &str, key2: &str) -> StoreResult<String> {
        match self {
            Self::Raw(_) => Ok(row.get(index)?),
            Self::Generation(db, generation) => super::query::record_body(db, generation, owner(table, key1, key2)?),
        }
    }

    /// The body of a record of `table` by its identity, or `None` when it does not exist.
    pub(crate) fn record(&self, table: &str, key1: &str, key2: &str) -> StoreResult<Option<String>> {
        match self {
            Self::Raw(db) => {
                let sql = match table {
                    "bot_presets" => "SELECT value FROM bot_presets WHERE preset_id = ?1 AND ?2 = ''",
                    "characters" => "SELECT detail FROM characters WHERE character_id = ?1 AND ?2 = ''",
                    "conversations" => "SELECT detail FROM conversations WHERE character_id = ?1 AND conversation_id = ?2",
                    _ => return Err(invalid("unreviewed portable record table")),
                };
                Ok(db.query_row(sql, rusqlite::params![key1, key2], |row| row.get(0)).optional()?)
            }
            Self::Generation(db, generation) => super::query::record_text(db, generation, owner(table, key1, key2)?),
        }
    }

    /// Visits the rows of `table` with `columns` in that order, sorted by `order`, until `each`
    /// returns false, and returns how many it visited. A generation's record rows carry their
    /// logical bodies and its root row the logical root text.
    pub(crate) fn visit(
        &self,
        table: &str,
        columns: &[&str],
        order: &str,
        each: &mut dyn FnMut(&[ValueRef<'_>]) -> StoreResult<bool>,
    ) -> StoreResult<u64> {
        let mut body = Vec::new();
        if let (Self::Generation(db, generation), "root") = (self, table) {
            if root_store::read_header(db, generation)?.is_none() {
                return Ok(0);
            }
            root_store::stream_root(db, generation, &mut body)?;
            each(&[ValueRef::Text(&body)])?;
            return Ok(1);
        }
        let record = match self {
            Self::Generation(..) => record_column(table)
                .and_then(|(column, family)| Some((columns.iter().position(|name| *name == column)?, family))),
            Self::Raw(_) => None,
        };
        let list = columns
            .iter()
            .enumerate()
            .map(|(index, name)| match record {
                Some((body, _)) if body == index => "NULL".to_owned(),
                _ => format!("\"{name}\""),
            })
            .collect::<Vec<_>>()
            .join(", ");
        let order = if order.is_empty() { String::new() } else { format!(" ORDER BY {order}") };
        let mut statement = self.connection().prepare(&self.sql(&format!("SELECT {list} FROM {table}{order}")))?;
        let mut rows = statement.query([])?;
        let mut count = 0_u64;
        while let Some(row) = rows.next()? {
            let mut values = (0..columns.len()).map(|index| row.get_ref(index)).collect::<rusqlite::Result<Vec<_>>>()?;
            if let (Self::Generation(db, generation), Some((index, family))) = (self, record) {
                let key = |index: usize| values[index].as_str().map_err(|_| invalid("portable record identity is not text"));
                let owner = match family {
                    RecordFamily::Conversation => RecordOwner { family, key1: key(0)?, key2: key(1)? },
                    _ => RecordOwner { family, key1: key(0)?, key2: "" },
                };
                body.clear();
                record_fields::stream_record(db, generation, owner, &mut body)?;
                values[index] = ValueRef::Text(&body);
            }
            count = count.checked_add(1).ok_or_else(|| invalid("portable row count overflow"))?;
            if !each(&values)? {
                break;
            }
        }
        Ok(count)
    }
}

fn owner<'k>(table: &str, key1: &'k str, key2: &'k str) -> StoreResult<RecordOwner<'k>> {
    let (_, family) = record_column(table).ok_or_else(|| invalid("unreviewed portable record table"))?;
    Ok(RecordOwner { family, key1, key2 })
}

/// A read-only connection to one generation, which every released table name but `root`
/// presents alone.
pub(crate) struct GenerationReader {
    connection: Connection,
    generation: String,
}

impl GenerationReader {
    pub(super) fn new(connection: Connection, generation: &str) -> Self {
        Self { connection, generation: generation.to_owned() }
    }

    pub(crate) fn source(&self) -> PortableSource<'_> {
        PortableSource::Generation(&self.connection, &self.generation)
    }
}

impl std::ops::Deref for GenerationReader {
    type Target = Connection;

    fn deref(&self) -> &Connection {
        &self.connection
    }
}

/// Presents one generation's rows under the released table names, with their stored columns,
/// so SQL on a reader of that generation never reaches another. The views are temp objects and
/// SQLite resolves an unqualified name in the temp schema first, so this needs a connection of
/// its own.
pub(crate) fn install_generation_views(
    destination: &Connection,
    generation: &str,
) -> StoreResult<()> {
    let generation = quoted(generation);
    for table in generation_tables() {
        destination.execute_batch(&format!(
            "CREATE TEMP VIEW {table} AS SELECT * FROM main.{table} WHERE generation='{generation}'"
        ))?;
    }
    Ok(())
}

pub(crate) const PRESENCE_BATCH: usize = 1024;

fn cancelled(probe: &dyn CancellationProbe) -> StoreResult<()> {
    if probe.is_cancelled() {
        return Err(StoreError::Validation {
            message: "portable capture cancelled".into(),
        });
    }
    Ok(())
}

/// Copy one stable read transaction into an already-created, owned archive catalog. Each row is
/// read in the released shape and bound as read. The transaction rolls back all tables on
/// cancellation/failure. Memory is one row with its record body.
fn copy_generation(
    source: &Connection,
    generation: &str,
    destination: &mut Connection,
    probe: &dyn CancellationProbe,
) -> StoreResult<Vec<RawTableDigest>> {
    validate_live_columns(source)?;
    let source = PortableSource::Generation(source, generation);
    let transaction = destination.transaction()?;
    let mut result = Vec::with_capacity(TABLES.len());
    for table in TABLES {
        cancelled(probe)?;
        let columns = table.column_list();
        let placeholders = (0..table.columns.len())
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let mut insert = transaction.prepare(&format!(
            "INSERT INTO {} ({columns}) VALUES ({placeholders})",
            table.name
        ))?;
        let mut digest = table_hasher(table);
        let count = source.visit(table.name, &table.names(), table.order, &mut |values| {
            cancelled(probe)?;
            digest.update([0xf0]);
            let sanitized_root = if table.name == "root" {
                match values[0] {
                    ValueRef::Text(bytes) => serde_json::from_slice::<serde_json::Value>(bytes).ok().and_then(|mut value| {
                        value.as_object_mut()?.remove("account")?;
                        serde_json::to_string(&value).ok()
                    }),
                    _ => None,
                }
            } else { None };
            for (index, value) in values.iter().enumerate() {
                let value = match sanitized_root.as_ref() {
                    Some(root) if index == 0 => ValueRef::Text(root.as_bytes()),
                    _ => *value,
                };
                hash_value(&mut digest, value);
                insert
                    .raw_bind_parameter(index + 1, rusqlite::types::ToSqlOutput::Borrowed(value))?;
            }
            insert.raw_execute()?;
            Ok(true)
        })?;
        digest.update(count.to_le_bytes());
        result.push(RawTableDigest {
            table: table.name,
            rows: count,
            sha256: digest.finalize().into(),
        });
    }
    cancelled(probe)?;
    transaction.commit()?;
    Ok(result)
}

impl PersistentStore {
    pub(crate) fn portable_staged_counts(&self, staging: &str) -> StoreResult<(u64, u64)> {
        Ok((
            self.connection.query_row("SELECT count(*) FROM characters WHERE generation=?1", [staging], |row| row.get::<_, i64>(0))? as u64,
            self.connection.query_row("SELECT count(*) FROM bot_presets WHERE generation=?1", [staging], |row| row.get::<_, i64>(0))? as u64,
        ))
    }
    pub(crate) fn portable_source_generation(&self, lease: &str) -> StoreResult<String> {
        let (_, target) = self.read_view(Some(lease))?;
        Ok(target.generation.clone())
    }
    pub(crate) fn capture_portable_units(&self, lease: &str, destination: &Connection, probe: &dyn CancellationProbe) -> StoreResult<super::external_capture::BackupDependencyInventory> {
        use super::external_capture::BackupBodyRole;
        let units = {
            let mut insert = destination.prepare("INSERT INTO backup_units VALUES(?1,?2)")?;
            crate::external_storage::capture::OriginalBackupUnits::capture(&self.repository_root, |emit| {
                self.lww_visit_backup_units(lease, probe, &mut |key, value| {
                    insert.execute(rusqlite::params![key.as_str(), serde_json::to_string(&value)?])?;
                    emit(key, value)
                })
            })?
        };
        destination.execute_batch("CREATE TEMP TABLE backup_payload_spool(hash TEXT PRIMARY KEY,body BLOB NOT NULL)")?;
        let inventory = self.lww_backup_dependency_inventory_streamed(lease, &units, probe, true, &mut |hash,body,role| {
            cancelled(probe)?;
            match role {
                BackupBodyRole::Control=>{destination.execute("INSERT INTO backup_controls VALUES(?1,?2)",rusqlite::params![hash,body])?;},
                BackupBodyRole::Payload=>{destination.execute("INSERT INTO backup_payload_spool VALUES(?1,?2)",rusqlite::params![hash,body])?;},
            }
            Ok(())
        })?;
        for (hash, size) in &inventory.payloads {
            let size=size.ok_or_else(||invalid("original payload size is unavailable"))?;
            destination.execute("INSERT INTO backup_payloads VALUES(?1,?2,?3)",rusqlite::params![hash,i64::try_from(size).map_err(|_|invalid("original payload size exceeds SQLite limit"))?,inventory.record_payloads.contains(hash)])?;
        }
        Ok(inventory)
    }

    /// Stages the original units of a portable backup as the source units of
    /// `staging_id` and verifies the controls and payloads they name.
    pub(crate) fn stage_portable_units(&mut self, staging_id: &str, source: &Connection, probe: &dyn CancellationProbe) -> StoreResult<()> {
        let mut large = std::collections::BTreeSet::new();
        let mut manifests = Vec::new();
        {
            let writer = self.replacement_source_writer(staging_id)?;
            let mut statement = source.prepare("SELECT key,value FROM backup_units ORDER BY key")?;
            let mut rows = statement.query([])?;
            while let Some(row) = rows.next()? {
                cancelled(probe)?;
                let key: risunest_sync_wire::unit::UnitKey = row.get::<_,String>(0)?.try_into().map_err(|_|invalid("invalid original unit key"))?;
                let value: risunest_sync_wire::unit::UnitValue = serde_json::from_str(&row.get::<_,String>(1)?)?;
                value.validate().map_err(|e| invalid(&e.to_string()))?;
                large.extend(super::external_capture::control_body_hash(&key,&value));
                manifests.extend(super::external_capture::message_manifest_hash(&key,&value));
                writer.put(&key,&value)?;
            }
            writer.finish()?;
        }
        let temporary=tempfile::tempdir_in(&self.snapshots_dir)?;
        let certified=crate::sqlite_open::open(temporary.path().join("certified.sqlite"))?;
        // A scratch table that is dropped with its directory, so no commit needs to be durable.
        certified.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-16384; PRAGMA temp_store=FILE;
            CREATE TABLE controls(hash TEXT PRIMARY KEY,body BLOB NOT NULL); BEGIN")?;
        let read_manifest = |hash: &str| -> StoreResult<Option<Vec<u8>>> {
            Ok(source.query_row("SELECT body FROM backup_controls WHERE hash=?1",[hash],|row|row.get(0)).optional()?)
        };
        let pages = super::external_capture::OriginalMessagePages::from_manifests(manifests,&read_manifest);
        // A control above the bound must be a unit body, part list or declared message page.
        let read = |hash: &str| -> StoreResult<Option<Vec<u8>>> {
            let row: Option<(i64,Option<Vec<u8>>)> = source.query_row("SELECT length(body),CASE WHEN length(body)<=?2 THEN body END FROM backup_controls WHERE hash=?1",
                rusqlite::params![hash,risunest_sync_wire::MAX_METADATA_BYTES as i64],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
            let Some((length,body)) = row else {return Ok(None)};
            if body.is_some() {return Ok(body)}
            let length = u64::try_from(length).map_err(|_|invalid("invalid original control length"))?;
            if !large.contains(hash)
                && pages.page(hash)?.is_none_or(|page|page.byte_length.0 != length) {
                return Ok(None);
            }
            Ok(source.query_row("SELECT body FROM backup_controls WHERE hash=?1",[hash],|row|row.get(0)).optional()?)
        };
        let inventory = super::external_capture::streamed_unit_dependency_inventory(self.replacement_source_units(staging_id),
            &read,
            &|hash| {
                let size:Option<i64>=source.query_row("SELECT byte_length FROM backup_payloads WHERE hash=?1",[hash],|row|row.get(0)).optional()?;
                size.map(|size|u64::try_from(size).map_err(|_|invalid("invalid original payload size"))).transpose()
            },probe,true,&mut |hash,body,role| {
                if role!=super::external_capture::BackupBodyRole::Control {return Err(invalid("payload body is misclassified as an original control"));}
                certified.execute("INSERT INTO controls VALUES(?1,?2)",rusqlite::params![hash,body])?;
                Ok(())
            })?;
        certified.execute_batch("COMMIT")?;
        let controls:i64=source.query_row("SELECT COUNT(*) FROM backup_controls",[],|row|row.get(0))?;
        if usize::try_from(controls).ok()!=Some(inventory.controls.len()) {return Err(invalid("unreferenced original control"));}
        for hash in inventory.controls.keys() {
            let present:bool=source.query_row("SELECT EXISTS(SELECT 1 FROM backup_controls WHERE hash=?1)",[hash],|row|row.get(0))?;
            if !present {return Err(invalid("missing original control"));}
        }
        let payloads:i64=source.query_row("SELECT COUNT(*) FROM backup_payloads",[],|row|row.get(0))?;
        if usize::try_from(payloads).ok()!=Some(inventory.payloads.len()) {return Err(invalid("unreferenced original payload"));}
        for (hash,size) in &inventory.payloads {
            let row:Option<(i64,bool)>=source.query_row("SELECT byte_length,record FROM backup_payloads WHERE hash=?1",[hash],|row|Ok((row.get(0)?,row.get(1)?))).optional()?;
            let expected_size=size.ok_or_else(||invalid("original payload size is unavailable"))?;
            if row!=Some((i64::try_from(expected_size).map_err(|_|invalid("original payload size exceeds SQLite limit"))?,inventory.record_payloads.contains(hash))) {return Err(invalid("original payload metadata differs"));}
        }
        let mut statement=certified.prepare("SELECT hash,body FROM controls ORDER BY hash")?;
        let mut rows=statement.query([])?;
        while let Some(row)=rows.next()? {
            cancelled(probe)?;
            super::message_pages::put_object(&self.connection,&row.get::<_,String>(0)?,&row.get::<_,Vec<u8>>(1)?)?;
        }
        for unit in self.replacement_source_units(staging_id) {
            let (key,value) = unit?;
            super::lww::validate_received(&self.connection,&key,&value)?;
        }
        Ok(())
    }

    pub(crate) fn capture_portable_records(
        &self,
        lease: &str,
        destination: &mut Connection,
        probe: &dyn CancellationProbe,
    ) -> StoreResult<Vec<RawTableDigest>> {
        let (source, target) = self.read_view(Some(lease))?;
        copy_generation(source, &target.generation, destination, probe)
    }

    pub(crate) fn portable_object_present(&self, hash: &str, expected_size:u64) -> StoreResult<bool> {
        risunest_sync_wire::validate_hash(hash).map_err(|e| super::StoreError::Validation { message: e.to_string() })?;
        match crate::asset_repository::PayloadCas::new(&self.repository_root)?.stat_object(hash)? {
            None=>Ok(false),
            Some(size) if size==expected_size=>Ok(true),
            Some(_)=>Err(invalid("existing portable payload size mismatch")),
        }
    }

    /// Local body sizes for many objects, validating the repository once per batch rather than
    /// once per object.
    pub(crate) fn portable_object_sizes(&self, hashes: &[&str]) -> StoreResult<Vec<Option<u64>>> {
        let scan = crate::asset_repository::PayloadCas::new(&self.repository_root)?.into_read_scan();
        let mut sizes = Vec::with_capacity(hashes.len());
        for batch in hashes.chunks(PRESENCE_BATCH) {
            match scan.stat_objects(batch.iter().copied()) {
                Ok(batch) => sizes.extend(batch),
                // A write that creates a shard during the batch changes the scanned hierarchy;
                // the per-object check gives the same answer without that requirement.
                Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
                    let cas = crate::asset_repository::PayloadCas::new(&self.repository_root)?;
                    for hash in batch {
                        sizes.push(cas.stat_object(hash)?);
                    }
                }
                Err(error) => return Err(error.into()),
            }
        }
        Ok(sizes)
    }

    pub(crate) fn portable_objects_present(&self, objects: &[(&str, u64)]) -> StoreResult<Vec<bool>> {
        let hashes = objects.iter().map(|(hash, _)| *hash).collect::<Vec<_>>();
        self.portable_object_sizes(&hashes)?
            .into_iter()
            .zip(objects)
            .map(|(size, (_, expected))| match size {
                None => Ok(false),
                Some(size) if size == *expected => Ok(true),
                Some(_) => Err(invalid("existing portable payload size mismatch")),
            })
            .collect()
    }

    pub(crate) fn portable_objects_registered(&self, objects: &[(&str, u64)]) -> StoreResult<Vec<bool>> {
        let hashes = objects.iter().map(|(hash, _)| *hash).collect::<Vec<_>>();
        let mut select = self.connection.prepare_cached(
            "SELECT o.byte_size,d.object_hash IS NOT NULL FROM json_each(?1) q
             LEFT JOIN asset_objects o ON o.object_hash=q.value
             LEFT JOIN asset_object_deletions d ON d.object_hash=q.value ORDER BY q.key")?;
        let mut rows = select.query([serde_json::to_string(&hashes)?])?;
        let mut registered = Vec::with_capacity(objects.len());
        for (_, expected) in objects {
            let row = rows.next()?.ok_or_else(|| invalid("incomplete portable registration lookup"))?;
            let size: Option<i64> = row.get(0)?;
            if size.is_some_and(|size| u64::try_from(size).ok() != Some(*expected)) {
                return Err(invalid("registered portable payload size mismatch"));
            }
            registered.push(size.is_some() && !row.get::<_, bool>(1)?);
        }
        Ok(registered)
    }

    /// Prepare raw rows without activating them. The file restore coordinator must additionally
    /// validate payloads, owner manifests and the F0 reference contract, publish recovery, and
    /// obtain the existing replacement fence before using the normal commit API.
    pub(crate) fn stage_portable_records(
        &mut self,
        source: PortableSource<'_>,
        probe: &dyn CancellationProbe,
    ) -> StoreResult<super::StagingResult> {
        super::portable_validation::validate_records(source, probe)?;
        let stage = self.replace_begin()?;
        let result = (|| -> StoreResult<()> {
            let transaction = self.connection.transaction()?;
            let staging = stage.staging_id.as_str();
            let mut expected = Vec::with_capacity(TABLES.len());
            for table in TABLES {
                cancelled(probe)?;
                let record = record_column(table.name);
                let mut columns = table
                    .columns
                    .iter()
                    .map(|(name, _)| match record {
                        Some((column, family)) if column == *name => family.parent().1.to_owned(),
                        _ => format!("\"{name}\""),
                    })
                    .collect::<Vec<_>>();
                if record.is_some() {
                    columns.push("external_fields".to_owned());
                }
                let placeholders = (0..=columns.len())
                    .map(|_| "?")
                    .collect::<Vec<_>>()
                    .join(",");
                // The root is written by the root store, so only the other tables take rows here.
                let mut insert = (table.name != "root")
                    .then(|| {
                        transaction.prepare(&format!(
                            "INSERT INTO {} (generation,{}) VALUES ({placeholders})",
                            table.name,
                            columns.join(",")
                        ))
                    })
                    .transpose()?;
                let body_index = record.and_then(|(column, _)| table.columns.iter().position(|(name, _)| *name == column));
                let mut message_owner: Option<(String, String)> = None;
                let mut digest = table_hasher(table);
                let mut staged = 0u64;
                let count = source.visit(table.name, &table.names(), table.order, &mut |values| {
                    cancelled(probe)?;
                    digest.update([0xf0]);
                    for value in values {
                        hash_value(&mut digest, *value);
                    }
                    if let Some(insert) = insert.as_mut() {
                        let compact = match (record, body_index) {
                            (Some((_, family)), Some(index)) => {
                                let key = |index: usize| values[index].as_str().map_err(|_| invalid("portable record identity is not text"));
                                let owner = match family {
                                    RecordFamily::Conversation => RecordOwner { family, key1: key(0)?, key2: key(1)? },
                                    _ => RecordOwner { family, key1: key(0)?, key2: "" },
                                };
                                let body = values[index].as_bytes().map_err(|_| invalid("portable record body is not text"))?;
                                Some((index, super::commit::write_record_text(&transaction, staging, owner, body)?))
                            }
                            _ => None,
                        };
                        insert.raw_bind_parameter(1, staging)?;
                        for (index, value) in values.iter().enumerate() {
                            let value = match &compact {
                                Some((body, record)) if *body == index => ValueRef::Text(record.compact.as_bytes()),
                                _ => *value,
                            };
                            insert.raw_bind_parameter(index + 2, rusqlite::types::ToSqlOutput::Borrowed(value))?;
                        }
                        if let Some((_, record)) = &compact {
                            insert.raw_bind_parameter(values.len() + 2, record.external_fields.as_str())?;
                        }
                        insert.raw_execute()?;
                    } else {
                        let root = values[0].as_bytes().map_err(|_| invalid("portable root is not text"))?;
                        root_store::write_root(&transaction, staging, &mut &root[..], root.len() as u64)?;
                    }
                    staged += 1;
                    if staged % 128 == 0 { probe.backup_items_examined(128); }
                    if table.name == "messages" {
                        let text = |index: usize| -> StoreResult<String> {
                            Ok(values[index].as_str().map_err(|_| invalid("portable message owner is not text"))?.to_owned())
                        };
                        let owner = (text(0)?, text(1)?);
                        if message_owner.as_ref().is_some_and(|previous| previous != &owner) {
                            let (character, conversation) = message_owner.take().unwrap();
                            super::message_pages::stage_conversation_pages(
                                &transaction, staging, &character, &conversation, &|| cancelled(probe),
                            )?;
                        }
                        let index = values[2].as_i64().map_err(|_| invalid("portable message index is not an integer"))?;
                        if index % 128 == 127 {
                            super::message_pages::stage_conversation_pages(
                                &transaction, staging, &owner.0, &owner.1, &|| cancelled(probe),
                            )?;
                        }
                        message_owner = Some(owner);
                    }
                    Ok(true)
                })?;
                if let Some((character, conversation)) = message_owner {
                    super::message_pages::stage_conversation_pages(
                        &transaction, staging, &character, &conversation, &|| cancelled(probe),
                    )?;
                }
                if count % 128 != 0 { probe.backup_items_examined(count % 128); }
                digest.update(count.to_le_bytes());
                expected.push(RawTableDigest { table: table.name, rows: count, sha256: digest.finalize().into() });
            }
            if digest_tables(PortableSource::Generation(&transaction, staging), probe)? != expected {
                return Err(invalid("portable staging changed raw SQL values"));
            }
            // A library saved before activation gave every embedded module an id may hold one
            // without it, and every later root save names that module's owner by its id.
            let header = root_store::read_header(&transaction, staging)?;
            if header.is_some_and(|header| !header.exceptional) {
                let mut fields = super::query::read_root_fields(&transaction, staging, &["personas"])?;
                if super::record_projection::assign_embedded_module_ids(&mut fields) {
                    root_store::set_field(&transaction, staging, "personas", &serde_json::to_vec(&fields["personas"])?)?;
                }
            } else if let Some(root) = super::query::root_text(&transaction, staging)? {
                if let Ok(mut value) = serde_json::from_str::<serde_json::Value>(&root) {
                    if value.as_object_mut().is_some_and(super::record_projection::assign_embedded_module_ids) {
                        let root = serde_json::to_string(&value)?;
                        root_store::write_root(&transaction, staging, &mut root.as_bytes(), root.len() as u64)?;
                    }
                }
            }
            {
                let mut conversations = transaction
                    .prepare("SELECT character_id,conversation_id FROM conversations WHERE generation=?1 AND message_count=0")?;
                let conversations = conversations.query_map([staging], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))?;
                for conversation in conversations {
                    let (character, conversation) = conversation?;
                    super::message_pages::stage_conversation_pages(
                        &transaction, staging, &character, &conversation, &|| cancelled(probe),
                    )?;
                }
            }
            cancelled(probe)?;
            transaction.commit()?;
            Ok(())
        })();
        if let Err(error) = result {
            self.replace_abort(&stage.staging_id)?;
            return Err(error);
        }
        Ok(stage)
    }
}

#[cfg(test)]
pub(crate) fn digest_raw_tables(
    source: &Connection,
    probe: &dyn CancellationProbe,
) -> StoreResult<Vec<RawTableDigest>> {
    digest_tables(PortableSource::Raw(source), probe)
}

fn digest_tables(
    source: PortableSource<'_>,
    probe: &dyn CancellationProbe,
) -> StoreResult<Vec<RawTableDigest>> {
    let mut result = Vec::with_capacity(TABLES.len());
    for table in TABLES {
        let mut digest = table_hasher(table);
        let count = source.visit(table.name, &table.names(), table.order, &mut |values| {
            cancelled(probe)?;
            digest.update([0xf0]);
            for value in values {
                hash_value(&mut digest, *value);
            }
            Ok(true)
        })?;
        digest.update(count.to_le_bytes());
        result.push(RawTableDigest {
            table: table.name,
            rows: count,
            sha256: digest.finalize().into(),
        });
    }
    cancelled(probe)?;
    Ok(result)
}

fn table_hasher(table: &PortableTable) -> Sha256 {
    let mut hash = Sha256::new();
    hash.update(b"risunest-portable-sql-v1\0");
    hash.update((table.name.len() as u64).to_le_bytes());
    hash.update(table.name.as_bytes());
    hash.update((table.columns.len() as u64).to_le_bytes());
    hash
}

fn hash_value(hash: &mut Sha256, value: ValueRef<'_>) {
    match value {
        ValueRef::Null => hash.update([0]),
        ValueRef::Integer(value) => {
            hash.update([1]);
            hash.update(value.to_le_bytes());
        }
        ValueRef::Real(value) => {
            hash.update([2]);
            hash.update(value.to_bits().to_le_bytes());
        }
        ValueRef::Text(value) => {
            hash.update([3]);
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value);
        }
        ValueRef::Blob(value) => {
            hash.update([4]);
            hash.update((value.len() as u64).to_le_bytes());
            hash.update(value);
        }
    }
}

fn validate_live_columns(source: &Connection) -> StoreResult<()> {
    // Operational generation rows are explicitly excluded, never inherited from the live-store
    // cleanup list. A newly introduced family must be classified before claiming full capture.
    let captured = |name: &str| {
        LOGICAL_V1_TABLES
            .iter()
            .filter(|table| TABLES.iter().any(|captured| captured.name == table.name))
            .any(|table| table.sources.contains(&name))
    };
    let mut tables = source.prepare("SELECT name FROM sqlite_master WHERE type='table'")?;
    let mut names = tables.query([])?;
    while let Some(row) = names.next()? {
        let name: String = row.get(0)?;
        let generation: bool = source.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name='generation')",
            [&name],
            |r| r.get(0),
        )?;
        if generation
            && !captured(&name)
            && !matches!(
                name.as_str(),
                "asset_alias_replacement_candidates"
                    | "snapshot_original_meta"
                    | "snapshot_leases"
                    | "content_change_context"
                    | "content_changes"
                    | "content_change_consumers"
                    | "content_change_floor"
                    | "message_page_indexes"
                    | "message_page_manifests"
                    | "replacement_source_units"
                    | "root_changes"
                    | "record_entry_pages"
            )
        {
            return Err(invalid(&format!(
                "unclassified generation-scoped source table: {name}"
            )));
        }
    }
    // The root's tables are checked when the library opens.
    for table in TABLES.iter().filter(|table| table.name != "root") {
        let mut statement = source.prepare(&format!("PRAGMA table_info({})", table.name))?;
        let actual = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(1)?, row.get::<_, String>(2)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let record = record_column(table.name);
        let mut expected = std::iter::once(("generation".to_owned(), "TEXT".to_owned()))
            .chain(table.columns.iter().map(|(name, kind)| match record {
                Some((column, family)) if column == *name => (family.parent().1.to_owned(), (*kind).to_owned()),
                _ => ((*name).to_owned(), (*kind).to_owned()),
            }))
            .collect::<Vec<_>>();
        if record.is_some() {
            expected.push(("external_fields".to_owned(), "TEXT".to_owned()));
        }
        if table.name=="messages" {
            expected.extend([("canonical_hash".to_owned(),"TEXT".to_owned()),("canonical_size".to_owned(),"INTEGER".to_owned())]);
        }
        if actual != expected {
            return Err(invalid(
                "portable source columns differ from the reviewed schema",
            ));
        }
    }
    Ok(())
}

fn invalid(message: &str) -> StoreError {
    StoreError::Validation {
        message: message.into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::params;
    struct Never;
    impl CancellationProbe for Never {
        fn is_cancelled(&self) -> bool {
            false
        }
    }

    fn library() -> Connection {
        let mut source = Connection::open_in_memory().unwrap();
        super::super::schema::initialize(&mut source).unwrap();
        source
    }

    fn put_root(source: &mut Connection, generation: &str, root: &str) {
        let transaction = source.transaction().unwrap();
        root_store::write_root(&transaction, generation, &mut root.as_bytes(), root.len() as u64).unwrap();
        transaction.commit().unwrap();
    }

    #[test]
    fn portable_presence_checks_physical_metadata_without_hashing_present_bodies() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let bytes=b"synthetic physically present payload";
        let hash=risunest_sync_wire::hash(bytes);
        store.asset_object_catalog().register(&[super::super::asset_object_catalog::AssetObjectRegistration {object_hash:hash.clone(),byte_size:bytes.len() as u64}],0).unwrap();
        assert!(!store.portable_object_present(&hash,bytes.len() as u64).unwrap());
        let cas=crate::asset_repository::PayloadCas::new(directory.path()).unwrap();
        cas.prepare_bytes(bytes).unwrap();
        crate::asset_repository::body_io::reset_body_io();
        assert!(store.portable_object_present(&hash,bytes.len() as u64).unwrap());
        let observed=crate::asset_repository::body_io::take_body_io();
        assert!(observed.complete());
        assert_eq!(observed.asset_work().opens,0);
        assert_eq!(observed.asset_work().read_bytes,0);
        assert!(observed.asset_work().body_sha.values().all(|work|work.bytes==0));
        assert!(store.portable_object_present(&hash,bytes.len() as u64+1).is_err());
    }

    #[test]
    fn portable_capture_excludes_root_account_but_keeps_other_values() {
        let mut source = library();
        put_root(&mut source, "chosen", r#"{"account":{"token":"synthetic-secret"},"username":"Synthetic"}"#);
        let mut output = rusqlite::Connection::open_in_memory().unwrap();
        create_raw_tables(&output).unwrap();
        copy_generation(&source, "chosen", &mut output, &Never).unwrap();
        let encoded: String = output.query_row("SELECT value FROM root", [], |row| row.get(0)).unwrap();
        let value: serde_json::Value = serde_json::from_str(&encoded).unwrap();
        assert_eq!(value, serde_json::json!({"username":"Synthetic"}));
        let original = super::super::query::root_text(&source, "chosen").unwrap().unwrap();
        assert!(original.contains("synthetic-secret"));
    }

    #[test]
    fn portable_restore_assigns_a_persona_module_id_without_rewriting_other_fields() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let raw = Connection::open_in_memory().unwrap();
        create_raw_tables(&raw).unwrap();
        let root = r#"{"unrelated":{"x" : 1,"x":2},"personas":[{"id":"p","embeddedModule":{}}]}"#;
        raw.execute("INSERT INTO root(value) VALUES(?1)", [root]).unwrap();
        let staging = store.stage_portable_records(PortableSource::Raw(&raw), &Never).unwrap().staging_id;
        let restored = super::super::query::root_text(&store.connection, &staging).unwrap().unwrap();
        assert!(restored.contains(r#""unrelated":{"x" : 1,"x":2}"#));
        let value: serde_json::Value = serde_json::from_str(&restored).unwrap();
        assert_eq!(value["personas"][0]["embeddedModule"]["id"], super::super::record_projection::embedded_module_id("p"));
    }

    #[test]
    fn portable_capture_reads_the_leased_revision_after_a_live_commit() {
        let directory = tempfile::tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let stage = store.replace_begin().unwrap();
        store
            .replace_put_root(&stage.staging_id, &serde_json::json!({"marker":"before"}))
            .unwrap();
        store.replace_commit(&stage.staging_id, Some(0)).unwrap();
        let lease = store.acquire_revision(1).unwrap().lease;
        let next = store.replace_begin().unwrap();
        store
            .replace_put_root(&next.staging_id, &serde_json::json!({"marker":"after"}))
            .unwrap();
        store.replace_commit(&next.staging_id, Some(1)).unwrap();
        let mut output = Connection::open_in_memory().unwrap();
        create_raw_tables(&output).unwrap();
        let captured = store
            .capture_portable_records(&lease, &mut output, &Never)
            .unwrap();
        assert_eq!(captured, digest_raw_tables(&output, &Never).unwrap());
        assert_eq!(
            output
                .query_row("SELECT value FROM root", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "{\"marker\":\"before\"}"
        );
        store.release_revision(&lease).unwrap();
    }

    #[test]
    #[ignore = "compares pinned-source statement work on small synthetic captures"]
    fn measure_portable_capture_and_staging_source_work() {
        use std::sync::{Arc, atomic::{AtomicUsize, Ordering}};
        fn sample(connection: &Connection) -> Arc<AtomicUsize> {
            let steps = Arc::new(AtomicUsize::new(0));
            let observed = steps.clone();
            connection.progress_handler(16, Some(move || { observed.fetch_add(16, Ordering::Relaxed); false })).unwrap();
            steps
        }
        for count in [64, 128] {
            let directory = tempfile::tempdir().unwrap();
            let mut store = PersistentStore::open(directory.path()).unwrap();
            let stage = store.replace_begin().unwrap().staging_id;
            store.replace_put_root(&stage, &serde_json::json!({"language":"en"})).unwrap();
            let presets = (0..count).map(|i| serde_json::json!({"id":format!("p{i}"),"name":format!("preset {i}"),"temperature":0.5}))
                .collect::<Vec<_>>();
            store.replace_put_presets(&stage, &presets).unwrap();
            let message_bytes = count * 1024;
            store.replace_add_characters(&stage, &[serde_json::json!({
                "chaId":"synthetic-owner","type":"character","name":"Synthetic",
                "chats":[{"id":"concentrated-chat","name":"Synthetic","message":[
                    {"role":"user","chatId":"large-message","data":"m".repeat(message_bytes)}
                ]}]
            })]).unwrap();
            store.replace_commit(&stage, Some(0)).unwrap();
            let lease = store.lww_acquire_library_backup_capture(store.revision().unwrap()).unwrap().lease;
            let pinned = &store.revision_leases.get(&lease).unwrap().connection;
            let old_work = sample(pinned);
            let original = store.lww_backup_unit_values(&lease).unwrap();
            // Previous capture asked for the complete source twice, including the dependency consistency check.
            let expected = store.lww_backup_dependency_inventory(&lease, &original, &Never, true, &mut |_, _, _| Ok(())).unwrap();
            let old_steps = old_work.load(Ordering::Relaxed);

            let mut catalog = crate::portable_backup::Catalog::create(directory.path(), "synthetic", store.revision().unwrap()).unwrap();
            let expected_records = store.capture_portable_records(&lease, &mut catalog.db, &Never).unwrap();
            catalog.begin_inventory().unwrap();
            let new_work = sample(pinned);
            let actual = store.capture_portable_units(&lease, &catalog.db, &Never).unwrap();
            let new_steps = new_work.load(Ordering::Relaxed);
            pinned.progress_handler(0, None::<fn() -> bool>).unwrap();
            assert_eq!(actual.controls, expected.controls);
            assert_eq!(actual.payloads, expected.payloads);
            let mut statement = catalog.db.prepare("SELECT key,value FROM backup_units ORDER BY key").unwrap();
            let rows = statement.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))).unwrap()
                .collect::<rusqlite::Result<Vec<_>>>().unwrap();
            assert_eq!(rows, original.iter().map(|(key,value)| (key.as_str().to_owned(), serde_json::to_string(value).unwrap())).collect::<Vec<_>>());
            drop(statement);
            assert!(new_steps < old_steps);
            store.release_revision(&lease).unwrap();

            let target_root = tempfile::tempdir().unwrap();
            let mut target = PersistentStore::open(target_root.path()).unwrap();
            let before = sample(&catalog.db);
            assert_eq!(digest_raw_tables(&catalog.db, &Never).unwrap(), expected_records);
            let eliminated_scan = before.load(Ordering::Relaxed);
            let during = sample(&catalog.db);
            let staged = target.stage_portable_records(PortableSource::Raw(&catalog.db), &Never).unwrap();
            let stage_steps = during.load(Ordering::Relaxed);
            catalog.db.progress_handler(0, None::<fn() -> bool>).unwrap();
            assert_eq!(digest_tables(PortableSource::Generation(&target.connection, &staged.staging_id), &Never).unwrap(), expected_records);
            assert!(eliminated_scan > 0);
            eprintln!("{count} presets, {message_bytes} large message bytes, {} units: capture source VM steps {old_steps} -> {new_steps}; staging source VM steps {} -> {stage_steps}",
                original.len(), stage_steps + eliminated_scan);
        }
    }

    #[test]
    fn raw_capture_retains_orphans_bad_json_types_and_exact_text() {
        let mut source = library();
        put_root(&mut source, "chosen", "{ \"z\":null, \"a\":{}, \"empty\":\"\" }");
        put_root(&mut source, "other", "{}");
        let transaction = source.transaction().unwrap();
        let owner = RecordOwner { family: RecordFamily::Conversation, key1: "orphan", key2: "chat" };
        let record = super::super::commit::write_record_text(&transaction, "chosen", owner, b"not JSON").unwrap();
        transaction
            .execute(
                "INSERT INTO conversations VALUES('chosen','orphan','chat',7,0,'',1,?1,?2)",
                [record.compact, record.external_fields],
            )
            .unwrap();
        transaction.commit().unwrap();
        source
            .execute(
                "INSERT INTO messages VALUES('chosen','orphan','chat',9,NULL,?1,'',0)",
                ["{\"data\":\"合成\"}"],
            )
            .unwrap();
        source
            .execute(
                "INSERT INTO plugin_storage VALUES('chosen','synthetic-plugin','blob',3,8,?1,NULL,NULL,NULL)",
                params![vec![0_u8, 0xff, 0x20]],
            )
            .unwrap();
        source
            .execute(
                "INSERT INTO plugin_storage VALUES('chosen','synthetic-plugin','bad-text',1,9,CAST(x'ff' AS TEXT),NULL,NULL,NULL)",
                [],
            )
            .unwrap();
        let mut output = Connection::open_in_memory().unwrap();
        create_raw_tables(&output).unwrap();
        let copied = copy_generation(&source, "chosen", &mut output, &Never).unwrap();
        assert_eq!(copied, digest_raw_tables(&output, &Never).unwrap());
        assert_eq!(
            output
                .query_row("SELECT count(*) FROM root", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            output
                .query_row("SELECT detail FROM conversations", [], |r| r
                    .get::<_, String>(0))
                .unwrap(),
            "not JSON"
        );
        assert_eq!(
            output
                .query_row("SELECT value FROM root", [], |r| r.get::<_, String>(0))
                .unwrap(),
            "{ \"z\":null, \"a\":{}, \"empty\":\"\" }"
        );
        assert_eq!(output.query_row("SELECT typeof(value), hex(value) FROM plugin_storage WHERE storage_key='bad-text'", [], |r| Ok((r.get::<_, String>(0)?,r.get::<_, String>(1)?))).unwrap(), ("text".into(), "FF".into()));
        assert_eq!(
            output
                .query_row(
                    "SELECT typeof(value) FROM plugin_storage WHERE storage_key='blob'",
                    [],
                    |r| r.get::<_, String>(0)
                )
                .unwrap(),
            "blob"
        );
        assert_eq!(
            output
                .query_row("SELECT message_id FROM messages", [], |r| r
                    .get::<_, Option<String>>(0))
                .unwrap(),
            None
        );
        assert_eq!(
            source
                .query_row("SELECT count(*) FROM library_roots", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            2
        );
    }

    #[test]
    fn unknown_source_column_is_not_silently_omitted() {
        let source = library();
        source
            .execute_batch("ALTER TABLE characters ADD COLUMN new_data TEXT")
            .unwrap();
        assert!(validate_live_columns(&source).is_err());
    }

    #[test]
    fn portable_units_restore_a_map_with_a_dependency_tree() {
        use super::super::{lww, WorkingSetCommit};
        use risunest_sync_wire::unit::UnitValue;
        let directory = tempfile::tempdir().unwrap();
        let mut store = PersistentStore::open(directory.path()).unwrap();
        let map = serde_json::Value::Object((0..66).map(|i| {
            (i.to_string(), serde_json::json!(format!("{i}{}", "x".repeat(32768))))
        }).collect());
        let key = lww::unit_key(&["conversation","synthetic","chat","scriptstate"]).unwrap();
        store.commit(&WorkingSetCommit {
            expected_revision: store.revision().unwrap(),
            add_character: Some(serde_json::json!({
                "chaId":"synthetic","type":"character","name":"Synthetic",
                "chats":[{"id":"chat","name":"Synthetic","message":[],"scriptstate":map}]
            })),
            ..Default::default()
        }).unwrap();
        let (future_key, future_value) = store.seed_future_split_unit();
        let lease = store.lww_acquire_library_backup_capture(store.revision().unwrap()).unwrap().lease;
        let value = store.lww_backup_unit_values(&lease).unwrap().remove(&key).unwrap();
        let UnitValue::Object { descriptor, .. } = &value else { panic!() };
        assert!(descriptor.dependency_root.is_some());
        let mut catalog = crate::portable_backup::Catalog::create(directory.path(), "synthetic", store.revision().unwrap()).unwrap();
        store.capture_portable_records(&lease, &mut catalog.db, &Never).unwrap();
        catalog.begin_inventory().unwrap();
        let inventory = store.capture_portable_units(&lease, &catalog.db, &Never).unwrap();
        assert!(inventory.payloads.is_empty());
        store.release_revision(&lease).unwrap();

        let target_dir = tempfile::tempdir().unwrap();
        let mut target = PersistentStore::open(target_dir.path()).unwrap();
        let stage = target.replace_begin().unwrap();
        target.stage_portable_units(&stage.staging_id, &catalog.db, &Never).unwrap();
        let future = target.replacement_source_units(&stage.staging_id).map(Result::unwrap)
            .find(|(candidate, _)| *candidate == future_key).unwrap().1;
        assert_eq!(future, future_value);
        assert!(lww::json_value_resolved(&target.connection, &future).unwrap().unwrap()
            == lww::json_value_resolved(&store.connection, &future_value).unwrap().unwrap());
        let staged = target.replacement_source_units(&stage.staging_id).map(Result::unwrap)
            .find(|(candidate, _)| *candidate == key).unwrap().1;
        assert_eq!(staged, value);
        assert!(lww::json_value_resolved(&target.connection, &staged).unwrap().unwrap() == map);
        let list = super::super::value_parts::read_list(&target.connection, descriptor, true, &[]).unwrap().unwrap();
        lww::validate_received(&target.connection, &key, &staged).unwrap();
        let root = descriptor.dependency_root.as_ref().unwrap();
        assert_eq!(target.connection.execute("DELETE FROM message_page_objects WHERE hash=?1", [root]).unwrap(), 1);
        assert_eq!(lww::validate_received(&target.connection, &key, &staged).unwrap_err().to_string(), "unit-object-body-required");
        catalog.db.execute("DELETE FROM backup_controls WHERE hash=?1", [&list.parts[0].hash]).unwrap();
        let stage = target.replace_begin().unwrap();
        let error = target.stage_portable_units(&stage.staging_id, &catalog.db, &Never).unwrap_err().to_string();
        assert!(error.contains("Pinned backup large unit body is unavailable"), "{error}");
        assert_eq!(target.revision().unwrap(), 0);
    }

    #[test]
    fn portable_large_controls_still_require_integrity_and_exact_references() {
        use super::super::external_capture::{large_metadata_fixture, original_unit_dependency_closure};
        let (units, bodies, large) = large_metadata_fixture();
        let closure = original_unit_dependency_closure(&units, &|hash| Ok(bodies.get(hash).cloned()), &|_| Ok(Some(1)), &Never).unwrap();
        for tampered in [true, false] {
            let source = Connection::open_in_memory().unwrap();
            source.execute_batch("CREATE TABLE backup_units(key TEXT PRIMARY KEY,value TEXT); CREATE TABLE backup_controls(hash TEXT PRIMARY KEY,body BLOB); CREATE TABLE backup_payloads(hash TEXT PRIMARY KEY,byte_length INTEGER,record INTEGER)").unwrap();
            for (key, value) in &units {
                source.execute("INSERT INTO backup_units VALUES(?1,?2)", rusqlite::params![String::from(key.clone()), serde_json::to_string(value).unwrap()]).unwrap();
            }
            for (hash, body) in &closure.controls {
                let mut body = body.clone();
                if tampered && hash == &large[0] { body.push(b' '); }
                source.execute("INSERT INTO backup_controls VALUES(?1,?2)", rusqlite::params![hash, body]).unwrap();
            }
            for (hash, size) in &closure.managed_payloads {
                source.execute("INSERT INTO backup_payloads VALUES(?1,?2,?3)", rusqlite::params![hash, *size as i64, closure.record_payloads.contains(hash)]).unwrap();
            }
            if !tampered {
                let body = b"unreferenced synthetic control";
                source.execute("INSERT INTO backup_controls VALUES(?1,?2)", rusqlite::params![risunest_sync_wire::hash(body), body.as_slice()]).unwrap();
            }
            let directory = tempfile::tempdir().unwrap();
            let mut target = PersistentStore::open(directory.path()).unwrap();
            let stage = target.replace_begin().unwrap();
            let failure = target.stage_portable_units(&stage.staging_id, &source, &Never).unwrap_err().to_string();
            let expected = if tampered { "Backup source body integrity failed" } else { "unreferenced original control" };
            assert!(failure.contains(expected), "{failure}");
            assert_eq!(target.revision().unwrap(), 0);
        }
    }

    #[test]
    fn digest_distinguishes_sql_classes_null_empty_and_boundaries() {
        fn digest(value: ValueRef<'_>) -> Vec<u8> {
            let mut h = Sha256::new();
            hash_value(&mut h, value);
            h.finalize().to_vec()
        }
        assert_ne!(
            digest(ValueRef::Text(b"same")),
            digest(ValueRef::Blob(b"same"))
        );
        assert_ne!(digest(ValueRef::Null), digest(ValueRef::Text(b"")));
        assert_ne!(digest(ValueRef::Integer(1)), digest(ValueRef::Real(1.0)));
    }

    #[test]
    fn cancellation_rolls_back_partial_tables() {
        use std::cell::Cell;
        struct CancelAfter(Cell<u32>);
        impl CancellationProbe for CancelAfter {
            fn is_cancelled(&self) -> bool {
                self.0.set(self.0.get() + 1);
                self.0.get() > 2
            }
        }
        let mut source = library();
        put_root(&mut source, "chosen", "{}");
        let mut output = Connection::open_in_memory().unwrap();
        create_raw_tables(&output).unwrap();
        assert!(
            copy_generation(&source, "chosen", &mut output, &CancelAfter(Cell::new(0))).is_err()
        );
        assert_eq!(
            output
                .query_row("SELECT count(*) FROM root", [], |r| r.get::<_, i64>(0))
                .unwrap(),
            0
        );
    }
}
