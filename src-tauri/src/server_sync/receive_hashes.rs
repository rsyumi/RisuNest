use super::{Result, SyncError};
use rusqlite::{params, Connection};
use std::{collections::BTreeMap, path::Path};

/// The distinct assets of one receive page or reference tree. Most pages fit in
/// memory. A large owner spills its index into the private receive cache.
pub(super) struct ReceiveHashes<'a> {
    root: &'a Path,
    small: BTreeMap<String, u64>,
    disk: Option<(Connection, tempfile::TempDir)>,
    count: usize,
    page_size: usize,
}

const PAGE: usize = 1024;

impl<'a> ReceiveHashes<'a> {
    pub fn new(root: &'a Path) -> Self {
        Self {
            root,
            small: BTreeMap::new(),
            disk: None,
            count: 0,
            page_size: PAGE,
        }
    }

    #[cfg(test)]
    pub fn with_page_size(root: &'a Path, page_size: usize) -> Self {
        assert!((1..=PAGE).contains(&page_size));
        Self {
            page_size,
            ..Self::new(root)
        }
    }

    pub fn len(&self) -> usize {
        self.count
    }

    pub fn add(&mut self, hashes: impl IntoIterator<Item = String>) -> Result<()> {
        let mut hashes = hashes.into_iter();
        if self.disk.is_none() {
            for hash in hashes.by_ref() {
                self.small.entry(hash).or_default();
                self.count = self.small.len();
                if self.count > self.page_size {
                    break;
                }
            }
            if self.count <= self.page_size {
                return Ok(());
            }
            let directory = tempfile::Builder::new()
                .prefix("receive-hashes-")
                .tempdir_in(self.root)?;
            let db = crate::sqlite_open::open(directory.path().join("index.sqlite"))?;
            db.execute_batch("PRAGMA journal_mode=OFF; PRAGMA cache_size=-512;
                CREATE TABLE assets(hash TEXT PRIMARY KEY,size INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID; BEGIN")?;
            {
                let mut insert = db.prepare("INSERT INTO assets(hash) VALUES(?1)")?;
                for hash in std::mem::take(&mut self.small).into_keys() {
                    insert.execute([hash])?;
                }
            }
            self.disk = Some((db, directory));
        }
        let db = &self.disk.as_ref().unwrap().0;
        let mut insert = db.prepare_cached("INSERT OR IGNORE INTO assets(hash) VALUES(?1)")?;
        for hash in hashes {
            self.count += insert.execute([hash])?;
        }
        Ok(())
    }

    pub fn page(&self, after: &str) -> Result<Vec<(String, u64)>> {
        let Some((db, _)) = &self.disk else {
            if !after.is_empty() {
                return Ok(Vec::new());
            }
            return Ok(self
                .small
                .iter()
                .map(|(hash, size)| (hash.clone(), *size))
                .collect());
        };
        let mut query =
            db.prepare_cached("SELECT hash,size FROM assets WHERE hash>?1 ORDER BY hash LIMIT ?2")?;
        let mut rows = query.query(params![after, self.page_size as i64])?;
        let mut page = Vec::new();
        while let Some(row) = rows.next()? {
            let size = u64::try_from(row.get::<_, i64>(1)?)
                .map_err(|_| SyncError::new("invalid-retention-size", 409))?;
            page.push((row.get(0)?, size));
        }
        Ok(page)
    }

    pub fn for_each_page(
        &self,
        mut visit: impl FnMut(Vec<(String, u64)>) -> Result<()>,
    ) -> Result<()> {
        let mut after = String::new();
        loop {
            let page = self.page(&after)?;
            let Some((last, _)) = page.last() else {
                return Ok(());
            };
            after.clone_from(last);
            visit(page)?;
        }
    }

    pub fn record_sizes(&mut self, rows: &[super::residency::RetainedObject]) -> Result<()> {
        let mut update = self
            .disk
            .as_ref()
            .map(|(db, _)| db.prepare_cached("UPDATE assets SET size=?1 WHERE hash=?2"))
            .transpose()?;
        for object in rows {
            let size = object
                .size
                .as_str()
                .parse::<i64>()
                .ok()
                .and_then(|value| u64::try_from(value).ok())
                .ok_or_else(|| SyncError::new("invalid-retention-size", 409))?;
            if let Some(update) = update.as_mut() {
                if update.execute(params![size as i64, object.hash])? != 1 {
                    return Err(SyncError::new("invalid-retention-response", 502));
                }
            } else {
                let stored = self
                    .small
                    .get_mut(&object.hash)
                    .ok_or_else(|| SyncError::new("invalid-retention-response", 502))?;
                *stored = size;
            }
        }
        Ok(())
    }
}
