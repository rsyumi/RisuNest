use super::*;

const RECORD: &str = "restore-state.json";
const STAGE: &str = ".risunest-restore";
const ENTRIES: [&str; 5] = [
    "metadata.sqlite-wal",
    "metadata.sqlite-shm",
    "metadata.sqlite",
    "objects",
    "staging",
];

impl Store {
    pub fn restore_in_place(source: &Path, root: &Path) -> Result<RemoteHead> {
        let root = crate::resolve_data_root(root)?;
        let _owner = super::super::lock_root(&root)?;
        let stage = root.join(STAGE);
        check_path(&stage)?;
        if stage.try_exists()? {
            return Err(Error::new("restore-in-progress", 409));
        }
        write_atomic(&root, RECORD, b"\"building\"")?;
        let result = (|| {
            private_dir(&stage)?;
            fs::create_dir(stage.join("previous"))?;
            let restored = Self::restore_backup(source, &stage.join("incoming"))?;
            let head = restored.head()?;
            drop(restored);
            sync_directory(&stage)?;
            write_atomic(&root, RECORD, b"\"swapping\"")?;
            Ok(head)
        })();
        recover(&root)?;
        result
    }
}

// The old entry always moves first. An absent incoming entry means it was
// installed already, except for optional WAL files, which only move out.
pub(in crate::store) fn recover(root: &Path) -> Result<()> {
    let record = root.join(RECORD);
    check_path(&record)?;
    if !record.try_exists()? {
        return Ok(());
    }
    let stage = root.join(STAGE);
    check_path(&stage)?;
    match fs::read(&record)?.as_slice() {
        b"\"swapping\"" => {
            swap(root, &stage, &mut || Ok(()))?;
            write_atomic(root, RECORD, b"\"cleanup\"")?;
        }
        b"\"building\"" | b"\"cleanup\"" => (),
        _ => return Err(Error::new("invalid-restore-state", 409)),
    }
    if stage.try_exists()? {
        fs::remove_dir_all(stage)?;
    }
    fs::remove_file(record)?;
    sync_directory(root)
}
fn swap(root: &Path, stage: &Path, step: &mut dyn FnMut() -> Result<()>) -> Result<()> {
    let previous = stage.join("previous");
    let incoming = stage.join("incoming");
    for name in ENTRIES {
        let old = previous.join(name);
        let live = root.join(name);
        let new = incoming.join(name);
        for path in [&old, &live, &new] {
            check_path(path)?;
        }
        let pending = new.try_exists()?;
        if (pending || name.starts_with("metadata.sqlite-"))
            && live.try_exists()?
            && !old.try_exists()?
        {
            fs::rename(&live, &old)?;
            sync_directory(&previous)?;
            sync_directory(root)?;
            step()?;
        }
        if pending {
            fs::rename(&new, &live)?;
            sync_directory(root)?;
            sync_directory(&incoming)?;
            step()?;
        } else if !name.starts_with("metadata.sqlite-") && !live.try_exists()? {
            return Err(Error::new("invalid-restore-state", 409));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn opening_after_each_interrupted_rename_finishes_one_complete_library() {
        for fail_after in 1..=8 {
            let dir = tempfile::tempdir().unwrap();
            let root = dir.path();
            drop(Store::init(root).unwrap());
            let stage = root.join(STAGE);
            let next = stage.join("incoming");
            fs::create_dir_all(stage.join("previous")).unwrap();
            let new = Store::init(&next).unwrap().head().unwrap();
            for name in ["objects", "staging"] {
                fs::write(root.join(name).join("old"), b"old").unwrap();
                fs::write(next.join(name).join("new"), b"new").unwrap();
            }
            for name in ["metadata.sqlite-wal", "metadata.sqlite-shm"] {
                fs::write(root.join(name), b"old").unwrap();
            }
            write_atomic(root, RECORD, b"\"swapping\"").unwrap();
            let mut steps = 0;
            let result = swap(root, &stage, &mut || {
                steps += 1;
                if steps == fail_after {
                    return Err(unavailable());
                }
                Ok(())
            });
            assert!(result.is_err());
            let reopened = Store::open(root).unwrap();
            assert_eq!(reopened.head().unwrap(), new);
            for name in ["objects", "staging"] {
                assert!(!root.join(name).join("old").exists());
                assert!(root.join(name).join("new").is_file());
            }
            assert!(!root.join(RECORD).exists() && !stage.exists());
        }
    }
}
