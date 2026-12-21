"""Describe a checkpointed synthetic v1 library for the isolated iOS upgrade test."""
import hashlib
import json
from pathlib import Path
import sqlite3
import sys


def describe(path):
    if path.name != "schema-v1.sqlite" or any(Path(str(path) + suffix).exists() for suffix in ("-wal", "-journal")):
        raise ValueError("Use a standalone synthetic schema-v1.sqlite")
    with path.open("rb") as source:
        digest = hashlib.file_digest(source, "sha256").hexdigest()
    db = sqlite3.connect(path.resolve().as_uri() + "?mode=ro&immutable=1", uri=True)
    try:
        if db.execute("PRAGMA user_version").fetchone() != (1,):
            raise ValueError("Expected a v1 library")
        [(root,)] = db.execute("SELECT value FROM root")
        revision, = db.execute("SELECT value FROM meta WHERE key='currentRevision'").fetchone()
        presets = [row[0] for row in db.execute("SELECT name FROM bot_presets ORDER BY configured_index")]
    finally:
        db.close()
    modules = json.loads(root)["modules"]
    if not modules or not presets:
        raise ValueError("Include modules and presets in the synthetic library")
    total = 0
    contents = hashlib.sha256()
    for module in sorted(modules, key=lambda item: item["id"]):
        encoded = json.dumps(module, ensure_ascii=False, separators=(",", ":")).encode()
        contents.update(encoded)
        total += len(encoded)
    return {
        "synthetic": True, "sha256": digest, "rootBytes": len(root.encode()),
        "revision": int(revision), "presets": presets, "modules": len(modules),
        "moduleBytes": total, "moduleSha256": contents.hexdigest(),
    }


if __name__ == "__main__":
    fixture = Path(sys.argv[1])
    fixture.with_suffix(".json").write_text(json.dumps(describe(fixture)), encoding="utf-8")
