// SQL expressions use only schema-owned identifiers, never input values.
pub(super) fn tracked_tables() -> Vec<(&'static str, &'static str, &'static str, &'static str)> {
    vec![
        ("root", "'root'", "''", "''"),
        ("bot_presets", "'preset'", "ROW.preset_id", "''"),
        ("characters", "'character'", "ROW.character_id", "''"),
        (
            "conversations",
            "'conversation'",
            "ROW.character_id",
            "ROW.conversation_id",
        ),
        (
            "messages",
            "'conversation'",
            "ROW.character_id",
            "ROW.conversation_id",
        ),
        ("plugin_storage", "'plugin'", "ROW.owner", "ROW.storage_key"),
        ("asset_aliases", "ROW.kind", "ROW.logical_key", "''"),
        (
            "asset_owner_heads",
            "'owner'",
            "ROW.owner_kind",
            "ROW.owner_locator",
        ),
    ]
}

/// The same locators over the split layout. Entry rows name their record through
/// `record_fields`, so the change index builds their trigger separately.
pub(super) fn tracked_v2_tables() -> Vec<(&'static str, &'static str, &'static str, &'static str)> {
    let mut tables = vec![
        ("library_roots", "'root'", "''", "''"),
        ("root_fields", "'root'", "''", "''"),
        ("root_members", "'root'", "''", "''"),
    ];
    tables.extend(tracked_tables().into_iter().filter(|(table, ..)| *table != "root"));
    tables.push(("record_fields", "ROW.family", "ROW.key1", "ROW.key2"));
    tables
}

/// Root selectors as the UI feed names them: the table, the columns an update must touch,
/// and the selector expression.
pub(super) fn root_selectors() -> Vec<(&'static str, &'static str, &'static str)> {
    vec![
        ("library_roots", " OF raw_value", "json_array('root')"),
        ("root_fields", "", "json_array('field',ROW.field)"),
        ("root_members", "", "json_array('member',ROW.field,ROW.member)"),
    ]
}
