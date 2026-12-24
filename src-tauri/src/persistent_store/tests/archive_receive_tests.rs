//! A sync receive that archives or restores a character on a device where the stored body it
//! reads is held by the Sync server, an external storage, or nobody.
use super::*;
use crate::asset_repository::PayloadCas;
use crate::external_storage::{
    connection_store::ConnectionStore,
    contract::{Cancellation, ErrorKind, ProviderError},
    lww_residency,
    lww_tests::CycleFixture,
    previous_storage_tests::receiver_connection,
};
use crate::persistent_store::archive::ArchivedObject;
use crate::persistent_store::device_store;
use crate::persistent_store::lww::{self, ApplyReceive, Change, StageReceive};
use crate::persistent_store::RootMutation;
use crate::server_sync::{
    lww_client::LwwClient,
    lww_tests::{drain_publications, header, local, receive_available, LocalServerFixture},
    SyncError,
};
use risunest_sync_wire::stamp::DecimalU64;

const CHARACTER: &str = "char-receive";
const ASSET_KEY: &str = "assets/receive-extra.png";

/// Message text that does not compress, so the archive stays above the size a receive brings in
/// with its records.
fn incompressible() -> String {
    let mut seed = Sha256::digest(b"synthetic receive archive").to_vec();
    (0..8192)
        .map(|_| {
            seed = Sha256::digest(&seed).to_vec();
            hex::encode(&seed)
        })
        .collect()
}

fn detail() -> Value {
    json!({
        "chaId": CHARACTER, "type": "character", "name": "Synthetic receive",
        "additionalAssets": [["extra", ASSET_KEY, "png"]],
        "chats": [{"id": "receive-chat", "name": "Chat", "message": [
            {"role": "user", "data": incompressible(), "chatId": "synthetic-receive-message"}
        ]}],
    })
}

fn add_character(store: &mut PersistentStore) {
    store
        .commit(&WorkingSetCommit {
            add_character: Some(detail()),
            ..empty_working_set_commit(store.revision().expect("read revision"))
        })
        .expect("add the character");
}

/// The owner manifest of an imported character and the one asset only it lists.
struct Owned {
    manifest: String,
    manifest_bytes: Vec<u8>,
    asset: String,
}

/// Adds the character as an import stores it: its additional asset has no alias and only the
/// owner manifest lists it.
fn add_owned_character(store: &mut PersistentStore) -> Owned {
    use crate::asset_repository::{
        job_pins::{CasJobKind, CasJobOwner, CasObjectRole, CasReleaseOutcome, DurableCasJob},
        owner_manifest_codec::{encode_owner_manifest, OwnerManifestEntry},
    };
    let cas = PayloadCas::new(store.repository_root()).expect("open the CAS");
    let mut job = DurableCasJob::begin(
        store.repository_root(),
        "receive-owner",
        CasJobKind::CardOrModuleContentImport,
        CasJobOwner::for_test(),
        1,
    )
    .expect("begin the import");
    let asset = job
        .prepare_reader(&cas, &mut &b"synthetic receive asset"[..], CasObjectRole::DirectObject)
        .expect("store the asset")
        .content_hash;
    let manifest_bytes = encode_owner_manifest(&[OwnerManifestEntry {
        tuple: ["extra".into(), ASSET_KEY.into(), "png".into()],
        payload_hash: Some(hex::decode(&asset).unwrap().try_into().unwrap()),
    }])
    .expect("encode the owner manifest");
    let manifest = job
        .prepare_reader(&cas, &mut manifest_bytes.as_slice(), CasObjectRole::OwnerManifest)
        .expect("store the owner manifest")
        .content_hash;
    job.seal(store, 2).expect("seal the import");
    store
        .commit(&WorkingSetCommit {
            add_character: Some(detail()),
            asset_owner_heads: Some(vec![AssetOwnerHead::present(
                AssetOwnerLocator::CharacterAdditionalAssets { character_id: CHARACTER.into() },
                manifest.clone(),
                1,
            )]),
            ..empty_working_set_commit(store.revision().expect("read revision"))
        })
        .expect("add the character");
    job.release(CasReleaseOutcome::Committed).expect("release the import");
    Owned { manifest, manifest_bytes, asset }
}

fn character(store: &PersistentStore) -> Option<Value> {
    store.materialize(None).expect("materialize the library")["characters"]
        .as_array()
        .expect("characters")
        .iter()
        .find(|character| character["chaId"] == CHARACTER)
        .cloned()
}

/// The character without the fields each device keeps for itself.
fn synced(mut character: Value) -> Value {
    let fields = character.as_object_mut().expect("a character object");
    fields.remove("chatPage");
    fields.remove("lastInteraction");
    character
}

