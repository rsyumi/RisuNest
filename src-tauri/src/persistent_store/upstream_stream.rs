use super::stored_json::{self, Depth, Document, Object, Raw};
use super::{commit, replacement_scan, PersistentStore, StoreError, StoreResult};
use rusqlite::{params, Connection, OptionalExtension};
use serde::de::{self, DeserializeSeed, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer};
use serde_json::value::RawValue;
use serde_json::{Map, Value};
use std::borrow::Cow;
use std::fmt;
use std::io::{self, Write};
use std::path::Path;
use std::sync::{atomic::{AtomicBool, Ordering}, mpsc, Arc};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum FieldKind { Undefined, Value, Array, Object }

/// A disk-backed root preserves replacement and insertion order independently.
/// Collection members are decoded, normalized and emitted one at a time.
pub(crate) struct RootSpool {
    db: Connection,
    _file: Option<tempfile::NamedTempFile>,
    cancelled: Arc<AtomicBool>,
}

const MEMBERS_IN_ORDER: &str = "SELECT key,value FROM members WHERE field=?1 AND value IS NOT NULL
    ORDER BY array_index IS NULL,array_index,rowid";
const MEMBER_RANGES: &str = "SELECT key,rowid,octet_length(value) FROM members WHERE field=?1 AND value IS NOT NULL
    ORDER BY array_index IS NULL,array_index,rowid";
// Reading in index order keeps the rowid order of object members, which is the
// order a copy is read back in, without sorting the values.
const MEMBERS_TO_COPY: &str = "SELECT key,value,array_index FROM members WHERE field=?1
    ORDER BY array_index IS NULL,array_index,rowid";
const INSERT_MEMBER: &str = "INSERT INTO members(field,key,value,array_index) VALUES(?1,?2,?3,?4)";

fn invalid(message: &str) -> StoreError {
    StoreError::Validation { message: message.to_owned() }
}

fn array_index(key: &str) -> Option<i64> {
    let index = key.parse::<u32>().ok()?;
    (index != u32::MAX && index.to_string() == key).then_some(i64::from(index))
}

/// Chunks of a stored root in flight between its writer and its parser.
const ROOT_PIPE_CHUNKS: usize = 4;

/// Hands each write to `send` as one chunk. `send` returns false when the reader is gone.
struct ChunkWriter<F> {
    send: F,
    /// The reader is gone, so the writer stopped.
    closed: bool,
}

impl<F: FnMut(Vec<u8>) -> bool> Write for ChunkWriter<F> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if self.closed || !(self.send)(bytes.to_vec()) {
            self.closed=true;
            return Err(io::Error::new(io::ErrorKind::BrokenPipe,"the root reader stopped"));
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

/// Reads chunks in order and drops each one when it has been read; the end of the chunks is
/// the end of the text.
struct ChunkReader<I> {
    chunks: I,
    chunk: Vec<u8>,
    offset: usize,
}

impl<I: Iterator<Item = Vec<u8>>> ChunkReader<I> {
    fn new(chunks: I) -> Self { Self { chunks, chunk: Vec::new(), offset: 0 } }
}

impl<I: Iterator<Item = Vec<u8>>> io::Read for ChunkReader<I> {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        while self.offset == self.chunk.len() {
            let Some(chunk)=self.chunks.next() else { return Ok(0); };
            self.chunk=chunk;
            self.offset=0;
        }
        let length=buffer.len().min(self.chunk.len()-self.offset);
        buffer[..length].copy_from_slice(&self.chunk[self.offset..self.offset+length]);
        self.offset+=length;
        Ok(length)
    }
}

fn decode(raw: &str) -> StoreResult<Value> {
    let mut decoder=serde_json::Deserializer::from_str(raw);
    decoder.disable_recursion_limit();
    let value=Value::deserialize(&mut decoder)?;
    decoder.end()?;
    Ok(value)
}

impl RootSpool {
    pub(crate) fn new(cancelled: Arc<AtomicBool>) -> StoreResult<Self> {
        Self::new_in(None,cancelled)
    }

    pub(crate) fn new_in(directory: Option<&Path>, cancelled: Arc<AtomicBool>) -> StoreResult<Self> {
        let file=directory.map(tempfile::NamedTempFile::new_in).transpose()?;
        // An empty filename asks SQLite to own a private, automatically removed
        // temporary database when no enclosing file job owns a scratch directory.
        let db=match &file { Some(file)=>crate::sqlite_open::open(file.path())?, None=>crate::sqlite_open::open("")? };
        db.execute_batch("PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-2048;
            CREATE TABLE fields (key TEXT UNIQUE NOT NULL, kind INTEGER NOT NULL, value TEXT, array_index INTEGER);
            CREATE TABLE members (field TEXT NOT NULL, key TEXT NOT NULL, value TEXT, array_index INTEGER, UNIQUE(field,key));
            CREATE INDEX members_order ON members(field,array_index IS NULL,array_index);
            CREATE TABLE identities (scope TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY(scope,id));")?;
        Ok(Self { db, _file: file, cancelled })
    }

    pub(crate) fn check_cancelled(&self) -> StoreResult<()> {
        if self.cancelled.load(Ordering::Acquire) { return Err(invalid("legacy root staging cancelled")); }
        Ok(())
    }

    /// Spools the stored root of `generation`. The logical root text is parsed on a second
    /// thread while it is written, through a few chunks at a time, so no copy of the whole
    /// text is held.
    pub(super) fn from_stored(connection: &Connection, repository_root: &Path, generation: &str) -> StoreResult<Self> {
        let scratch=crate::external_storage::leftovers::scratch_directory(repository_root)?;
        let root=Self::new_in(Some(&scratch),Arc::new(AtomicBool::new(false)))?;
        // The root is read from one state of the database, as the single blob read was.
        let snapshot=connection.is_autocommit().then(|| connection.unchecked_transaction()).transpose()?;
        let (sender,receiver)=mpsc::sync_channel(ROOT_PIPE_CHUNKS);
        let root=std::thread::scope(|scope| {
            let parsed=scope.spawn(move || -> StoreResult<Self> {
                let mut decoder=serde_json::Deserializer::from_reader(ChunkReader::new(receiver.into_iter()));
                decoder.disable_recursion_limit();
                StoredRootSeed(&root).deserialize(&mut decoder)?;
                decoder.end()?;
                Ok(root)
            });
            let mut pipe=ChunkWriter { send: move |chunk| sender.send(chunk).is_ok(), closed: false };
            let streamed=super::root_store::stream_root(connection,generation,&mut pipe);
            let closed=pipe.closed;
            drop(pipe);
            let parsed=parsed.join().unwrap_or_else(|panic| std::panic::resume_unwind(panic));
            match (streamed,parsed) {
                (Ok(_),parsed) => parsed,
                // The parser stopped reading first, so its error is the cause.
                (Err(_),Err(error)) if closed => Err(error),
                (Err(error),_) => Err(error),
            }
        })?;
        if let Some(snapshot)=snapshot { snapshot.commit()?; }
        Ok(root)
    }

    /// Reads the first record of an array field whose `id` is `id`. The id is
    /// read as a parse keeps it, so a repeated key matches by its last value.
    pub(super) fn read_record<T>(&self, field: &str, id: &str, read: impl FnOnce(&str) -> StoreResult<T>) -> StoreResult<Option<T>> {
        if self.kind(field)? != Some(FieldKind::Array) { return Ok(None); }
        let mut statement=self.db.prepare(MEMBERS_IN_ORDER)?;
        let mut rows=statement.query([field])?;
        while let Some(row)=rows.next()? {
            self.check_cancelled()?;
            let text=row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?;
            if replacement_scan::record_id_is(text,id)? { return read(text).map(Some); }
        }
        Ok(None)
    }

    pub(super) fn visit_member_texts(&self, field: &str, mut visit: impl FnMut(&str) -> StoreResult<()>) -> StoreResult<()> {
        let mut statement=self.db.prepare(MEMBERS_IN_ORDER)?;
        let mut rows=statement.query([field])?;
        while let Some(row)=rows.next()? {
            self.check_cancelled()?;
            visit(row.get_ref(1)?.as_str().map_err(rusqlite::Error::from)?)?;
        }
        Ok(())
    }

    pub(super) fn visit_value_texts(&self, mut visit: impl FnMut(&str) -> StoreResult<()>) -> StoreResult<()> {
        let mut statement=self.db.prepare("SELECT value FROM fields WHERE kind=1 UNION ALL SELECT value FROM members WHERE value IS NOT NULL")?;
        let mut rows=statement.query([])?;
        while let Some(row)=rows.next()? {
            self.check_cancelled()?;
            visit(row.get_ref(0)?.as_str().map_err(rusqlite::Error::from)?)?;
        }
        Ok(())
    }

    pub(crate) fn begin(&self, key: &str, kind: FieldKind) -> StoreResult<()> {
        self.check_cancelled()?;
        self.db.execute("DELETE FROM members WHERE field=?1", [key])?;
        self.db.execute("INSERT INTO fields(key,kind,array_index) VALUES(?1,?2,?3)
            ON CONFLICT(key) DO UPDATE SET kind=excluded.kind,value=NULL", params![key,kind as i64,array_index(key)])?;
        Ok(())
    }

    pub(crate) fn kind(&self, key: &str) -> StoreResult<Option<FieldKind>> {
        let kind: Option<i64> = self.db.query_row("SELECT kind FROM fields WHERE key=?1", [key], |r| r.get(0)).optional()?;
        Ok(match kind { Some(1) => Some(FieldKind::Value), Some(2) => Some(FieldKind::Array),
            Some(3) => Some(FieldKind::Object), _ => None })
    }

    pub(crate) fn finish_decode(&self) -> StoreResult<()> {
        self.db.execute("DELETE FROM fields WHERE kind=0",[])?;
        Ok(())
    }

    pub(crate) fn put(&self, key: &str, value: Option<&Value>) -> StoreResult<()> {
        match value {
            None => self.begin(key, FieldKind::Undefined)?,
            Some(Value::Array(values)) => {
                self.begin(key, FieldKind::Array)?;
                for (index,value) in values.iter().enumerate() { self.put_member(key,&index.to_string(),Some(value))?; }
            }
            Some(Value::Object(values)) => {
                self.begin(key, FieldKind::Object)?;
                for (name,value) in values { self.put_member(key,name,Some(value))?; }
            }
            Some(value) => {
                self.begin(key, FieldKind::Value)?;
                self.db.execute("UPDATE fields SET value=?2 WHERE key=?1",params![key,serde_json::to_string(value)?])?;
            }
        }
        Ok(())
    }

    pub(crate) fn put_member(&self, field: &str, key: &str, value: Option<&Value>) -> StoreResult<()> {
        let raw = value.map(serde_json::to_string).transpose()?;
        self.put_member_json(field,key,raw.as_deref())
    }

    /// `put_member` of the value whose `serde_json::to_string` text is `raw`.
    pub(crate) fn put_member_json(&self, field: &str, key: &str, raw: Option<&str>) -> StoreResult<()> {
        self.check_cancelled()?;
        self.put_member_text(field,key,raw)
    }

    fn put_member_text(&self, field: &str, key: &str, raw: Option<&str>) -> StoreResult<()> {
        self.db.execute("INSERT INTO members(field,key,value,array_index) VALUES(?1,?2,?3,?4)
            ON CONFLICT(field,key) DO UPDATE SET value=excluded.value",params![field,key,raw,array_index(key)])?;
        Ok(())
    }

    /// Keeps a stored member's text as written instead of decoding and
    /// serializing it again. Spools read from storage are never written back,
    /// and their readers decode what they need from this text.
    fn put_stored_member(&self, field: &str, key: &str, raw: &str) -> StoreResult<()> {
        self.check_cancelled()?;
        replacement_scan::check_value(raw)?;
        self.put_member_text(field,key,Some(raw))
    }

    pub(crate) fn member(&self, field: &str, key: &str) -> StoreResult<Option<Value>> {
        self.member_text(field,key)?.map(|raw| decode(&raw)).transpose()
    }

    fn member_text(&self, field: &str, key: &str) -> StoreResult<Option<String>> {
        Ok(self.db.query_row("SELECT value FROM members WHERE field=?1 AND key=?2 AND value IS NOT NULL",
            params![field,key],|row| row.get(0)).optional()?)
    }

    pub(crate) fn scalar(&self, key: &str) -> StoreResult<Option<Value>> {
        if self.kind(key)? != Some(FieldKind::Value) { return Ok(None); }
        self.value(key)
    }

    pub(crate) fn rename_member(&self, field: &str, from: &str, to: &str) -> StoreResult<()> {
        self.db.execute("INSERT INTO members(field,key,value,array_index)
            SELECT field,?3,value,?4 FROM members WHERE field=?1 AND key=?2 AND value IS NOT NULL
            ON CONFLICT(field,key) DO UPDATE SET value=excluded.value",params![field,from,to,array_index(to)])?;
        self.db.execute("DELETE FROM members WHERE field=?1 AND key=?2",params![field,from])?;
        Ok(())
    }

    /// Members are read from `members_order` as the walk advances, so `visit`
    /// may replace or remove the member it is given but must not add members to `field`.
    pub(crate) fn visit(&self, field: &str, mut visit: impl FnMut(&str, Value) -> StoreResult<()>) -> StoreResult<()> {
        let mut statement = self.db.prepare(MEMBERS_IN_ORDER)?;
        let mut rows = statement.query([field])?;
        while let Some(row) = rows.next()? {
            self.check_cancelled()?;
            let key: String = row.get(0)?;
            let raw: String = row.get(1)?;
            visit(&key, decode(&raw)?)?;
        }
        Ok(())
    }

    /// Writes each member of `field` as `put_member` writes it after, in a
    /// member that is an object, the value of each `from` key in turn moves to
    /// `to` as `shift_remove` and `insert` move it: in place of an existing
    /// `to`, otherwise after the last member.
    pub(crate) fn rename_object_members(&self, field: &str, renames: &[(&str, &str)]) -> StoreResult<()> {
        self.visit_texts(field,|key,text| {
            let document = Document::parse(text, Depth::Unlimited)?;
            let mut out = Vec::new();
            match document.value().object()? {
                Some(object) => {
                    let mut members: Vec<(&str, Raw<'_>)> = object.members().collect();
                    for (from,to) in renames {
                        let Some(index) = members.iter().position(|(name,_)| name == from) else { continue; };
                        let (_,value) = members.remove(index);
                        match members.iter_mut().find(|(name,_)| name == to) {
                            Some(member) => member.1 = value,
                            None => members.push((to,value)),
                        }
                    }
                    stored_json::write_json_object(members, &mut out, |_,member,out| member.write_json(out))?;
                }
                None => document.value().write_json(&mut out)?,
            }
            self.put_member_json(field,key,Some(stored_json::text(out)?.as_str()))
        })
    }

    /// `visit` of each member's text, which is not decoded.
    fn visit_texts(&self, field: &str, mut visit: impl FnMut(&str, &str) -> StoreResult<()>) -> StoreResult<()> {
        let mut statement = self.db.prepare(MEMBERS_IN_ORDER)?;
        let mut rows = statement.query([field])?;
        while let Some(row) = rows.next()? {
            self.check_cancelled()?;
            let key: String = row.get(0)?;
            let raw: String = row.get(1)?;
            visit(&key, &raw)?;
        }
        Ok(())
    }

    /// What `serde_json::to_vec` writes for `value(key)`, read one stored member
    /// at a time.
    fn field_json(&self, key: &str) -> StoreResult<Option<Vec<u8>>> {
        let Some(kind) = self.kind(key)? else { return Ok(None); };
        let mut out = Vec::new();
        if kind == FieldKind::Value {
            let raw: String = self.db.query_row("SELECT value FROM fields WHERE key=?1",[key],|r|r.get(0))?;
            Document::parse(&raw, Depth::Unlimited)?.value().write_json(&mut out)?;
            return Ok(Some(out));
        }
        out.push(if kind == FieldKind::Array { b'[' } else { b'{' });
        let mut first = true;
        self.visit_texts(key, |name, raw| {
            if !first { out.push(b','); }
            first = false;
            if kind == FieldKind::Object {
                serde_json::to_writer(&mut out, name)?;
                out.push(b':');
            }
            Document::parse(raw, Depth::Unlimited)?.value().write_json(&mut out)
        })?;
        out.push(if kind == FieldKind::Array { b']' } else { b'}' });
        Ok(Some(out))
    }

    pub(crate) fn count(&self, field: &str) -> StoreResult<u64> {
        let count: i64=self.db.query_row("SELECT COUNT(*) FROM members WHERE field=?1 AND value IS NOT NULL",[field],|r| r.get(0))?;
        u64::try_from(count).map_err(|_|invalid("legacy root member count is negative"))
    }

    #[cfg(test)]
    pub(crate) fn member_storage_shape(&self) -> StoreResult<(u64,u64)> {
        let (count,bytes): (i64,i64)=self.db.query_row("SELECT COUNT(*),COALESCE(MAX(length(CAST(value AS BLOB))),0) FROM members WHERE value IS NOT NULL",[],|row|Ok((row.get(0)?,row.get(1)?)))?;
        Ok((u64::try_from(count).map_err(|_|invalid("legacy root member count is negative"))?,
            u64::try_from(bytes).map_err(|_|invalid("legacy root member length is negative"))?))
    }

    pub(crate) fn remember_id(&self, scope: &str, id: &str) -> StoreResult<bool> {
        Ok(self.db.execute("INSERT OR IGNORE INTO identities(scope,id) VALUES(?1,?2)",params![scope,id])? != 0)
    }

    pub(crate) fn remove(&self, key: &str) -> StoreResult<()> {
        self.db.execute("DELETE FROM members WHERE field=?1",[key])?;
        self.db.execute("DELETE FROM fields WHERE key=?1",[key])?;
        Ok(())
    }

    pub(crate) fn remove_member(&self, field: &str, key: &str) -> StoreResult<()> {
        // Keep the cursor's ordering stable while filtering a collection.
        self.db.execute("UPDATE members SET value=NULL WHERE field=?1 AND key=?2",params![field,key])?;
        Ok(())
    }

    pub(crate) fn value(&self, key: &str) -> StoreResult<Option<Value>> {
        let Some(kind) = self.kind(key)? else { return Ok(None); };
        if kind == FieldKind::Value {
            let raw: String = self.db.query_row("SELECT value FROM fields WHERE key=?1",[key],|r|r.get(0))?;
            return Ok(Some(decode(&raw)?));
        }
        let mut array = Vec::new();
        let mut object = Map::new();
        self.visit(key, |name,value| {
            if kind == FieldKind::Array { array.push(value); } else { object.insert(name.to_owned(),value); }
            Ok(())
        })?;
        Ok(Some(if kind == FieldKind::Array { Value::Array(array) } else { Value::Object(object) }))
    }

    pub(crate) fn rename(&self, from: &str, to: &str) -> StoreResult<()> {
        let Some(kind) = self.kind(from)? else { return Ok(()); };
        self.begin(to,kind)?;
        self.db.execute("UPDATE fields SET value=(SELECT value FROM fields WHERE key=?2) WHERE key=?1",params![to,from])?;
        self.db.execute("UPDATE members SET field=?2 WHERE field=?1",params![from,to])?;
        self.remove(from)
    }

    fn copy_field(&self, from: &str, to: &str) -> StoreResult<()> {
        let Some(kind) = self.kind(from)? else { return Ok(()); };
        self.begin(to,kind)?;
        self.db.execute("UPDATE fields SET value=(SELECT value FROM fields WHERE key=?2) WHERE key=?1",params![to,from])?;
        // An INSERT that selects from its own table first copies every selected
        // value into a temporary table, so members are copied one row at a time.
        let mut insert=self.db.prepare(INSERT_MEMBER)?;
        let mut statement=self.db.prepare(MEMBERS_TO_COPY)?;
        let mut rows=statement.query([from])?;
        while let Some(row)=rows.next()? {
            self.check_cancelled()?;
            let column=|index: usize| row.get_ref(index).map(rusqlite::types::ToSqlOutput::Borrowed);
            insert.execute(params![to,column(0)?,column(1)?,column(2)?])?;
        }
        Ok(())
    }

    fn source(&self, separate_storage: bool) -> StoreResult<SpoolReader<'_>> {
        let mut source=SpoolReader { root:self, spans:Vec::new(), offset:0, length:0 };
        let mut syntax=vec![b'{'];
        let mut fields=self.db.prepare("SELECT key,rowid,octet_length(value) FROM fields WHERE kind<>0
            ORDER BY array_index IS NULL,array_index,rowid")?;
        let mut members=self.db.prepare(MEMBER_RANGES)?;
        let mut rows=fields.query([])?;
        let mut first=true;
        while let Some(row)=rows.next()? {
            self.check_cancelled()?;
            let key:String=row.get(0)?;
            if key == "botPresets" || key == "account" || key == "characters"
                || (separate_storage && matches!(key.as_str(),"pluginCustomStorage"|"pluginStorageMeta")) { continue; }
            if !first { syntax.push(b','); }
            first=false;
            serde_json::to_writer(&mut syntax,&key)?;
            syntax.push(b':');
            let kind=self.kind(&key)?.ok_or_else(||invalid("root field disappeared"))?;
            if kind == FieldKind::Value {
                source.value(&mut syntax,"fields",row)?;
                continue;
            }
            let object=kind == FieldKind::Object;
            syntax.push(if object { b'{' } else { b'[' });
            let mut items=members.query([&key])?;
            let mut first_member=true;
            while let Some(member)=items.next()? {
                self.check_cancelled()?;
                if !first_member { syntax.push(b','); }
                first_member=false;
                if object {
                    serde_json::to_writer(&mut syntax,&member.get::<_,String>(0)?)?;
                    syntax.push(b':');
                }
                source.value(&mut syntax,"members",member)?;
            }
            syntax.push(if object { b'}' } else { b']' });
        }
        syntax.push(b'}');
        source.syntax(syntax);
        i32::try_from(source.length).map_err(|_|invalid("legacy root exceeds SQLite value limit"))?;
        Ok(source)
    }

    #[cfg(test)]
    pub(crate) fn write_root(&self, writer: &mut impl Write, separate_storage: bool) -> StoreResult<()> {
        io::copy(&mut self.source(separate_storage)?,writer)?;
        Ok(())
    }

    /// The id a record keeps: its own when it is a new non-empty string in
    /// `scope`, or a new one.
    fn record_id(&self, scope: &str, id: Option<Cow<'_, str>>) -> StoreResult<String> {
        match id.filter(|id| !id.is_empty()) {
            Some(id) if self.remember_id(scope,&id)? => Ok(id.into_owned()),
            _ => { let id=uuid::Uuid::new_v4().to_string(); self.remember_id(scope,&id)?; Ok(id) }
        }
    }

    /// A stored record's text with its id assigned, and a persona's
    /// `embeddedModule` given an id when it has none, as `to_string` writes the
    /// assigned value. Records are written from their text.
    fn assigned_record(&self, scope: &str, text: &str) -> StoreResult<String> {
        let document = Document::parse(text, Depth::Unlimited)?;
        let record = document.value().object()?.ok_or_else(||invalid("Imported record must be an object"))?;
        let id = record.get("id").map(|id| id.as_str()).transpose()?.flatten();
        let mut updates = vec![("id", serde_json::to_vec(&self.record_id(scope,id)?)?)];
        if scope == "modules" {
            if let Some(assets) = filled_assets(&record)? { updates.push(("assets", assets)); }
        }
        if scope == "personas" {
            if let Some(module) = record.get("embeddedModule") {
                let module = module.object()?.ok_or_else(||invalid("Imported record must be an object"))?;
                let id = module.get("id").map(|id| id.as_str()).transpose()?.flatten();
                let mut module_updates = Vec::new();
                if id.is_none_or(|id| id.is_empty()) {
                    module_updates.push(("id", serde_json::to_vec(&uuid::Uuid::new_v4().to_string())?));
                }
                if let Some(assets) = filled_assets(&module)? { module_updates.push(("assets", assets)); }
                if !module_updates.is_empty() {
                    let mut text = Vec::new();
                    write_updated(&module, &module_updates, &mut text)?;
                    updates.push(("embeddedModule", text));
                }
            }
        }
        let mut out = Vec::new();
        write_updated(&record, &updates, &mut out)?;
        stored_json::text(out)
    }

    fn selected(&self, field: &str, selector: &str) -> StoreResult<Option<String>> {
        let count = self.count(field)?;
        if count == 0 { return Ok(None); }
        let selector = self.scalar(selector)?;
        if let Some(Value::String(id)) = &selector {
            let found: Option<String> = self.db.query_row("SELECT key FROM members WHERE field=?1 AND json_extract(value,'$.id')=?2 ORDER BY rowid LIMIT 1",
                params![field,id],|r|r.get(0)).optional()?;
            if found.is_some() { return Ok(found); }
        }
        Ok(Some(selector.as_ref().and_then(Value::as_u64).unwrap_or(0).min(count-1).to_string()))
    }

    /// The member the preset selection addresses, by id or by position. A missing selection
    /// is the first preset, and one that names no preset is none.
    fn selected_preset(&self) -> StoreResult<Option<String>> {
        let Some(selector) = self.scalar("botPresetsId")? else { return Ok(Some("0".to_owned())); };
        if let Value::String(id) = &selector {
            return Ok(self.db.query_row("SELECT key FROM members WHERE field='botPresets' AND json_extract(value,'$.id')=?1 ORDER BY rowid LIMIT 1",
                [id],|r|r.get(0)).optional()?);
        }
        let count = self.count("botPresets")?;
        Ok(selector.as_u64().filter(|index| *index < count).map(|index| index.to_string()))
    }

    /// Whether the root's flag keeps `key` from following the selected preset.
    fn protected_preset_field(&self, key: &str) -> StoreResult<bool> {
        Ok(super::export::protected_preset_flag(key)
            .map(|flag|self.scalar(flag)).transpose()?.flatten().and_then(|v|v.as_bool()).unwrap_or(false))
    }

    fn normalize(&self) -> StoreResult<()> {
        for field in ["modules","loadouts","customModels","personas","appearancePresets","botPresets"] {
            if self.kind(field)? != Some(FieldKind::Array) { continue; }
            self.visit_texts(field,|key,text| {
                let text = self.assigned_record(field,text)?;
                self.put_member_json(field,key,Some(text.as_str()))
            })?;
        }
        if self.kind("personas")? == Some(FieldKind::Array) {
            if let Some(key) = self.selected("personas","selectedPersona")? {
                let text = self.member_text("personas",&key)?.ok_or_else(||invalid("selected persona is missing"))?;
                let document = Document::parse(&text, Depth::Unlimited)?;
                let persona = document.value().object()?.ok_or_else(||invalid("Imported record must be an object"))?;
                let mut updates = Vec::new();
                for (key,field) in [("username","name"),("userIcon","icon"),("personaPrompt","personaPrompt"),("userNote","note")] {
                    if let Some(text) = self.field_json(key)? { updates.push((field, text)); }
                }
                let id = persona.get("id").map(|id| id.parse_value()).transpose()?.unwrap_or(Value::Null);
                self.put("selectedPersona",Some(&id))?;
                let mut out = Vec::new();
                write_updated(&persona, &updates, &mut out)?;
                self.put_member_json("personas",&key,Some(stored_json::text(out)?.as_str()))?;
            }
        }
        if self.kind("appearancePresets")? == Some(FieldKind::Array) {
            if let Some(key) = self.selected("appearancePresets", "appearancePresetId")? {
                let text = self.member_text("appearancePresets", &key)?.ok_or_else(|| invalid("selected appearance preset is missing"))?;
                let document = Document::parse(&text, Depth::Unlimited)?;
                let preset = document.value().object()?.ok_or_else(|| invalid("Imported record must be an object"))?;
                let id = preset.get("id").map(|id| id.parse_value()).transpose()?.unwrap_or(Value::Null);
                self.put("appearancePresetId", Some(&id))?;
                let mut updates = Vec::new();
                for field in super::export::appearance_mirrors() {
                    if let Some(text) = self.field_json(field)? { updates.push((field, text)); }
                }
                if !updates.is_empty() {
                    let mut out = Vec::new();
                    write_updated(&preset, &updates, &mut out)?;
                    self.put_member_json("appearancePresets", &key, Some(stored_json::text(out)?.as_str()))?;
                }
            }
        }
        // Upstream RisuAI edits only `globalChatVariables`, so a copy an earlier export left
        // in the file is replaced.
        self.copy_field("globalChatVariables","explicitGlobalChatVariables")?;
        // The TypeScript import records a protected field's value whether or not a preset
        // is selected.
        for (key,_) in super::export::PRESET_MIRRORS {
            if !self.protected_preset_field(key)? { continue; }
            if self.kind("protectedPresetValues")? != Some(FieldKind::Object) { self.begin("protectedPresetValues",FieldKind::Object)?; }
            match self.field_json(key)? {
                Some(text) => self.put_member_json("protectedPresetValues",key,Some(stored_json::text(text)?.as_str()))?,
                None => self.remove_member("protectedPresetValues",key)?,
            }
        }
        if self.count("botPresets")? == 0 { return Ok(()); }
        if let Some(key) = self.selected_preset()? {
            let text = self.member_text("botPresets",&key)?.ok_or_else(||invalid("selected preset is missing"))?;
            let document = Document::parse(&text, Depth::Unlimited)?;
            let preset = document.value().object()?.ok_or_else(||invalid("Imported record must be an object"))?;
            let mut updates = Vec::new();
            for (key,field) in super::export::PRESET_MIRRORS {
                if let Some(text) = self.field_json(key)? { updates.push((*field, text)); }
            }
            let id = preset.get("id").map(|id| id.parse_value()).transpose()?.unwrap_or(Value::Null);
            self.put("botPresetsId",Some(&id))?;
            let mut out = Vec::new();
            write_updated(&preset, &updates, &mut out)?;
            self.put_member_json("botPresets",&key,Some(stored_json::text(out)?.as_str()))?;
        } else {
            // The TypeScript import stores a selection that names no preset as an empty id
            // and writes no mirror.
            self.put("botPresetsId",Some(&Value::String(String::new())))?;
        }
        Ok(())
    }
}

impl RootSpool {
    #[cfg(test)]
    fn assign_record_id(&self, scope: &str, record: &mut Value) -> StoreResult<()> {
        let object = record.as_object_mut().ok_or_else(||invalid("Imported record must be an object"))?;
        let id = object.get("id").and_then(Value::as_str).filter(|id|!id.is_empty());
        let id = match id {
            Some(id) if self.remember_id(scope,id)? => id.to_owned(),
            _ => { let id=uuid::Uuid::new_v4().to_string(); self.remember_id(scope,&id)?; id }
        };
        object.insert("id".into(),Value::String(id));
        Ok(())
    }

    /// `normalize` as it was made on parsed values. Tests compare both.
    #[cfg(test)]
    fn normalize_values(&self) -> StoreResult<()> {
        for field in ["modules","loadouts","customModels","personas","appearancePresets","botPresets"] {
            if self.kind(field)? != Some(FieldKind::Array) { continue; }
            self.visit(field,|key,mut record| {
                self.assign_record_id(field,&mut record)?;
                if field == "modules" {
                    if let Some(assets) = record.get_mut("assets") { fill_asset_extensions(assets); }
                }
                if field == "personas" {
                    if let Some(module) = record.get_mut("embeddedModule") {
                        let object = module.as_object_mut().ok_or_else(||invalid("Imported record must be an object"))?;
                        if object.get("id").and_then(Value::as_str).is_none_or(str::is_empty) {
                            object.insert("id".into(),Value::String(uuid::Uuid::new_v4().to_string()));
                        }
                        if let Some(assets) = object.get_mut("assets") { fill_asset_extensions(assets); }
                    }
                }
                self.put_member(field,key,Some(&record))
            })?;
        }
        if self.kind("personas")? == Some(FieldKind::Array) {
            if let Some(key) = self.selected("personas","selectedPersona")? {
                let mut persona = self.member("personas",&key)?.ok_or_else(||invalid("selected persona is missing"))?;
                for (key,field) in [("username","name"),("userIcon","icon"),("personaPrompt","personaPrompt"),("userNote","note")] {
                    if let Some(value) = self.value(key)? { persona[field]=value; }
                }
                self.put("selectedPersona",Some(&persona["id"]))?;
                self.put_member("personas",&key,Some(&persona))?;
            }
        }
        if self.kind("appearancePresets")? == Some(FieldKind::Array) {
            if let Some(key) = self.selected("appearancePresets", "appearancePresetId")? {
                let mut preset = self.member("appearancePresets", &key)?.ok_or_else(|| invalid("selected appearance preset is missing"))?;
                for field in super::export::appearance_mirrors() {
                    if let Some(value) = self.value(field)? { preset[field] = value; }
                }
                self.put("appearancePresetId", Some(&preset["id"]))?;
                self.put_member("appearancePresets", &key, Some(&preset))?;
            }
        }
        self.copy_field("globalChatVariables","explicitGlobalChatVariables")?;
        for (key,_) in super::export::PRESET_MIRRORS {
            if !self.protected_preset_field(key)? { continue; }
            if self.kind("protectedPresetValues")? != Some(FieldKind::Object) { self.begin("protectedPresetValues",FieldKind::Object)?; }
            match self.value(key)? {
                Some(value) => self.put_member("protectedPresetValues",key,Some(&value))?,
                None => self.remove_member("protectedPresetValues",key)?,
            }
        }
        if self.count("botPresets")? == 0 { return Ok(()); }
        if let Some(key) = self.selected_preset()? {
            let mut preset = self.member("botPresets",&key)?.ok_or_else(||invalid("selected preset is missing"))?;
            for (key,field) in super::export::PRESET_MIRRORS {
                if let Some(value) = self.value(key)? { preset[*field]=value; }
            }
            self.put("botPresetsId",Some(&preset["id"]))?;
            self.put_member("botPresets",&key,Some(&preset))?;
        } else {
            self.put("botPresetsId",Some(&Value::String(String::new())))?;
        }
        Ok(())
    }
}

/// Gives every `[name, key]` and `[name, key, null]` tuple of an asset list an empty
/// extension, and tells whether one changed. RisuAI wrote assets without an extension before
/// it stored one, and the store builds an owner manifest only from three strings.
pub(crate) fn fill_asset_extensions(assets: &mut Value) -> bool {
    let mut changed = false;
    for tuple in assets.as_array_mut().into_iter().flatten().filter_map(Value::as_array_mut) {
        if tuple.len() < 2 || !tuple[0].is_string() || !tuple[1].is_string() { continue; }
        match tuple.get(2) {
            None => tuple.push(Value::String(String::new())),
            Some(Value::Null) => tuple[2] = Value::String(String::new()),
            Some(_) => continue,
        }
        changed = true;
    }
    changed
}

/// The text of `owner`'s asset list with every extension filled, when one was missing.
fn filled_assets(owner: &Object<'_>) -> StoreResult<Option<Vec<u8>>> {
    let Some(assets) = owner.get("assets") else { return Ok(None); };
    let mut assets = assets.parse_value()?;
    Ok(if fill_asset_extensions(&mut assets) { Some(serde_json::to_vec(&assets)?) } else { None })
}

/// Appends what `to_string` writes for a stored object after `object[name] =`
/// each update's value, given as its JSON text. Names are distinct.
fn write_updated(object: &Object<'_>, updates: &[(&str, Vec<u8>)], out: &mut Vec<u8>) -> StoreResult<()> {
    let update = |name: &str| updates.iter().find(|(field, _)| *field == name).map(|(_, text)| text.as_slice());
    let appended = updates.iter().map(|(name, _)| *name).filter(|name| object.get(name).is_none());
    let members = object.members().map(|(name, member)| (name, Some(member))).chain(appended.map(|name| (name, None)));
    stored_json::write_json_object(members, out, |name, member, out| match (update(name), member) {
        (Some(text), _) => { out.extend_from_slice(text); Ok(()) }
        (None, Some(member)) => member.write_json(out),
        (None, None) => Err(invalid("updated member is missing")),
    })
}

struct StoredRootSeed<'a>(&'a RootSpool);
impl<'de> DeserializeSeed<'de> for StoredRootSeed<'_> {
    type Value=();
    fn deserialize<D: Deserializer<'de>>(self, decoder:D)->Result<(),D::Error> { decoder.deserialize_map(self) }
}
impl<'de> Visitor<'de> for StoredRootSeed<'_> {
    type Value=();
    fn expecting(&self, f:&mut fmt::Formatter<'_>)->fmt::Result { f.write_str("a persistent root object") }
    fn visit_map<A:MapAccess<'de>>(self,mut map:A)->Result<(),A::Error> {
        while let Some(key)=map.next_key::<String>()? {
            map.next_value_seed(StoredFieldSeed { root:self.0,key:&key })?;
        }
        Ok(())
    }
}

struct StoredFieldSeed<'a> { root:&'a RootSpool,key:&'a str }
impl<'de> DeserializeSeed<'de> for StoredFieldSeed<'_> {
    type Value=();
    fn deserialize<D:Deserializer<'de>>(self,decoder:D)->Result<(),D::Error> { decoder.deserialize_any(self) }
}
impl StoredFieldSeed<'_> {
    fn scalar<E:de::Error>(self,value:Value)->Result<(),E> { self.root.put(self.key,Some(&value)).map_err(E::custom) }
}
impl<'de> Visitor<'de> for StoredFieldSeed<'_> {
    type Value=();
    fn expecting(&self,f:&mut fmt::Formatter<'_>)->fmt::Result { f.write_str("a root field") }
    fn visit_unit<E:de::Error>(self)->Result<(),E> { self.scalar(Value::Null) }
    fn visit_bool<E:de::Error>(self,value:bool)->Result<(),E> { self.scalar(Value::Bool(value)) }
    fn visit_i64<E:de::Error>(self,value:i64)->Result<(),E> { self.scalar(Value::from(value)) }
    fn visit_u64<E:de::Error>(self,value:u64)->Result<(),E> { self.scalar(Value::from(value)) }
    fn visit_f64<E:de::Error>(self,value:f64)->Result<(),E> { self.scalar(Value::from(value)) }
    fn visit_str<E:de::Error>(self,value:&str)->Result<(),E> { self.scalar(Value::String(value.to_owned())) }
    fn visit_string<E:de::Error>(self,value:String)->Result<(),E> { self.scalar(Value::String(value)) }
    fn visit_seq<A:SeqAccess<'de>>(self,mut sequence:A)->Result<(),A::Error> {
        self.root.begin(self.key,FieldKind::Array).map_err(de::Error::custom)?;
        let mut index=0u64;
        while let Some(value)=sequence.next_element::<Box<RawValue>>()? {
            self.root.put_stored_member(self.key,&index.to_string(),value.get()).map_err(de::Error::custom)?;
            index+=1;
        }
        Ok(())
    }
    fn visit_map<A:MapAccess<'de>>(self,mut map:A)->Result<(),A::Error> {
        self.root.begin(self.key,FieldKind::Object).map_err(de::Error::custom)?;
        while let Some((key,value))=map.next_entry::<String,Box<RawValue>>()? {
            self.root.put_stored_member(self.key,&key,value.get()).map_err(de::Error::custom)?;
        }
        Ok(())
    }
}