fn archived(store: &PersistentStore) -> Option<ArchivedObject> {
    let generation = active_generation(&store.connection).expect("read active generation");
    archive::read_archived_object(&store.connection, &generation, CHARACTER)
        .expect("read the archived character")
}

fn archive(store: &mut PersistentStore) -> ArchivedObject {
    store
        .archive_character(CHARACTER, store.revision().expect("read revision"), 10)
        .expect("archive the character");
    archived(store).expect("the character is archived")
}

fn restore(store: &mut PersistentStore) {
    store
        .restore_character(CHARACTER, store.revision().expect("read revision"))
        .expect("restore the character");
}

fn is_local(store: &PersistentStore, hash: &str) -> bool {
    PayloadCas::new(store.repository_root())
        .expect("open the CAS")
        .stat_object(hash)
        .expect("stat the body")
        .is_some()
}

/// Removes a body from this device and returns its bytes.
fn take_local_body(store: &PersistentStore, hash: &str) -> Vec<u8> {
    let cas = PayloadCas::new(store.repository_root()).expect("open the CAS");
    let bytes = cas.read_object(hash).expect("read the body").expect("the body is here");
    fs::remove_file(cas.object_path(hash).expect("object path").expect("object path"))
        .expect("remove the body");
    bytes
}

fn put_local_body(store: &PersistentStore, bytes: &[u8]) {
    PayloadCas::new(store.repository_root())
        .expect("open the CAS")
        .prepare_bytes(bytes)
        .expect("put the body back");
}

/// Everything an archive or a restore changes, what a receive stages, and the intents left open.
fn state(store: &PersistentStore) -> (i64, Option<String>, i64, i64, i64, i64) {
    let count = |sql: &str| -> i64 {
        store.connection.query_row(sql, [CHARACTER], |row| row.get(0)).expect("count rows")
    };
    (
        store.revision().expect("read revision"),
        store
            .connection
            .query_row(
                "SELECT archived_object FROM characters WHERE character_id = ?1",
                [CHARACTER],
                |row| row.get(0),
            )
            .expect("read the character row"),
        count("SELECT count(*) FROM conversations WHERE character_id = ?1"),
        count("SELECT count(*) FROM messages WHERE character_id = ?1"),
        store
            .connection
            .query_row("SELECT count(*) FROM lww_receive_rows WHERE status = 'staged'", [], |row| row.get(0))
            .expect("count staged rows"),
        store
            .device_store()
            .expect("open the device store")
            .connection()
            .query_row("SELECT count(*) FROM lww_intents WHERE complete = 0", [], |row| row.get(0))
            .expect("count open intents"),
    )
}

fn assert_clean(store: &mut PersistentStore, device: &str) {
    assert_eq!(
        data_health_tests::blocking(&data_health_tests::scan(store)),
        Vec::<&crate::data_health::Finding>::new(),
        "the data check on {device} is clean"
    );
}

/// The receiving device ends where the sending one is: the same character with its
/// conversations, or the same archive with the same asset references.
fn assert_converged(a: &mut PersistentStore, b: &mut PersistentStore) {
    match (archived(a), archived(b)) {
        (None, None) => {
            let restored = character(b).expect("the character is restored");
            assert_eq!(synced(restored), synced(character(a).expect("the character is on A")));
        }
        (Some(sender), Some(receiver)) => {
            assert_eq!(receiver.shared_object_hash, sender.shared_object_hash);
            assert_eq!(receiver.shared_asset_hashes, sender.shared_asset_hashes);
            assert_eq!(receiver.conversation_count, sender.conversation_count);
            assert_eq!(receiver.message_count, sender.message_count);
            assert!(character(b).is_none());
        }
        (sender, receiver) => panic!("archived on A {}, on B {}", sender.is_some(), receiver.is_some()),
    }
    assert_clean(a, "A");
    assert_clean(b, "B");
}

// ---- Sync server ----

struct Server {
    _server: LocalServerFixture,
    _ra: tempfile::TempDir,
    a: PersistentStore,
    ca: LwwClient,
    _rb: tempfile::TempDir,
    b: PersistentStore,
    cb: LwwClient,
}

impl Server {
    fn new() -> Self {
        Self::on(LocalServerFixture::new())
    }
    fn on(server: LocalServerFixture) -> Self {
        let (_ra, a) = local();
        let (_rb, b) = local();
        let ca = server.client(&a);
        let cb = server.client(&b);
        Self { _server: server, _ra, a, ca, _rb, b, cb }
    }
    fn publish_a(&mut self) {
        drain_publications(&self.ca, &mut self.a, &[]).expect("publish from A");
    }
    fn receive_b(&mut self) -> Result<(), SyncError> {
        receive_available(&self.cb, &mut self.b, &[])
    }
}