/// Seek across the normalized JSON without copying the spool's values into a second document.
struct SpoolReader<'a> {
    root: &'a RootSpool,
    spans: Vec<(u64, SpoolSpan)>,
    offset: u64,
    length: u64,
}

enum SpoolSpan {
    Syntax(Vec<u8>),
    Value(&'static str, i64),
}

impl SpoolReader<'_> {
    fn syntax(&mut self, bytes:Vec<u8>) {
        self.length+=bytes.len() as u64;
        self.spans.push((self.length,SpoolSpan::Syntax(bytes)));
    }

    fn value(&mut self, syntax:&mut Vec<u8>, table:&'static str, row:&rusqlite::Row<'_>) -> StoreResult<()> {
        self.syntax(std::mem::take(syntax));
        self.length+=row.get::<_,i64>(2)? as u64;
        self.spans.push((self.length,SpoolSpan::Value(table,row.get(1)?)));
        Ok(())
    }
}

impl io::Seek for SpoolReader<'_> {
    fn seek(&mut self, from:io::SeekFrom) -> io::Result<u64> {
        self.offset=match from {
            io::SeekFrom::Start(at)=>Some(at),
            io::SeekFrom::End(delta)=>self.length.checked_add_signed(delta),
            io::SeekFrom::Current(delta)=>self.offset.checked_add_signed(delta),
        }.filter(|at| *at<=self.length).ok_or_else(||io::Error::other("invalid root offset"))?;
        Ok(self.offset)
    }
}

impl io::Read for SpoolReader<'_> {
    fn read(&mut self, mut out:&mut [u8]) -> io::Result<usize> {
        let capacity=out.len();
        let first=self.spans.partition_point(|(end,_)| *end<=self.offset);
        let mut start=if first==0 { 0 } else { self.spans[first-1].0 };
        for (end,span) in &self.spans[first..] {
            if out.is_empty() { break; }
            self.root.check_cancelled().map_err(io::Error::other)?;
            let offset=(self.offset-start) as usize;
            let count=out.len().min((end-self.offset) as usize);
            match span {
                SpoolSpan::Syntax(bytes)=>out[..count].copy_from_slice(&bytes[offset..offset+count]),
                SpoolSpan::Value(table,rowid)=>{
                    let blob=self.root.db.blob_open(rusqlite::MAIN_DB,*table,"value",*rowid,true)
                        .map_err(io::Error::other)?;
                    blob.read_at_exact(&mut out[..count],offset).map_err(io::Error::other)?;
                }
            }
            out=&mut out[count..];
            self.offset+=count as u64;
            start=*end;
        }
        Ok(capacity-out.len())
    }
}

impl PersistentStore {
    pub(crate) fn replace_put_upstream_stream(&mut self, staging_id: &str, root: &RootSpool) -> StoreResult<()> {
        commit::require_staging(&self.connection,staging_id)?;
        if root.kind("pluginCustomStorage")?.is_some_and(|kind|kind != FieldKind::Object) {
            return Err(invalid("pluginCustomStorage must be a JSON object"));
        }
        if root.kind("botPresets")?.is_some_and(|kind|kind != FieldKind::Array) {
            return Err(invalid("Imported presets must be an array"));
        }
        root.normalize()?;
        let mut source=root.source(true)?;
        let length=source.length;
        let tx=self.connection.transaction()?;
        commit::require_staging(&tx,staging_id)?;
        commit::replace_presets(&tx,staging_id,&[])?;
        // Presets and plugin values are written from their text, which may
        // hold a converted binary.
        let mut preset_index=0;
        root.visit_texts("botPresets",|_,preset| {
            commit::put_preset_text(&tx,staging_id,preset,preset_index)?;
            preset_index+=1;
            Ok(())
        })?;
        tx.execute("DELETE FROM plugin_storage WHERE generation=?1",[staging_id])?;
        let carried=commit::carried_plugin_import_batches(&tx)?;
        let mut ordinal=0;
        root.visit_texts("pluginCustomStorage",|key,value| {
            let mut meta=Map::new();
            if root.kind("pluginStorageMeta")? == Some(FieldKind::Object) {
                if let Some(value)=root.member("pluginStorageMeta",key)? { meta.insert(key.to_owned(),value); }
            }
            commit::put_plugin_storage_text(&tx,staging_id,key,value,Some(&meta),&carried,ordinal)?;
            ordinal+=1;
            Ok(())
        })?;
        super::root_store::write_stream(&tx,staging_id,&mut source,length)?;
        root.check_cancelled()?;
        tx.commit()?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn spool(value: &Value) -> RootSpool {
        let root=RootSpool::new(Arc::new(AtomicBool::new(false))).unwrap();
        for (key,value) in value.as_object().unwrap() { root.put(key,Some(value)).unwrap(); }
        root
    }

    #[test]
    fn streamed_root_matches_upstream_identity_mirrors_and_plugin_ownership() {
        // A converted binary is an object with one member per byte.
        let binary=Value::Object((0..300).map(|index| (index.to_string(),json!(index%256))).collect());
        let fixture=json!({
            "botPresetsId":1,"selectedPersona":1,"appearancePresetId":"ap-two","customCSS":".loose-root {}","temperature":0.8,"NAIsettings":{"synthetic":true},
            "theme":"waifu","name":"not a preset name","roundIcons":false,"customBackground":"",
            "username":"edited","doNotChangeFallbackModels":true,"fallbackModels":["protected"],
            "personas":[{"id":"persona-one","name":"one"},{"id":"persona-two","name":"stale",
                "embeddedModule":{"id":"embedded","assets":[["short","assets/e.png"],["null","assets/f.png",null]]}}],
            "appearancePresets":[{"id":"ap-one","name":"Alpha","customCSS":".alpha {}"},
                {"id":"ap-two","name":"Beta","customCSS":".beta {}","customFont":"kept","roundIcons":true,"customBackground":"assets/old.png"}],
            "modules":[{"id":"module","assets":[["short","assets/m.png"],["tail","assets/n.png",null,"extra"],["kept","assets/o.png","png"],["odd",5]]}],
            "loadouts":[{"id":"loadout"}],"customModels":[{"id":"model"}],
            "plugins":[],"globalChatVariables":{"toggle_synthetic":"1","ordinary":"2"},"explicitGlobalChatVariables":{"stale":"0"},
            "protectedPresetValues":{"fallbackWhenBlankResponse":true,"seperateModels":{"kept":1}},
            "botPresets":[{"id":"preset-one","name":"one"},{"id":"preset-two","temperature":0.1,"fallbackModels":["preset"]},
                {"name":"Binary \"preset\"\n","id":"preset-binary","image":"preset.png","NAISettings":{"blob":binary,"n":-0.0}}],
            "pluginCustomStorage":{"shared":{"synthetic":true},"unowned":"value","binary":{"blob":binary,"text":"\u{d55c}\n"},"owned-binary":binary,
                "spaced":{"b":1,"a":-0.0,"c":"\u{e9}"}},
            "pluginStorageMeta":{"shared":{"plugin":"synthetic-plugin"},"owned-binary":{"plugin":"synthetic-plugin"}}
        });
        let first=tempfile::tempdir().unwrap(); let second=tempfile::tempdir().unwrap();
        let mut old=PersistentStore::open(first.path()).unwrap(); let mut streamed=PersistentStore::open(second.path()).unwrap();
        let before=streamed.read_root(None).unwrap().value;
        let a=old.replace_begin().unwrap().staging_id; let b=streamed.replace_begin().unwrap().staging_id;
        old.replace_put_upstream_root(&a,&fixture).unwrap();
        old.replace_put_upstream_presets(&a,fixture["botPresets"].as_array().unwrap()).unwrap();
        let root=spool(&fixture);
        // A member's text is written as its value is written.
        root.put_member_json("pluginCustomStorage","spaced",Some(" { \"b\" : 1 , \"a\" : -0.0 , \"c\" : \"\\u00e9\" } ")).unwrap();
        streamed.replace_put_upstream_stream(&b,&root).unwrap();
        assert_eq!(streamed.materialize_staging(&b).unwrap(),old.materialize_staging(&a).unwrap());
        assert_eq!(streamed.materialize_staging(&b).unwrap()["explicitGlobalChatVariables"],json!({"toggle_synthetic":"1","ordinary":"2"}));
        // A protected field takes the root's value, one the root lacks is dropped, and a field whose flag is off is kept.
        assert_eq!(streamed.materialize_staging(&b).unwrap()["protectedPresetValues"],json!({"seperateModels":{"kept":1},"fallbackModels":["protected"]}));
        // An asset without an extension gets an empty one, and any other entry is kept.
        assert_eq!(streamed.materialize_staging(&b).unwrap()["modules"][0]["assets"],
            json!([["short","assets/m.png",""],["tail","assets/n.png","","extra"],["kept","assets/o.png","png"],["odd",5]]));
        assert_eq!(streamed.materialize_staging(&b).unwrap()["personas"][1]["embeddedModule"]["assets"],
            json!([["short","assets/e.png",""],["null","assets/f.png",""]]));
        let presets=|store:&PersistentStore,stage:&str| store.connection
            .prepare("SELECT preset_id,configured_index,name,image FROM bot_presets WHERE generation=?1 ORDER BY configured_index").unwrap()
            .query_map([stage],|row| Ok((row.get::<_,String>(0)?,row.get::<_,i64>(1)?,row.get::<_,String>(2)?,row.get::<_,Option<String>>(3)?))).unwrap()
            .map(|row| {
                let row=row.unwrap();
                let body=super::super::query::record_text(&store.connection,stage,super::super::query::preset_owner(&row.0)).unwrap();
                (row,body)
            })
            .collect::<Vec<_>>();
        assert_eq!(presets(&streamed,&b),presets(&old,&a));
        let sql="SELECT owner,storage_key,byte_size,ordinal,value,import_batch_id=?1 FROM plugin_storage WHERE generation=?1 ORDER BY owner,storage_key";
        let rows=|store:&PersistentStore,stage:&str| store.connection.prepare(sql).unwrap()
            .query_map([stage],|row| (0..row.as_ref().column_count()).map(|index| row.get::<_,rusqlite::types::Value>(index)).collect::<Result<Vec<_>,_>>())
            .unwrap().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(rows(&streamed,&b),rows(&old,&a));
        assert_eq!(streamed.read_root(None).unwrap().value,before);
        assert_eq!(streamed.revision().unwrap(),0);
        let replay=RootSpool::from_stored(&streamed.connection,second.path(),&b).unwrap();
        assert_eq!(replay.read_record("personas","persona-two",decode).unwrap().unwrap()["name"],"edited");
        assert_eq!(replay.read_record("appearancePresets","ap-two",decode).unwrap().unwrap(),
            json!({"id":"ap-two","name":"Beta","customCSS":".loose-root {}","customFont":"kept","theme":"waifu","roundIcons":false,"customBackground":""}));
        assert_eq!(streamed.materialize_staging(&b).unwrap()["appearancePresetId"],"ap-two");
        let scratch=replay._file.as_ref().unwrap().path().to_path_buf();
        assert!(scratch.starts_with(second.path().join("external-storage").join("scratch")),"{scratch:?}");
        drop(replay);
        assert!(!scratch.exists());
        streamed.replace_commit(&b,Some(0)).unwrap();
        assert_eq!(streamed.revision().unwrap(),1);
        assert_eq!(streamed.materialize(None).unwrap()["temperature"],0.8);
    }

    #[test]
    fn member_reads_keep_member_order_without_sorting_values() {
        let root=RootSpool::new(Arc::new(AtomicBool::new(false))).unwrap();
        root.begin("object",FieldKind::Object).unwrap();
        for key in ["b","10","removed","2","4294967295","01","0"] { root.put_member("object",key,Some(&json!(key))).unwrap(); }
        root.remove_member("object","removed").unwrap();
        let mut keys=Vec::new();
        root.visit("object",|key,_| { keys.push(key.to_owned()); Ok(()) }).unwrap();
        assert_eq!(keys,["0","2","10","b","4294967295","01"]);
        root.copy_field("object","copy").unwrap();
        let mut text=Vec::new();
        root.write_root(&mut text,false).unwrap();
        let members=r#"{"0":"0","2":"2","10":"10","b":"b","4294967295":"4294967295","01":"01"}"#;
        assert_eq!(String::from_utf8(text).unwrap(),format!(r#"{{"object":{members},"copy":{members}}}"#));
        // A sorter or a temporary table would hold every member value, in RAM under
        // Android's SQLITE_TEMP_STORE=3.
        for sql in [MEMBERS_IN_ORDER,MEMBER_RANGES,MEMBERS_TO_COPY,INSERT_MEMBER] {
            let mut statement=root.db.prepare(&format!("EXPLAIN {sql}")).unwrap();
            let unbound=vec![rusqlite::types::Null;statement.parameter_count()];
            let opcodes=statement.query_map(rusqlite::params_from_iter(unbound),|row| row.get::<_,String>(1)).unwrap()
                .collect::<Result<Vec<_>,_>>().unwrap();
            assert!(!opcodes.iter().any(|opcode| opcode=="SorterOpen" || opcode=="OpenEphemeral"),"{sql}: {opcodes:?}");
        }
    }

    #[test]
    fn stored_root_members_read_as_a_parse_of_the_stored_text() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let stage=store.replace_begin().unwrap().staging_id;
        let read=|stored: &str| {
            let transaction=store.connection.unchecked_transaction().unwrap();
            super::super::root_store::write_root(&transaction,&stage,stored.as_bytes()).unwrap();
            transaction.commit().unwrap();
            RootSpool::from_stored(&store.connection,directory.path(),&stage)
        };
        let deep=format!("{}\"assets/deep.png\"{}","[".repeat(200),"]".repeat(200));
        let stored=[
            r#"{"modules":[ {"id":"stale" , "id":"m","n":1.50,"s":"é🙂"} , {"id":"m","second":true} ],"#,
            r#""globalChatVariables":{"deep":"#, &deep, r#","repeated":{"k":1,"k":2},"empty":null},"username":"x"}"#,
        ].concat();
        let parsed=decode(&stored).unwrap();
        let root=read(&stored).unwrap();
        let mut modules=Vec::new();
        root.visit("modules",|_,value| { modules.push(value); Ok(()) }).unwrap();
        assert_eq!(Value::from(modules),parsed["modules"]);
        let mut variables=Map::new();
        root.visit("globalChatVariables",|key,value| { variables.insert(key.to_owned(),value); Ok(()) }).unwrap();
        assert_eq!(Value::from(variables),parsed["globalChatVariables"]);
        assert_eq!(root.read_record("modules","m",decode).unwrap(),Some(parsed["modules"][0].clone()));
        assert_eq!(root.read_record("modules","stale",decode).unwrap(),None);
        drop(root);
        for stored in [
            r#"{"modules":[1e400]}"#, r#"{"modules":["\ud800"]}"#,
            r#"{"globalChatVariables":{"a":[1e400]}}"#, r#"{"globalChatVariables":{"a":"\ud800"}}"#,
        ] {
            assert!(decode(stored).is_err(),"{stored}");
            assert!(read(stored).is_err(),"{stored}");
        }
    }

    #[test]
    fn streamed_root_assigns_record_ids_and_preserves_generated_selection() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let stage=store.replace_begin().unwrap().staging_id;
        let root=spool(&json!({"botPresetsId":2,"selectedPersona":1,"username":"selected", "modules":[{"id":"kept"},{"id":"kept"},{}],
            "personas":[{"id":"persona"},{"embeddedModule":{}}],"botPresets":[{"id":"preset"},{"id":"preset"},{}]}));
        store.replace_put_upstream_stream(&stage,&root).unwrap();
        let materialized=store.materialize_staging(&stage).unwrap();
        for field in ["modules","personas","botPresets"] {
            let records=materialized[field].as_array().unwrap();
            let ids=records.iter().map(|record|record["id"].as_str().unwrap()).collect::<std::collections::HashSet<_>>();
            assert_eq!(ids.len(),records.len());
            for record in &records[1..] { assert!(uuid::Uuid::parse_str(record["id"].as_str().unwrap()).is_ok()); }
        }
        assert_eq!(materialized["selectedPersona"],materialized["personas"][1]["id"]);
        assert_eq!(materialized["botPresetsId"],materialized["botPresets"][2]["id"]);
        assert_eq!(materialized["personas"][1]["name"],"selected");
        assert!(uuid::Uuid::parse_str(materialized["personas"][1]["embeddedModule"]["id"].as_str().unwrap()).is_ok());
    }

    #[test]
    fn cancelled_streamed_root_keeps_active_generation_and_removes_scratch_on_drop() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let before=store.read_root(None).unwrap().value;
        let stage=store.replace_begin().unwrap().staging_id;
        let root=RootSpool::new_in(Some(directory.path()),Arc::new(AtomicBool::new(false))).unwrap();
        root.put("modules",Some(&json!([{"id":"synthetic"}]))).unwrap();
        let scratch=root._file.as_ref().unwrap().path().to_path_buf();
        root.cancelled.store(true,Ordering::Release);
        assert!(store.replace_put_upstream_stream(&stage,&root).is_err());
        store.replace_abort(&stage).unwrap();
        assert_eq!(store.read_root(None).unwrap().value,before);
        assert_eq!(store.revision().unwrap(),0);
        drop(root);
        assert!(!scratch.exists());
    }