/// B holds the archive only as custody on the server: the character and its archive reached B
/// in one receive.
fn server_held_archive(f: &mut Server) -> ArchivedObject {
    add_character(&mut f.a);
    archive(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the archive");
    let held = archived(&f.b).expect("the character is archived on B");
    assert!(!is_local(&f.b, &held.object_hash), "the archive stays on the server");
    held
}

/// B archived its own copy, so the archive it holds is one only it has.
fn own_archive(f: &mut Server) -> ArchivedObject {
    add_character(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the character");
    archive(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the archive");
    let own = archived(&f.b).expect("the character is archived on B");
    assert_ne!(own.object_hash, own.shared_object_hash, "B's archive is its own");
    assert!(is_local(&f.b, &own.object_hash));
    own
}

/// A working set that still holds the character keeps writing to it after the archive arrived.
#[test]
fn a_received_archive_takes_the_chats_out_and_refuses_the_whole_commit_of_a_later_row() {
    let mut f = Server::new();
    own_archive(&mut f);
    let summary = f.b.read_character_summary(CHARACTER, None).expect("read the summary").expect("the character stays listed");
    assert_eq!(summary.archived.expect("the summary names the archive").conversation_count, 1);
    assert_eq!(summary.conversation_count, 0);
    assert!(f.b.read_conversation_metadata(CHARACTER, "receive-chat", None).expect("read the chat").is_none());
    let message = |error: StoreError| match error {
        StoreError::Validation { message } => message,
        other => format!("{other:?}"),
    };
    let archived_message = format!("Character {CHARACTER} is archived");
    assert_eq!(message(f.b.read_character(CHARACTER, None).expect_err("the detail is in the archive")), archived_message);

    let row = |data: &str| json!({"role": "user", "data": data, "chatId": "synthetic-receive-message"});
    let range = |conversation_id: &str, delete_count, conversation| WorkingSetCommit {
        conversations: Some(vec![ConversationMutation::ReplaceRange {
            character_id: CHARACTER.into(),
            conversation_id: conversation_id.into(),
            start: 0,
            delete_count,
            messages: vec![row("edited")],
            conversation,
            patch: None,
            configured_index: None,
        }]),
        ..Default::default()
    };
    let unit = |parts: &[&str], value: Value| WorkingSetCommit {
        unit_mutations: Some(vec![lww::UnitMutation::Set {
            key: risunest_sync_wire::unit::UnitKey::new(parts).expect("a unit key"),
            value,
        }]),
        ..Default::default()
    };
    let commits = [
        ("row", range("receive-chat", 1, None)),
        ("whole chat", range("new-chat", 0, Some(json!({"id": "new-chat", "name": "New"})))),
        ("detail", WorkingSetCommit { character: Some(detail()), ..Default::default() }),
        ("chat field", unit(&["conversation", CHARACTER, "receive-chat", "note"], json!("edited"))),
        ("character field", unit(&["character", CHARACTER, "creatorNotes"], json!("edited"))),
        ("chat without rows", unit(&["exists", "conversation", CHARACTER, "new-chat"], json!(true))),
    ];
    let outcomes: Vec<(&str, String, bool)> = commits
        .into_iter()
        .map(|(name, commit)| {
            let outcome = f.b.commit(&WorkingSetCommit {
                expected_revision: f.b.revision().expect("read revision"),
                root_mutations: Some(vec![RootMutation::Set { key: "username".into(), value: json!(name) }]),
                ..commit
            });
            let stored = f.b.read_root(None).expect("read the root").value["username"] == json!(name);
            (name, outcome.map_or_else(message, |_| "stored".to_owned()), stored)
        })
        .collect();
    assert_eq!(
        outcomes,
        [
            ("row", archived_message.clone(), false),
            ("whole chat", archived_message.clone(), false),
            ("detail", archived_message, false),
            ("chat field", "parent-missing".to_owned(), false),
            ("character field", "stored".to_owned(), true),
            ("chat without rows", "stored".to_owned(), true),
        ]
    );
}

#[test]
fn a_server_receive_restores_an_archive_only_the_server_holds() {
    let mut f = Server::new();
    let held = server_held_archive(&mut f);
    restore(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the restore");
    assert!(archived(&f.b).is_none());
    assert!(is_local(&f.b, &held.object_hash), "the restore read the archive from the server");
    assert_eq!(state(&f.b).5, 0);
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn a_stored_server_page_brings_the_archive_again_when_it_left_before_the_apply() {
    let mut f = Server::new();
    let held = server_held_archive(&mut f);
    restore(&mut f.a);
    f.publish_a();
    let header = header(&f.b);
    f.cb.receive_page(&mut f.b, &header).expect("receive the page");
    take_local_body(&f.b, &held.object_hash);
    f.receive_b().expect("apply the stored page");
    assert!(archived(&f.b).is_none());
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn a_server_receive_restores_an_archive_kept_here() {
    let mut f = Server::new();
    own_archive(&mut f);
    assert_converged(&mut f.a, &mut f.b);
    restore(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the restore");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn a_server_receive_stops_before_anything_changes_when_no_storage_holds_the_archive() {
    let mut f = Server::new();
    let own = own_archive(&mut f);
    let bytes = take_local_body(&f.b, &own.object_hash);
    restore(&mut f.a);
    f.publish_a();
    let unchanged = state(&f.b);
    let error = f.receive_b().expect_err("nothing holds the archive");
    assert_eq!(error.code, "required-asset-unavailable");
    assert_eq!(state(&f.b), unchanged);

    // The receive goes on once the archive is back.
    put_local_body(&f.b, &bytes);
    f.receive_b().expect("receive the restore");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn a_server_receive_archives_with_the_assets_a_manifest_only_the_server_holds_lists() {
    let mut f = Server::new();
    let owned = add_owned_character(&mut f.a);
    assert_eq!(add_owned_character(&mut f.b).manifest, owned.manifest);
    f.publish_a();
    f.receive_b().expect("receive the character");
    take_local_body(&f.b, &owned.manifest);
    take_local_body(&f.b, &owned.asset);
    let sender = archive(&mut f.a);
    assert!(sender.asset_hashes.contains(&owned.asset));
    f.publish_a();
    f.receive_b().expect("receive the archive");
    let receiver = archived(&f.b).expect("the character is archived on B");
    assert_eq!(receiver.asset_hashes, sender.asset_hashes);
    assert!(is_local(&f.b, &owned.manifest), "the archive read the manifest from the server");
    assert!(!is_local(&f.b, &owned.asset), "the asset stays where it is held");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn a_server_receive_stops_before_anything_changes_when_no_storage_holds_the_manifest() {
    let mut f = Server::new();
    add_character(&mut f.a);
    let owned = add_owned_character(&mut f.b);
    f.publish_a();
    f.receive_b().expect("receive the character");
    take_local_body(&f.b, &owned.manifest);
    archive(&mut f.a);
    f.publish_a();
    let unchanged = state(&f.b);
    let error = f.receive_b().expect_err("nothing holds the manifest");
    assert_eq!(error.code, "required-asset-unavailable");
    assert_eq!(state(&f.b), unchanged);

    put_local_body(&f.b, &owned.manifest_bytes);
    f.receive_b().expect("receive the archive");
    let receiver = archived(&f.b).expect("the character is archived on B");
    assert!(receiver.asset_hashes.contains(&owned.asset));
    assert!(receiver.asset_hashes.contains(&owned.manifest));
}

fn owner_heads(store: &PersistentStore) -> Vec<AssetOwnerLocator> {
    store.list_asset_owner_heads(None).expect("list owner heads").value.into_iter().map(|head| head.owner).collect()
}

/// Only the importing device holds the owner head, so what another device does to the character
/// must not leave it a head that its backup refuses.
#[test]
fn a_server_receive_keeps_the_owner_head_only_while_the_character_lists_its_assets() {
    for (case, archived_before, kept) in [
        ("deleted", false, false),
        ("deleted", true, false),
        ("assets changed", false, false),
        ("renamed", false, true),
        ("archived and restored", false, true),
        ("restored and renamed", true, true),
        ("restored with other assets", true, false),
        ("renamed and archived again", true, true),
        ("archived again with other assets", true, false),
    ] {
        let mut f = Server::new();
        add_owned_character(&mut f.a);
        f.publish_a();
        f.receive_b().expect("receive the character");
        if archived_before {
            archive(&mut f.a);
            f.publish_a();
            f.receive_b().expect("receive the archive");
        }
        let save = |store: &mut PersistentStore, field: &str, value: Value| {
            crate::server_sync::lww_tests::save(store, &["character", CHARACTER, field], value);
        };
        match case {
            "deleted" => {
                let revision = f.b.revision().expect("read revision");
                f.b.commit(&WorkingSetCommit {
                    delete_character_ids: Some(vec![CHARACTER.into()]),
                    ..empty_working_set_commit(revision)
                })
                .expect("delete the character on B");
            }
            "archived and restored" => {
                archive(&mut f.b);
                drain_publications(&f.cb, &mut f.b, &[]).expect("publish the archive from B");
                receive_available(&f.ca, &mut f.a, &[]).expect("receive the archive on A");
                assert_eq!(owner_heads(&f.a).len(), 1, "the archive keeps the head");
                assert_clean(&mut f.a, "A");
                restore(&mut f.b);
            }
            _ => {
                if archived_before {
                    restore(&mut f.b);
                }
                if case.contains("renamed") {
                    save(&mut f.b, "name", json!("Renamed on B"));
                } else {
                    save(&mut f.b, "additionalAssets", json!([["renamed", ASSET_KEY, "png"]]));
                }
                if case.contains("archived again") {
                    archive(&mut f.b);
                }
            }
        }
        drain_publications(&f.cb, &mut f.b, &[]).expect("publish from B");
        receive_available(&f.ca, &mut f.a, &[]).expect("receive on A");
        if case.contains("archived again") {
            // A restores the archive it made itself, and what B changed follows.
            restore(&mut f.a);
            assert_clean(&mut f.a, "A");
            drain_publications(&f.ca, &mut f.a, &[]).expect("publish the restore from A");
            receive_available(&f.ca, &mut f.a, &[]).expect("receive what B changed");
        }
        assert_eq!(owner_heads(&f.a).len(), usize::from(kept), "{case}, archived before: {archived_before}");
        assert_clean(&mut f.a, "A");
        assert_clean(&mut f.b, "B");
    }
}

/// An earlier build kept the head when another device changed the assets, and could archive the
/// character with it. Restoring the character is the first time its assets can be compared.
#[test]
fn restoring_a_character_releases_the_owner_head_an_earlier_build_left_it() {
    for (restored_by_b, manifest_here) in [(false, true), (true, true), (false, false)] {
        let mut f = Server::new();
        let owned = add_owned_character(&mut f.a);
        f.publish_a();
        f.receive_b().expect("receive the character");
        crate::server_sync::lww_tests::save(
            &mut f.b, &["character", CHARACTER, "additionalAssets"], json!([["renamed", ASSET_KEY, "png"]]),
        );
        drain_publications(&f.cb, &mut f.b, &[]).expect("publish the edit from B");
        receive_available(&f.ca, &mut f.a, &[]).expect("receive the edit on A");
        let generation = active_generation(&f.a.connection).expect("read active generation");
        f.a.connection
            .execute(
                "INSERT INTO asset_owner_heads VALUES(?1,'character-additional-assets',?2,1,?3,1)",
                params![generation, CHARACTER, owned.manifest],
            )
            .expect("leave the head an earlier build left");
        archive(&mut f.a);
        f.publish_a();
        assert_eq!(owner_heads(&f.a).len(), 1, "the archive keeps the head");
        let case = format!("restored by B: {restored_by_b}, manifest here: {manifest_here}");
        if restored_by_b {
            f.receive_b().expect("receive the archive on B");
            restore(&mut f.b);
            drain_publications(&f.cb, &mut f.b, &[]).expect("publish the restore from B");
            receive_available(&f.ca, &mut f.a, &[]).expect("receive the restore on A");
        } else {
            let away = (!manifest_here).then(|| take_local_body(&f.a, &owned.manifest));
            restore(&mut f.a);
            if let Some(manifest) = away {
                assert_eq!(owner_heads(&f.a).len(), 1, "a missing manifest proves nothing");
                PayloadCas::new(f.a.repository_root()).unwrap().prepare_bytes(&manifest).expect("bring the manifest back");
                f.a.release_stale_owner_heads().expect("check the heads as the next open does");
            }
        }
        assert_eq!(character(&f.a).expect("the character is restored")["additionalAssets"][0][0], "renamed", "{case}");
        assert_eq!(owner_heads(&f.a).len(), 0, "{case}");
        assert_clean(&mut f.a, "A");
    }
}

#[test]
fn cancelling_a_server_receive_while_it_fetches_the_archive_changes_nothing() {
    use std::sync::Mutex;
    let target = Arc::new(Mutex::new(None::<String>));
    let cancelled = Arc::new(AtomicBool::new(false));
    let server = {
        let (target, cancelled) = (target.clone(), cancelled.clone());
        LocalServerFixture::with_router(move |router| {
            router.layer(axum::middleware::from_fn(
                move |request: axum::extract::Request, next: axum::middleware::Next| {
                    let (target, cancelled) = (target.clone(), cancelled.clone());
                    async move {
                        let (parts, body) = request.into_parts();
                        let bytes = axum::body::to_bytes(body, usize::MAX).await.unwrap();
                        let fetching = target.lock().unwrap().as_ref().is_some_and(|hash| {
                            parts.uri.path().contains(hash.as_str())
                                || bytes.windows(hash.len()).any(|window| window == hash.as_bytes())
                        });
                        if fetching {
                            cancelled.store(true, AtomicOrdering::Release);
                        }
                        next.run(axum::extract::Request::from_parts(parts, axum::body::Body::from(bytes)))
                            .await
                    }
                },
            ))
        })
    };
    let mut f = Server::on(server);
    let held = server_held_archive(&mut f);
    restore(&mut f.a);
    f.publish_a();
    let stored = f.b.server_stored_config().unwrap().expect("B is configured");
    let mut cancellable = LwwClient::with_cancellation(
        f.b.repository_root(),
        stored.resolve(f.b.repository_root()).unwrap(),
        Some(cancelled.clone()),
    )
    .unwrap();
    cancellable.access = Some(stored);
    let unchanged = state(&f.b);
    *target.lock().unwrap() = Some(held.object_hash.clone());
    let error = receive_available(&cancellable, &mut f.b, &[]).expect_err("the fetch is cancelled");
    assert_eq!(error.code, "cancelled");
    assert!(cancelled.load(AtomicOrdering::Acquire), "the cancellation came during the fetch");
    assert_eq!(state(&f.b), unchanged);

    *target.lock().unwrap() = None;
    cancelled.store(false, AtomicOrdering::Release);
    receive_available(&cancellable, &mut f.b, &[]).expect("receive once nothing cancels it");
    assert_converged(&mut f.a, &mut f.b);
}

/// What reaches B's stored rows first after B starts again.
#[derive(Clone, Copy, Debug)]
enum FirstApply {
    Drain,
    AnotherReceive,
}

/// Stores A's next page on B without applying it, starts B again as an app that ends there
/// does, which releases what it held, and lets `first` reach the stored rows before the
/// receive takes up its page.
fn apply_stored_page_after_restart(f: &mut Server, first: FirstApply) {
    let stored = header(&f.b);
    let page = f.cb.receive_page(&mut f.b, &stored).expect("receive the page");
    f.b.lww_stage_receive(&page).expect("store the page");
    let root = f.b.repository_root().to_owned();
    let (_spare_root, spare) = local();
    drop(std::mem::replace(&mut f.b, spare));
    f.b = PersistentStore::open(&root).expect("start B again");
    let header = header(&f.b);
    match first {
        FirstApply::Drain => {
            f.b.lww_drain_deferred(&ApplyReceive { header, generating: Vec::new() }).expect("drain");
        }
        FirstApply::AnotherReceive => {
            // A page of an external storage, which has its own progress.
            let writer = "00000000-0000-4000-8000-000000000002";
            let change = Change {
                key: risunest_sync_wire::unit::UnitKey::new(&["root", "language"]).unwrap(),
                stamp: risunest_sync_wire::stamp::Stamp {
                    physical_ms: (device_store::now_ms().unwrap() as u64).into(),
                    logical: 0,
                    writer_id: writer.into(),
                },
                value: lww::inline(&json!("ja")).unwrap(),
            };
            f.b.lww_stage_receive(&StageReceive {
                header: header.clone(),
                changes: vec![change],
                progress: lww::Progress { kind: "external".into(), cursor: 1.into(), writer_id: Some(writer.into()) },
                admitted_time_upper_ms: u64::MAX.into(),
            })
            .expect("store another receive");
            f.b.lww_apply_receive(&ApplyReceive { header: header.clone(), generating: Vec::new() })
                .expect("apply another receive");
            f.b.lww_finish_receive(&header).expect("finish another receive");
        }
    }
}

/// A and B hold the same owned character, and B's copy has a field and a conversation only
/// B has.
fn shared_with_local_content(f: &mut Server) -> Owned {
    let owned = add_owned_character(&mut f.a);
    add_owned_character(&mut f.b);
    f.publish_a();
    f.receive_b().expect("receive the character");
    crate::server_sync::lww_tests::save(&mut f.b, &["character", CHARACTER, "privateOwn"], json!("retained"));
    crate::server_sync::lww_tests::save(&mut f.b, &["exists", "conversation", CHARACTER, "local-chat"], json!(true));
    owned
}

fn assert_local_only_content(store: &PersistentStore, owned: &Owned) {
    assert_eq!(character(store).expect("the character is here")["privateOwn"], "retained");
    assert!(store.read_conversation(CHARACTER, "local-chat", None).expect("read the conversation").is_some());
    assert!(is_local(store, &owned.asset));
}

#[test]
fn an_archive_a_drain_or_another_receive_reaches_first_after_a_restart_keeps_local_content() {
    for first in [FirstApply::Drain, FirstApply::AnotherReceive] {
        let mut f = Server::new();
        let owned = shared_with_local_content(&mut f);
        archive(&mut f.a);
        f.publish_a();
        apply_stored_page_after_restart(&mut f, first);
        let own = archived(&f.b).expect("the character is archived on B");
        assert_ne!(own.object_hash, own.shared_object_hash, "{first:?}: B archived its own copy");
        assert!(own.asset_hashes.contains(&owned.asset));
        f.receive_b().expect("take up the stored page");
        assert_eq!(archived(&f.b), Some(own));
        restore(&mut f.b);
        assert_local_only_content(&f.b, &owned);
    }
}

#[test]
fn a_local_archive_waits_for_custody_of_a_shared_image_only_the_sender_has() {
    let mut f = Server::new();
    add_character(&mut f.a);
    let bytes = vec![42; 128 * 1024];
    let image = crate::server_sync::lww_tests::put_asset(&mut f.a, ASSET_KEY, &bytes)
        .object_hash.unwrap();
    f.publish_a();
    f.receive_b().unwrap();
    assert!(character(&f.b).is_some());
    assert!(!is_local(&f.b, &image));
    let sender = archive(&mut f.a);
    assert!(sender.shared_asset_hashes.contains(&image));
    f.publish_a();
    let request = header(&f.b);
    let page = f.cb.receive_page(&mut f.b, &request).unwrap();
    f.b.lww_stage_receive(&page).unwrap();

    let remote = f._server.root().join("objects").join(&image[..2]).join(&image);
    std::fs::remove_file(&remote).unwrap();
    let request = ApplyReceive { header: header(&f.b), generating: vec![] };
    f.b.lww_drain_deferred(&request).unwrap();
    assert!(archived(&f.b).is_none());
    f.cb.client.retry_transient = false;
    assert_eq!(f.receive_b().unwrap_err().code, "storage-io");
    assert!(archived(&f.b).is_none());

    std::fs::write(remote, bytes).unwrap();
    f.receive_b().unwrap();
    assert!(archived(&f.b).unwrap().shared_asset_hashes.contains(&image));
}

#[test]
fn a_restore_a_drain_or_another_receive_reaches_first_after_a_restart_keeps_local_content() {
    for first in [FirstApply::Drain, FirstApply::AnotherReceive] {
        let mut f = Server::new();
        let owned = shared_with_local_content(&mut f);
        archive(&mut f.a);
        f.publish_a();
        f.receive_b().expect("receive the archive");
        restore(&mut f.a);
        f.publish_a();
        apply_stored_page_after_restart(&mut f, first);
        assert!(archived(&f.b).is_none(), "{first:?}: the character is restored on B");
        assert_local_only_content(&f.b, &owned);
        f.receive_b().expect("take up the stored page");
        assert_local_only_content(&f.b, &owned);
    }
}

#[test]
fn a_drain_leaves_a_restore_whose_archive_is_not_here_to_its_receive() {
    let mut f = Server::new();
    let owned = shared_with_local_content(&mut f);
    archive(&mut f.a);
    f.publish_a();
    f.receive_b().expect("receive the archive");
    let own = archived(&f.b).expect("the character is archived on B");
    restore(&mut f.a);
    f.publish_a();
    let stored = header(&f.b);
    let page = f.cb.receive_page(&mut f.b, &stored).expect("receive the page");
    f.b.lww_stage_receive(&page).expect("store the page");
    let bytes = take_local_body(&f.b, &own.object_hash);
    f.b.lww_drain_deferred(&ApplyReceive { header: header(&f.b), generating: Vec::new() }).expect("drain");
    assert_eq!(archived(&f.b), Some(own), "the restore waits for its archive");
    let status: String = f.b.connection.query_row(
        "SELECT status FROM lww_receive_rows WHERE request_id=?1 AND json_extract(key,'$[0]')='archive'",
        [&page.header.request_id],
        |row| row.get(0),
    )
    .expect("read the archive row");
    assert_eq!(status, "staged", "the row stays for its receive");
    put_local_body(&f.b, &bytes);
    f.receive_b().expect("take up the stored page");
    assert!(archived(&f.b).is_none());
    assert_local_only_content(&f.b, &owned);
}

// ---- External storage ----

fn run<T>(future: impl std::future::Future<Output = T>) -> T {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("build a runtime")
        .block_on(future)
}

/// Lets B reach the synthetic external storage to fetch what it holds.
fn reach_external_storage(f: &CycleFixture) -> lww_residency::TestSourceConnection {
    let connection = receiver_connection(f);
    ConnectionStore::open(f.directory_b.path())
        .expect("open the connection store")
        .insert(&connection.stored)
        .expect("store the connection");
    lww_residency::install_test_source_connection(f.directory_b.path(), Arc::new(connection))
        .expect("install the connection")
}

fn receive_external(f: &mut CycleFixture, cancel: &Cancellation) -> Result<usize, ProviderError> {
    run(f.receiver.receive_and_apply(&mut f.b, DecimalU64(0), &[], cancel))
}

fn external_held_archive(f: &mut CycleFixture) -> ArchivedObject {
    add_character(&mut f.a);
    archive(&mut f.a);
    run(f.publish_a());
    run(f.receive_b());
    let held = archived(&f.b).expect("the character is archived on B");
    assert!(!is_local(&f.b, &held.object_hash), "the archive stays in the external storage");
    held
}

fn external_own_archive(f: &mut CycleFixture) -> ArchivedObject {
    add_character(&mut f.a);
    run(f.publish_a());
    run(f.receive_b());
    archive(&mut f.a);
    run(f.publish_a());
    run(f.receive_b());
    let own = archived(&f.b).expect("the character is archived on B");
    assert_ne!(own.object_hash, own.shared_object_hash, "B's archive is its own");
    assert!(is_local(&f.b, &own.object_hash));
    own
}

#[test]
fn an_external_receive_restores_an_archive_only_the_external_storage_holds() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    let held = external_held_archive(&mut f);
    restore(&mut f.a);
    run(f.publish_a());
    receive_external(&mut f, &Cancellation::default()).expect("receive the restore");
    assert!(archived(&f.b).is_none());
    assert!(is_local(&f.b, &held.object_hash), "the restore read the archive from the external storage");
    assert_eq!(state(&f.b).5, 0);
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn an_external_receive_restores_an_archive_kept_here() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    external_own_archive(&mut f);
    assert_converged(&mut f.a, &mut f.b);
    restore(&mut f.a);
    run(f.publish_a());
    receive_external(&mut f, &Cancellation::default()).expect("receive the restore");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn an_external_receive_stops_before_anything_changes_when_no_storage_holds_the_archive() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    let own = external_own_archive(&mut f);
    let bytes = take_local_body(&f.b, &own.object_hash);
    restore(&mut f.a);
    run(f.publish_a());
    let unchanged = state(&f.b);
    let error = receive_external(&mut f, &Cancellation::default()).expect_err("nothing holds the archive");
    assert_eq!(error.kind, ErrorKind::PreviousStorageUnavailable);
    assert_eq!(state(&f.b), unchanged);

    put_local_body(&f.b, &bytes);
    receive_external(&mut f, &Cancellation::default()).expect("receive the restore");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn an_external_receive_archives_with_the_assets_a_manifest_only_the_external_storage_holds_lists() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    let owned = add_owned_character(&mut f.a);
    assert_eq!(add_owned_character(&mut f.b).manifest, owned.manifest);
    run(f.publish_a());
    run(f.receive_b());
    take_local_body(&f.b, &owned.manifest);
    take_local_body(&f.b, &owned.asset);
    let sender = archive(&mut f.a);
    assert!(sender.asset_hashes.contains(&owned.asset));
    run(f.publish_a());
    receive_external(&mut f, &Cancellation::default()).expect("receive the archive");
    let receiver = archived(&f.b).expect("the character is archived on B");
    assert_eq!(receiver.asset_hashes, sender.asset_hashes);
    assert!(is_local(&f.b, &owned.manifest), "the archive read the manifest from the external storage");
    assert!(!is_local(&f.b, &owned.asset), "the asset stays where it is held");
    assert_converged(&mut f.a, &mut f.b);
}

#[test]
fn an_external_receive_stops_before_anything_changes_when_no_storage_holds_the_manifest() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    add_character(&mut f.a);
    let owned = add_owned_character(&mut f.b);
    run(f.publish_a());
    run(f.receive_b());
    take_local_body(&f.b, &owned.manifest);
    archive(&mut f.a);
    run(f.publish_a());
    let unchanged = state(&f.b);
    let error = receive_external(&mut f, &Cancellation::default()).expect_err("nothing holds the manifest");
    assert_eq!(error.kind, ErrorKind::PreviousStorageUnavailable);
    assert_eq!(state(&f.b), unchanged);

    put_local_body(&f.b, &owned.manifest_bytes);
    receive_external(&mut f, &Cancellation::default()).expect("receive the archive");
    let receiver = archived(&f.b).expect("the character is archived on B");
    assert!(receiver.asset_hashes.contains(&owned.asset));
    assert!(receiver.asset_hashes.contains(&owned.manifest));
}

#[test]
fn cancelling_an_external_receive_while_it_fetches_the_archive_changes_nothing() {
    let mut f = CycleFixture::new();
    let _reach = reach_external_storage(&f);
    let held = external_held_archive(&mut f);
    restore(&mut f.a);
    run(f.publish_a());
    let source = lww_residency::freeze_remote_body(f.directory_b.path(), &held.object_hash)
        .expect("read the registered source")
        .expect("the external storage holds the archive");
    let object = match source {
        lww_residency::FrozenBodySource::Standalone(source) => {
            source.body.locator.map_or(source.body.object_id, |locator| locator.object)
        }
        lww_residency::FrozenBodySource::Packed(source) => source.packs[0].locator.object.clone(),
    };
    let cancel = Cancellation::default();
    f.provider.cancel_after_read(&object, f.provider.read_attempts(&object) + 1, &cancel);
    let unchanged = state(&f.b);
    let error = receive_external(&mut f, &cancel).expect_err("the fetch is cancelled");
    assert_eq!(error.kind, ErrorKind::Cancelled);
    assert!(f.provider.read_attempts(&object) > 0, "the cancellation came during the fetch");
    assert_eq!(state(&f.b), unchanged);

    receive_external(&mut f, &Cancellation::default()).expect("receive once nothing cancels it");
    assert_converged(&mut f.a, &mut f.b);
}