    #[test]
    fn streamed_root_write_failure_rolls_back_presets_and_plugin_stage_rows() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let before=store.read_root(None).unwrap().value;
        let stage=store.replace_begin().unwrap().staging_id;
        let root=spool(&json!({"modules":[],"botPresets":[{"id":"preset"}],"pluginCustomStorage":{"key":"synthetic"}}));
        store.connection.execute_batch("CREATE TEMP TRIGGER fail_streamed_root BEFORE INSERT ON root_fields BEGIN SELECT RAISE(ABORT,'synthetic root failure'); END;").unwrap();
        assert!(store.replace_put_upstream_stream(&stage,&root).is_err());
        for table in ["bot_presets","plugin_storage"] {
            let count:i64=store.connection.query_row(&format!("SELECT COUNT(*) FROM {table} WHERE generation=?1"),[&stage],|r|r.get(0)).unwrap();
            assert_eq!(count,0);
        }
        assert_eq!(super::super::query::root_text(&store.connection,&stage).unwrap().as_deref(),Some("{}"));
        assert_eq!(store.read_root(None).unwrap().value,before);
        assert_eq!(store.revision().unwrap(),0);
        store.replace_abort(&stage).unwrap();
    }

    #[test]
    fn root_heavy_stage_preserves_plugin_preview_order_without_root_materialization() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let stage=store.replace_begin().unwrap().staging_id;
        let root=RootSpool::new(Arc::new(AtomicBool::new(false))).unwrap();
        for field in ["modules","plugins","botPresets"] { root.begin(field,FieldKind::Array).unwrap(); }
        for index in 0..128 {
            let body="synthetic 한글🙂".repeat(1024);
            root.put_member("modules",&index.to_string(),Some(&json!({"id":format!("module-{index}"),"body":body,"assets":[]}))).unwrap();
            root.put_member("plugins",&index.to_string(),Some(&json!({"name":format!("plugin-{index}"),"body":body}))).unwrap();
            root.put_member("botPresets",&index.to_string(),Some(&json!({"id":format!("preset-{index}"),"body":body}))).unwrap();
        }
        store.replace_put_upstream_stream(&stage,&root).unwrap();
        let scratch=directory.path().join("external-storage").join("scratch");
        std::fs::create_dir_all(scratch.parent().unwrap()).unwrap();
        if scratch.is_dir() { std::fs::remove_dir(&scratch).unwrap(); }
        std::fs::write(&scratch,b"synthetic unavailable scratch").unwrap();
        assert!(store.replace_preserve_repositories(&stage,Some(0)).is_err());
        assert!(commit::staged_plugin_preview(&store.connection,directory.path(),&stage).is_err());
        std::fs::remove_file(&scratch).unwrap();
        store.replace_preserve_repositories(&stage,Some(0)).unwrap();
        let preview=commit::staged_plugin_preview(&store.connection,directory.path(),&stage).unwrap();
        assert_eq!(std::fs::read_dir(&scratch).unwrap().count(),0);
        assert_eq!(preview.plugin_names,(0..128).map(|index|format!("plugin-{index}")).collect::<Vec<_>>());
        assert!(preview.values.is_empty());
        let root_bytes=super::super::root_store::read_header(&store.connection,&stage).unwrap().unwrap().byte_size;
        assert!(root_bytes>4*1024*1024);
        assert!(root.member_storage_shape().unwrap().1<64*1024);
        assert_eq!(store.revision().unwrap(),0);
        store.replace_abort(&stage).unwrap();
    }

    #[test]
    fn streamed_plugin_preview_keeps_scalar_metadata_edge_behavior() {
        let directory=tempfile::tempdir().unwrap();
        let mut store=PersistentStore::open(directory.path()).unwrap();
        let stage=store.replace_begin().unwrap().staging_id;
        for (value,names) in [
            (json!(null),vec![]), (json!({"ignored":"shape"}),vec![]),
            (json!("invalid"),vec![]),
            (json!("[{\"name\":\"Synthetic\"},{\"name\":\"\"},{\"name\":\"Synthetic\"}]"),vec!["Synthetic","Synthetic"]),
        ] {
            store.replace_put_root(&stage,&json!({"plugins":value})).unwrap();
            assert_eq!(commit::staged_plugin_preview(&store.connection,directory.path(),&stage).unwrap().plugin_names,names);
        }
        for value in [json!(true),json!(7)] {
            store.replace_put_root(&stage,&json!({"plugins":value})).unwrap();
            assert!(commit::staged_plugin_preview(&store.connection,directory.path(),&stage).is_err());
        }
        store.replace_put_root(&stage,&json!({"plugins":[{"name":"A"},{"name":""},"B",{"name":7},null,{"nested":{"name":"C"}}]})).unwrap();
        assert_eq!(commit::staged_plugin_preview(&store.connection,directory.path(),&stage).unwrap().plugin_names,["A"]);
        // A parse keeps the last of repeated keys.
        let repeated=r#"{"plugins":[{"name":"stale","name":"D"},{"name":"E","name":7}]}"#;
        let transaction=store.connection.unchecked_transaction().unwrap();
        super::super::root_store::write_root(&transaction,&stage,repeated.as_bytes()).unwrap();
        transaction.commit().unwrap();
        assert_eq!(commit::staged_plugin_preview(&store.connection,directory.path(),&stage).unwrap().plugin_names,["D"]);
    }

    /// The root, presets and identities a normalized spool holds, with every
    /// generated identity written as `<uuid>`.
    fn normalized(root: &RootSpool) -> String {
        let mut text = Vec::new();
        root.write_root(&mut text, false).unwrap();
        let mut presets = Vec::new();
        root.visit_texts("botPresets", |_, text| { presets.push(text.to_owned()); Ok(()) }).unwrap();
        let text = format!("{}\n{}", String::from_utf8(text).unwrap(), presets.join("\n"));
        let uuid = |part: &str| part.len() == 36 && part.char_indices().all(|(index, c)| {
            if matches!(index, 8 | 13 | 18 | 23) { c == '-' } else { c.is_ascii_hexdigit() }
        });
        let mut masked = String::new();
        let mut rest = text.as_str();
        while let Some(start) = rest.find('"') {
            masked.push_str(&rest[..=start]);
            rest = &rest[start + 1..];
            if rest.get(..36).is_some_and(uuid) && rest[36..].starts_with('"') {
                masked.push_str("<uuid>");
                rest = &rest[36..];
            }
        }
        masked.push_str(rest);
        masked
    }

    #[test]
    fn normalizing_record_texts_writes_what_normalizing_their_values_writes() {
        let binary = |length: usize| Value::Object((0..length).map(|index| (index.to_string(), json!(index % 256))).collect());
        let fixtures = [
            json!({
                "username": "User", "userIcon": binary(3), "personaPrompt": "\"prompt\"\n", "selectedPersona": "persona-b",
                "appearancePresets": [{"id":"ap-one","name":"First"},{"id":"ap-two","name":"Second","theme":"old"}],
                "appearancePresetId": "ap-two", "theme":"new", "customCSS":"", "customQuotesData":["a","b","c","d"],
                "modules": [{"id": "m", "binary": binary(40)}, {"id": "m", "name": "repeated"}, {"name": "missing"}, {"id": "", "x": 1}, {"id": 5, "n": -0.0}],
                "loadouts": [{"id": "l", "e": 1E5}],
                "customModels": [{"name": "model", "id": "c"}],
                "personas": [
                    {"id": "persona-a", "embeddedModule": {"id": "e", "binary": binary(40)}},
                    {"name": "old", "id": "persona-b", "embeddedModule": {"binary": binary(40), "id": ""}},
                    {"id": "persona-c", "embeddedModule": {"assets": []}},
                    {"id": "persona-d"},
                ],
                "botPresets": [{"id": "preset", "name": "Preset"}, {"name": "unnamed"}],
                "botPresetsId": 1,
                "globalChatVariables": {"a": binary(2)},
            }),
            json!({
                "personas": [{"id": "p", "note": 1}], "selectedPersona": 7,
                "userNote": {"a": {"$serde_json::private::RawValue": "[1]"}, "b": "note"},
                "personaPrompt": {"$serde_json::private::RawValue": "[1]", "x": binary(2)},
                "botPresets": [{"name": "a", "temperature": 1}, {"id": "b", "fallbackModels": ["old"], "mainPrompt": "old"}],
                "botPresetsId": "b", "temperature": 0.25, "mainPrompt": binary(5), "aiModel": "model",
                "fallbackModels": ["protected", binary(2)], "doNotChangeFallbackModels": true,
                "seperateModels": {"a": "b"}, "doNotChangeSeperateModels": false,
                "explicitGlobalChatVariables": {"stale": 1}, "globalChatVariables": {"other": 2},
            }),
            json!({"botPresets": [{"id": "x"}], "protectedPresetValues": {"fallbackModels": [], "fallbackWhenBlankResponse": true},
                "fallbackModels": [], "doNotChangeFallbackModels": true}),
            json!({
                "modules": [
                    {"id": "m", "assets": [["short", "assets/a"], ["null", "assets/b", null], ["kept", "assets/c", "png"],
                        ["tail", "assets/d", null, 1E5], ["odd", 5], "text", []], "after": 1E5},
                    {"id": "n", "assets": null}, {"id": "o", "assets": [["kept", "assets/e", ""]]}, {"assets": [["short", "assets/f"]]},
                ],
                "personas": [
                    {"id": "p", "embeddedModule": {"assets": [["short", "assets/g"]]}},
                    {"id": "q", "embeddedModule": {"id": "e", "assets": [["null", "assets/h", null]], "binary": binary(40)}},
                    {"id": "r", "embeddedModule": {"id": "kept", "assets": [["kept", "assets/i", "png"]]}},
                ],
            }),
            json!({"modules": [{"id": "m"}, "not a record"]}),
            json!({"personas": [{"id": "p", "embeddedModule": null}]}),
            json!({"personas": [], "modules": {"id": "not an array"}}),
        ];
        for fixture in &fixtures {
            let texts = spool(fixture);
            let values = spool(fixture);
            let normalized_texts = texts.normalize();
            let normalized_values = values.normalize_values();
            assert_eq!(normalized_texts, normalized_values, "{fixture}");
            assert_eq!(normalized(&texts), normalized(&values), "{fixture}");
        }
        // A selection that names no preset selects none, and no preset takes the root's values.
        // The protected value is recorded all the same.
        for selection in [json!(-1), json!("gone"), json!(2)] {
            let fixture = json!({
                "botPresets": [{"id": "first", "temperature": 1}, {"id": "second"}], "botPresetsId": selection,
                "temperature": 0.25, "fallbackModels": ["live"], "doNotChangeFallbackModels": true,
            });
            let texts = spool(&fixture);
            let values = spool(&fixture);
            texts.normalize().unwrap();
            values.normalize_values().unwrap();
            assert_eq!(normalized(&texts), normalized(&values), "{fixture}");
            assert_eq!(texts.scalar("botPresetsId").unwrap(), Some(json!("")), "{fixture}");
            assert_eq!(texts.member("botPresets", "0").unwrap(), Some(json!({"id": "first", "temperature": 1})), "{fixture}");
            assert_eq!(texts.value("protectedPresetValues").unwrap(), Some(json!({"fallbackModels": ["live"]})), "{fixture}");
        }
    }
}
