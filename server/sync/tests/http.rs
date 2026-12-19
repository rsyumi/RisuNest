mod common;
use common::{inline, request, HANG_BOUND, WRITER_A, WRITER_B};
use reqwest::{Client, RequestBuilder, StatusCode};
use risunest_sync_server::{
    http,
    store::{DeviceCredential, Store},
};
use risunest_sync_wire::{
    body, hash, library_format,
    lww::{PushReceipt, PushRequest},
    transfer::{self, Frame},
    RemoteHead,
};
use std::{sync::Arc, time::Duration};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn full_frames(objects: &[&[u8]]) -> Vec<u8> {
    let frames = objects
        .iter()
        .map(|bytes| Frame::Full(bytes.to_vec()))
        .collect::<Vec<_>>();
    transfer::encode(&frames).expect("synthetic full frames must fit")
}

struct Server {
    base: String,
    store: Arc<Store>,
    client: Client,
    a: DeviceCredential,
    b: DeviceCredential,
    task: tokio::task::JoinHandle<()>,
    runtime: Option<tokio::runtime::Runtime>,
    _dir: tempfile::TempDir,
}

#[tokio::test]
async fn bootstrap_paging_and_restored_cursor_errors_are_structured() {
    use risunest_sync_wire::lww::{StatePage, StatePin, TimeSample};
    let server = Server::start().await;
    let actor = server
        .store
        .authenticate(&server.a.library_id, &server.a.token)
        .unwrap();
    server
        .store
        .push(
            &actor,
            &request(
                &server.store,
                WRITER_A,
                "bootstrap",
                vec![inline("a", WRITER_A, 1, "a"), inline("b", WRITER_A, 2, "b")],
            ),
        )
        .unwrap();
    let sample: TimeSample = server
        .auth(
            server.client.get(format!("{}/time", server.base)),
            &server.a,
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sample.precision_ms.0, 1);
    let pin: StatePin = server
        .auth(
            server.client.post(format!("{}/state/pins", server.base)),
            &server.a,
        )
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(pin.start_seq.0, 2);
    let first: StatePage = server
        .auth(
            server.client.get(format!("{}/state", server.base)),
            &server.a,
        )
        .query(&[("pin", pin.pin_id.as_str()), ("limit", "1")])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(first.items.len(), 1);
    let after = first.next_key.unwrap();
    let last: StatePage = server
        .auth(
            server.client.get(format!("{}/state", server.base)),
            &server.a,
        )
        .query(&[
            ("pin", pin.pin_id.as_str()),
            ("limit", "1"),
            ("afterKey", after.as_str()),
        ])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(last.items.len(), 1);
    assert!(last.next_key.is_none());
    assert_ne!(first.items[0].key, last.items[0].key);
    for cursor in ["3", "9007199254740993"] {
        let response = server
            .auth(
                server.client.get(format!("{}/changes", server.base)),
                &server.a,
            )
            .query(&[("after", cursor)])
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::GONE);
        let error: serde_json::Value = response.json().await.unwrap();
        assert_eq!(error["error"], "journal-floor");
        assert_eq!(error["journalFloor"], "0");
        assert_eq!(error["latestSeq"], "2");
    }
    for query in [
        "after=01",
        "after=-1",
        "after=0&limit=0",
        "after=0&limit=1025",
    ] {
        let response = server
            .auth(
                server
                    .client
                    .get(format!("{}/changes?{query}", server.base)),
                &server.a,
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{query}");
    }
    let response = server
        .auth(
            server
                .client
                .delete(format!("{}/state/pins/{}", server.base, pin.pin_id)),
            &server.a,
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let response = server
        .auth(
            server.client.get(format!("{}/state", server.base)),
            &server.a,
        )
        .query(&[("pin", pin.pin_id.as_str())])
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::GONE);
}

#[tokio::test]
async fn scoped_media_urls_serve_get_head_and_range_without_device_credentials() {
    use risunest_sync_connect::media::{MediaAccess, MediaObject, MediaRequest, MediaSigner};
    let server = Server::start().await;
    let bytes = b"0123456789";
    server.upload(&server.a, bytes).await;
    let head = server.head(&server.a).await;
    let object = MediaObject {
        hash: hash(bytes),
        size: 10.into(),
        mime: "image/custom".into(),
    };
    let refresh = MediaSigner::new(&[3; 32])
        .unwrap()
        .refresh_url("http://127.0.0.1:12345", &object)
        .unwrap();
    let body = serde_json::json!({"epoch":head.epoch,"requests":[MediaRequest {object:object.clone(),refresh_url:refresh}]});
    assert_eq!(
        server
            .client
            .post(format!("{}/media/access", server.base))
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let grants: Vec<MediaAccess> = server
        .auth(
            server.client.post(format!("{}/media/access", server.base)),
            &server.a,
        )
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(grants.len(), 1);
    let url = format!("{}/media/{}", server.base, grants[0].token);
    let head = server.client.head(&url).send().await.unwrap();
    assert_eq!(head.status(), StatusCode::OK);
    assert_eq!(head.headers()["content-length"], "10");
    assert_eq!(head.headers()["content-type"], "image/custom");
    assert!(head.bytes().await.unwrap().is_empty());
    let get = server
        .client
        .get(&url)
        .header("origin", "http://tauri.localhost")
        .send()
        .await
        .unwrap();
    assert_eq!(get.status(), StatusCode::OK);
    assert_eq!(get.headers()["access-control-allow-origin"], "*");
    assert_eq!(get.bytes().await.unwrap().as_ref(), bytes);
    let range = server
        .client
        .get(&url)
        .header("range", "bytes=3-6")
        .send()
        .await
        .unwrap();
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(range.headers()["content-range"], "bytes 3-6/10");
    assert_eq!(range.bytes().await.unwrap().as_ref(), b"3456");
    assert_eq!(
        server.client.post(&url).send().await.unwrap().status(),
        StatusCode::METHOD_NOT_ALLOWED
    );
    server.store.revoke_device(&server.a.device_id).unwrap();
    assert_eq!(
        server.client.get(&url).send().await.unwrap().status(),
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn retention_http_is_authenticated_and_releases_only_its_exact_id() {
    let server = Server::start().await;
    let bytes = b"synthetic custody HTTP";
    server.upload(&server.a, bytes).await;
    let head = server.head(&server.a).await;
    let body = serde_json::json!({"epoch":head.epoch,"objects":[{"hash":hash(bytes),"size":bytes.len().to_string()}]});
    let url = format!("{}/objects/retention", server.base);
    assert_eq!(
        server
            .client
            .post(&url)
            .json(&body)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let retained: serde_json::Value = server
        .auth(server.client.post(&url), &server.a)
        .json(&body)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let release = serde_json::json!({"epoch":head.epoch,"objects":[{"deviceId":server.a.device_id,"hash":hash(bytes),"retentionId":retained[0]["retentionId"]}]});
    let response = server
        .auth(server.client.post(format!("{}/release", url)), &server.a)
        .json(&release)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let listed: serde_json::Value = server
        .auth(server.client.get(&url), &server.a)
        .query(&[("epoch", head.epoch)])
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(listed["objects"], serde_json::json!([]));
}

#[tokio::test]
async fn bounded_bulk_buffers_leave_head_available_and_release_after_completion() {
    let server = Server::start().await;
    let third = server.store.add_device().unwrap();
    let address = server.base.strip_prefix("http://").unwrap();
    let frame = risunest_sync_wire::transfer::encode(&[]).unwrap();
    let mut sockets = Vec::new();
    for credential in [&server.a, &server.a, &server.b, &server.b] {
        let mut socket = tokio::net::TcpStream::connect(address).await.unwrap();
        socket.write_all(format!("POST /uploads/frames HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nX-Risu-Library: {}\r\nContent-Length: {}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n",credential.token,credential.library_id,frame.len()).as_bytes()).await.unwrap();
        let mut interim = Vec::new();
        tokio::time::timeout(HANG_BOUND, async {
            while !interim.ends_with(b"\r\n\r\n") {
                interim.push(socket.read_u8().await.unwrap());
            }
        })
        .await
        .unwrap();
        assert!(interim.starts_with(b"HTTP/1.1 100 Continue"));
        sockets.push(socket);
    }
    let pending = server
        .auth(
            server
                .client
                .post(format!("{}/uploads/frames", server.base)),
            &third,
        )
        .body(frame.clone())
        .send();
    tokio::pin!(pending);
    assert!(
        tokio::time::timeout(Duration::from_millis(200), &mut pending)
            .await
            .is_err()
    );
    assert_eq!(
        server
            .auth(server.client.get(format!("{}/head", server.base)), &third)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    let mut first = sockets.remove(0);
    first.write_all(&frame).await.unwrap();
    let mut completed = Vec::new();
    tokio::time::timeout(HANG_BOUND, first.read_to_end(&mut completed))
        .await
        .unwrap()
        .unwrap();
    assert!(completed.starts_with(b"HTTP/1.1 204 No Content"));
    assert_eq!(
        tokio::time::timeout(HANG_BOUND, pending)
            .await
            .unwrap()
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        server
            .auth(
                server
                    .client
                    .post(format!("{}/uploads/frames", server.base)),
                &third
            )
            .body(frame)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::NO_CONTENT
    );
    drop(sockets);
}
impl Drop for Server {
    fn drop(&mut self) {
        self.task.abort();
        if let Some(runtime) = self.runtime.take() {
            runtime.shutdown_background();
        }
    }
}

#[tokio::test]
async fn session_identity_and_previous_device_status_are_authenticated_and_revocation_aware() {
    let server = Server::start().await;
    let url = format!("{}/session", server.base);
    assert_eq!(
        server.client.get(&url).send().await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );
    let session: serde_json::Value = server
        .auth(server.client.get(&url), &server.a)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        session,
        serde_json::json!({"head":server.store.head().unwrap(),"deviceId":server.a.device_id,"protocolId":risunest_sync_server::PROTOCOL_ID})
    );
    let url = format!("{}/devices/{}/status", server.base, server.a.device_id);
    let before: serde_json::Value = server
        .auth(server.client.get(&url), &server.b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(before["active"], true);
    server.store.revoke_device(&server.a.device_id).unwrap();
    let after: serde_json::Value = server
        .auth(server.client.get(&url), &server.b)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(after["active"], false);
    assert_eq!(
        server
            .auth(server.client.get(&url), &server.a)
            .send()
            .await
            .unwrap()
            .status(),
        StatusCode::UNAUTHORIZED
    );
}
impl Server {
    async fn start() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let store = Arc::new(Store::init(dir.path()).unwrap());
        let a = store.add_device().unwrap();
        let b = store.add_device().unwrap();
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        // The server runs on its own threads. A socket write can block the
        // test's thread until the peer reads, which a server sharing that
        // thread never would.
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        let router = {
            let _runtime = runtime.enter();
            http::router(store.clone())
        };
        let task = runtime.spawn(async move {
            let listener = tokio::net::TcpListener::from_std(listener).unwrap();
            axum::serve(listener, router).await.unwrap()
        });
        Self {
            base,
            store,
            client: Client::builder()
                .no_proxy()
                .timeout(HANG_BOUND)
                .build()
                .unwrap(),
            a,
            b,
            task,
            runtime: Some(runtime),
            _dir: dir,
        }
    }
    fn auth(&self, req: RequestBuilder, device: &DeviceCredential) -> RequestBuilder {
        req.bearer_auth(&device.token)
            .header("x-risu-library", &device.library_id)
    }
    async fn head(&self, device: &DeviceCredential) -> RemoteHead {
        self.auth(self.client.get(format!("{}/head", self.base)), device)
            .send()
            .await
            .unwrap()
            .error_for_status()
            .unwrap()
            .json()
            .await
            .unwrap()
    }
    async fn upload(&self, device: &DeviceCredential, body: &[u8]) {
        let response = self
            .auth(
                self.client.post(format!("{}/uploads/frames", self.base)),
                device,
            )
            .body(full_frames(&[body]))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }
    async fn download_full(&self, device: &DeviceCredential, expected: &[u8]) -> bool {
        let digest = hash(expected);
        let response = self
            .auth(
                self.client.post(format!("{}/objects/transfer", self.base)),
                device,
            )
            .json(&serde_json::json!([{"target":digest,"bases":[]}]))
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let encoded = response.bytes().await.unwrap();
        let mut frames = transfer::decode(&encoded).unwrap();
        assert_eq!(frames.len(), 1);
        let (bytes, fallback) = match frames.pop().unwrap() {
            Frame::Full(bytes) => (bytes, false),
            Frame::FullRequired { hash, size } => {
                assert_eq!(hash, digest);
                assert_eq!(size, expected.len() as u64);
                let response = self
                    .auth(
                        self.client.get(format!("{}/objects/{hash}", self.base)),
                        device,
                    )
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::OK);
                (response.bytes().await.unwrap().to_vec(), true)
            }
            Frame::Delta(_) => panic!("empty bases must not return a delta"),
        };
        assert_eq!(bytes.len(), expected.len());
        assert_eq!(hash(&bytes), digest);
        assert_eq!(bytes, expected);
        fallback
    }
    async fn push(
        &self,
        device: &DeviceCredential,
        request: &PushRequest,
    ) -> (StatusCode, PushReceipt) {
        let response = self
            .auth(self.client.post(format!("{}/push", self.base)), device)
            .json(request)
            .send()
            .await
            .unwrap();
        (response.status(), response.json().await.unwrap())
    }
}

#[tokio::test]
async fn unauthorized_large_unfinished_body_is_rejected_before_reading_it() {
    let s = Server::start().await;
    let mut tcp = tokio::net::TcpStream::connect(s.base.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    tcp.write_all(
        b"POST /uploads/frames HTTP/1.1\r\nHost: localhost\r\nContent-Length: 8388608\r\nExpect: 100-continue\r\n\r\n",
    )
    .await
    .unwrap();
    let mut bytes = [0; 1024];
    let count = tokio::time::timeout(HANG_BOUND, tcp.read(&mut bytes))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&bytes[..count]).starts_with("HTTP/1.1 401"));
    let response = s
        .client
        .get(format!("{}/admin", s.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
    let response = s
        .client
        .get(format!("{}/head", s.base))
        .bearer_auth(&s.a.token)
        .header("x-risu-library", "different")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}
#[tokio::test]
async fn stalled_upload_does_not_hold_library_writer_or_another_device_slot() {
    let s = Server::start().await;
    let mut tcp = tokio::net::TcpStream::connect(s.base.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    let frame = full_frames(&[b"partial synthetic bytes"]);
    let headers=format!("POST /uploads/frames HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nX-Risu-Library: {}\r\nContent-Length: {}\r\n\r\n",s.a.token,s.a.library_id,frame.len());
    tcp.write_all(headers.as_bytes()).await.unwrap();
    tcp.write_all(&frame[..10]).await.unwrap();
    tokio::time::timeout(HANG_BOUND, async {
        s.upload(&s.b, b"concurrent").await;
        let request = request(
            &s.store,
            WRITER_B,
            "concurrent",
            vec![inline("b", WRITER_B, 1, "concurrent")],
        );
        assert_eq!(s.push(&s.b, &request).await.0, StatusCode::OK);
    })
    .await
    .unwrap();
    // B finished while the server still waited for A's body, not after it gave up on A.
    let mut answer = [0; 1];
    assert!(matches!(
        tcp.try_read(&mut answer),
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock
    ));
    // Disconnect A mid-frame; no verified object can be published for that frame.
    drop(tcp);
    assert!(s
        .store
        .object_size(&hash(b"partial synthetic bytes"))
        .unwrap()
        .is_none());
    for _ in 0..2 {
        s.upload(&s.a, b"partial synthetic bytes").await;
    }
    assert_eq!(
        s.store
            .get_object(&hash(b"partial synthetic bytes"))
            .unwrap(),
        b"partial synthetic bytes"
    );
}
#[tokio::test]
async fn identity_range_and_transfer_retries_use_verified_target_bytes() {
    let s = Server::start().await;
    s.upload(&s.a, b"0123456789").await;
    let digest = hash(b"0123456789");
    let url = format!("{}/objects/{digest}", s.base);
    for (range, expected) in [
        ("bytes=2-5", b"2345".as_slice()),
        ("bytes=-3", b"789"),
        ("bytes=8-", b"89"),
    ] {
        let response = s
            .auth(s.client.get(&url), &s.b)
            .header("range", range)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert!(response.headers().get("content-encoding").is_none());
        assert_eq!(response.bytes().await.unwrap().as_ref(), expected);
    }
    let response = s
        .auth(s.client.get(&url), &s.b)
        .header("range", "bytes=30-40")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(response.headers()["content-range"], "bytes */10");
    let response = s
        .auth(s.client.get(&url), &s.b)
        .header("range", "bytes=2-5")
        .header("if-range", "\"wrong\"")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.bytes().await.unwrap().as_ref(), b"0123456789");
    let response = s
        .auth(s.client.post(format!("{}/objects/missing", s.base)), &s.a)
        .json(&serde_json::json!([{"hash":digest,"size":"10"}]))
        .send()
        .await
        .unwrap();
    let missing: serde_json::Value = response.json().await.unwrap();
    assert_eq!(missing["missing"], serde_json::json!([]));
    let response = s
        .auth(s.client.post(format!("{}/objects/missing", s.base)), &s.a)
        .json(&serde_json::json!([
            {"hash":hash(b"missing-a"),"size":"9"},
            {"hash":digest,"size":"10"},
            {"hash":hash(b"missing-b"),"size":"9"}
        ]))
        .send()
        .await
        .unwrap();
    assert_eq!(
        response.json::<serde_json::Value>().await.unwrap(),
        serde_json::json!({"missing":[hash(b"missing-a"),hash(b"missing-b")]})
    );
    assert!(!s.download_full(&s.b, b"0123456789").await);
}
#[tokio::test]
async fn malformed_metadata_and_frame_fail_without_mutation() {
    let s = Server::start().await;
    let head = s.head(&s.a).await;
    let response = s
        .auth(s.client.post(format!("{}/push", s.base)), &s.a)
        .body(r#"{"changes":[],"changes":[],"readFences":[]}"#)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let mut oversized = tokio::net::TcpStream::connect(s.base.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    let headers=format!("POST /uploads/frames HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nX-Risu-Library: {}\r\nContent-Length: {}\r\nExpect: 100-continue\r\nConnection: close\r\n\r\n",s.a.token,s.a.library_id,transfer::MAX_BATCH_BYTES+1);
    oversized.write_all(headers.as_bytes()).await.unwrap();
    let mut response = [0; 1024];
    let length = tokio::time::timeout(HANG_BOUND, oversized.read(&mut response))
        .await
        .unwrap()
        .unwrap();
    assert!(String::from_utf8_lossy(&response[..length]).starts_with("HTTP/1.1 413"));
    drop(oversized);
    let mut corrupt = full_frames(&[b"good", b"bad"]);
    let second_hash = 8 + (45 + b"good".len()) + 5;
    corrupt[second_hash] ^= 1;
    let response = s
        .auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
        .body(corrupt)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(s.store.object_size(&hash(b"good")).unwrap().is_none());
    assert!(s.store.object_size(&hash(b"bad")).unwrap().is_none());
    assert_eq!(s.head(&s.a).await, head);
}

#[tokio::test]
async fn truncated_frames_never_publish_objects_or_allow_a_commit() {
    let s = Server::start().await;
    let head = s.head(&s.a).await;
    let first = b"synthetic complete first object";
    let second = b"synthetic truncated second object";
    let encoded = full_frames(&[first, second]);
    for end in 0..encoded.len() {
        let response = s
            .auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
            .body(encoded[..end].to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "prefix {end}");
        assert!(s.store.object_size(&hash(first)).unwrap().is_none());
        assert!(s.store.object_size(&hash(second)).unwrap().is_none());
    }
    let invalid_upload = transfer::encode(&[
        Frame::Full(first.to_vec()),
        Frame::FullRequired {
            hash: hash(second),
            size: second.len() as u64,
        },
    ])
    .unwrap();
    let response = s
        .auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
        .body(invalid_upload)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(
        response.json::<serde_json::Value>().await.unwrap()["error"],
        "invalid-upload-frame"
    );
    assert!(s.store.object_size(&hash(first)).unwrap().is_none());
    let descriptor = risunest_sync_wire::descriptor::RecordDescriptor {
        object_hash: hash(first),
        dependencies: vec![],
        dependency_root: None,
        relations: vec![],
        relation_root: None,
        scopes: vec![],
    };
    let request = request(
        &s.store,
        WRITER_A,
        "incomplete",
        vec![common::unit(
            &["root", "incomplete"],
            WRITER_A,
            1,
            risunest_sync_wire::unit::UnitValue::object(descriptor).unwrap(),
        )],
    );
    let response = s
        .auth(s.client.post(format!("{}/push", s.base)), &s.a)
        .json(&request)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CONFLICT);
    assert_eq!(
        response.json::<serde_json::Value>().await.unwrap()["error"],
        "missing-dependency"
    );
    assert_eq!(s.head(&s.a).await, head);
}

#[tokio::test]
async fn streamed_frame_body_limit_rejects_before_publishing() {
    let s = Server::start().await;
    let head = s.head(&s.a).await;
    let object = b"synthetic streamed prefix";
    let prefix = full_frames(&[object]);
    let padding = vec![0; transfer::MAX_BATCH_BYTES + 1 - prefix.len()];
    let body = reqwest::Body::wrap_stream(futures_util::stream::iter([
        Ok::<_, std::io::Error>(prefix),
        Ok(padding),
    ]));
    let request = s
        .auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
        .body(body)
        .build()
        .unwrap();
    assert!(!request.headers().contains_key("content-length"));
    let response = tokio::time::timeout(HANG_BOUND, s.client.execute(request))
        .await
        .expect("the oversized streamed body was not answered")
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    // The rest of the body stays unread, so the connection is not offered for reuse.
    assert_eq!(response.headers()["connection"], "close");
    assert!(s.store.object_size(&hash(object)).unwrap().is_none());
    assert_eq!(s.head(&s.a).await, head);
}

#[tokio::test]
async fn a_reply_sent_before_the_request_body_is_read_closes_the_connection() {
    let s = Server::start().await;
    let body = br#"[{"target":"0000","bases":[]}]"#;
    let mut socket = tokio::net::TcpStream::connect(s.base.strip_prefix("http://").unwrap())
        .await
        .unwrap();
    // The body is withheld, so the rejection is sent before any of it is read.
    let request = format!(
        "POST /objects/transfer HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n",
        body.len()
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut head = Vec::new();
    while !head.ends_with(b"\r\n\r\n") {
        head.push(socket.read_u8().await.unwrap());
    }
    let head = String::from_utf8(head).unwrap().to_ascii_lowercase();
    assert!(head.starts_with("http/1.1 401"), "{head}");
    assert!(head.contains("\r\nconnection: close\r\n"), "{head}");

    // A rejection without a body, and a request whose body was read, keep the connection.
    let response = s
        .client
        .get(format!("{}/head", s.base))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(response.headers().get("connection").is_none());
    let response = s
        .auth(s.client.post(format!("{}/objects/missing", s.base)), &s.a)
        .json(&serde_json::json!([{"hash":hash(b"absent"),"size":"6"}]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response.headers().get("connection").is_none());
}

#[tokio::test]
async fn transfer_and_full_required_get_reject_other_libraries_and_revoked_devices() {
    let s = Server::start().await;
    let foreign = Server::start().await;
    let bytes = vec![b'x'; transfer::PREFERRED_BATCH_BYTES];
    s.upload(&s.a, &bytes).await;
    assert!(s.download_full(&s.b, &bytes).await);
    let digest = hash(&bytes);
    for credential in [None, Some(&foreign.a)] {
        let requests = [
            s.client
                .post(format!("{}/objects/transfer", s.base))
                .json(&serde_json::json!([{"target":digest,"bases":[]}])),
            s.client.get(format!("{}/objects/{digest}", s.base)),
        ];
        for request in requests {
            let request = match credential {
                Some(credential) => s.auth(request, credential),
                None => request,
            };
            assert_eq!(
                request.send().await.unwrap().status(),
                StatusCode::UNAUTHORIZED
            );
        }
    }
    let denied = b"synthetic foreign upload";
    let response = s
        .client
        .post(format!("{}/uploads/frames", s.base))
        .bearer_auth(&s.a.token)
        .header("x-risu-library", &foreign.a.library_id)
        .body(full_frames(&[denied]))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert!(s.store.object_size(&hash(denied)).unwrap().is_none());
    s.store.revoke_device(&s.b.device_id).unwrap();
    for request in [
        s.client
            .post(format!("{}/objects/transfer", s.base))
            .json(&serde_json::json!([{"target":digest,"bases":[]}])),
        s.client.get(format!("{}/objects/{digest}", s.base)),
    ] {
        assert_eq!(
            s.auth(request, &s.b).send().await.unwrap().status(),
            StatusCode::UNAUTHORIZED
        );
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn chunk_upload_delta_download_and_state_pin_over_tcp() {
    use risunest_sync_wire::{
        delta,
        transfer::{self, Frame},
    };
    let s = Server::start().await;
    let base = vec![b'a'; 10 * 1024 * 1024];
    let mut target = base.clone();
    target.splice(
        5 * 1024 * 1024..5 * 1024 * 1024,
        b"new-content".iter().copied(),
    );
    let response = s
        .auth(s.client.post(format!("{}/uploads", s.base)), &s.a)
        .json(&serde_json::json!({"hash":hash(&base),"size":base.len().to_string()}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    let upload = response.json::<serde_json::Value>().await.unwrap()["uploadId"]
        .as_str()
        .unwrap()
        .to_owned();
    for (index, chunk) in base
        .chunks(risunest_sync_server::store::UPLOAD_CHUNK_BYTES as usize)
        .enumerate()
    {
        let response = s
            .auth(
                s.client
                    .put(format!("{}/uploads/{upload}/chunks/{index}", s.base)),
                &s.a,
            )
            .header("x-content-sha256", hash(chunk))
            .body(chunk.to_vec())
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
    }
    s.auth(
        s.client
            .post(format!("{}/uploads/{upload}/complete", s.base)),
        &s.a,
    )
    .send()
    .await
    .unwrap()
    .error_for_status()
    .unwrap();
    let patch =
        transfer::encode(&[Frame::Delta(delta::create(&[&base], &target).unwrap())]).unwrap();
    assert!(patch.len() < 1024);
    s.auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
        .body(patch)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let response = s
        .auth(s.client.post(format!("{}/objects/transfer", s.base)), &s.b)
        .json(&serde_json::json!([{"target":hash(&target),"bases":[hash(&base)]}]))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap();
    let received = response.bytes().await.unwrap();
    assert!(received.len() < 1024);
    let mut frames = transfer::decode(&received).unwrap();
    match frames.remove(0) {
        Frame::Delta(recipe) => assert_eq!(recipe.apply(&[&base]).unwrap(), target),
        _ => panic!("warm download must use delta"),
    }
    assert!(s.download_full(&s.b, &target).await);
    let response = s
        .auth(
            s.client
                .get(format!("{}/objects/{}", s.base, hash(&target))),
            &s.b,
        )
        .header("range", "bytes=5242880-5242890")
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(&response.bytes().await.unwrap()[..], b"new-content");
    let request = request(
        &s.store,
        WRITER_A,
        "transferred",
        vec![
            inline("one", WRITER_A, 1, "one"),
            inline("two", WRITER_A, 1, "two"),
        ],
    );
    let (status, receipt) = s.push(&s.a, &request).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(receipt.seq.0, 2);
    let operation = s
        .auth(
            s.client
                .get(format!("{}/operations/{}", s.base, request.operation_id)),
            &s.a,
        )
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(operation["status"], "accepted");
    let pin = s
        .auth(s.client.post(format!("{}/state/pins", s.base)), &s.b)
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    let page = s
        .auth(
            s.client.get(format!(
                "{}/state?pin={}&limit=1",
                s.base,
                pin["pinId"].as_str().unwrap()
            )),
            &s.b,
        )
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap();
    assert_eq!(page["items"].as_array().unwrap().len(), 1);
    assert!(page["nextKey"].is_string());
}

#[tokio::test]
async fn an_inline_object_is_served_whole_and_by_range_without_a_file() {
    let s = Server::start().await;
    let bytes = b"0123456789".to_vec();
    let digest = hash(&bytes);
    let device = s.store.authenticate(&s.a.library_id, &s.a.token).unwrap();
    s.store.put_object(&device, &digest, &bytes).unwrap();
    assert!(!s
        ._dir
        .path()
        .join("objects")
        .join(&digest[..2])
        .join(&digest)
        .exists());
    let url = format!("{}/objects/{digest}", s.base);
    let whole = s.auth(s.client.get(&url), &s.b).send().await.unwrap();
    assert_eq!(whole.status(), StatusCode::OK);
    assert_eq!(whole.headers()["etag"], format!("\"{digest}\""));
    assert_eq!(whole.headers()["accept-ranges"], "bytes");
    assert_eq!(whole.bytes().await.unwrap().as_ref(), bytes);
    for (range, expected) in [
        ("bytes=2-5", b"2345".as_slice()),
        ("bytes=-3", b"789"),
        ("bytes=8-", b"89"),
    ] {
        let response = s
            .auth(s.client.get(&url), &s.b)
            .header("range", range)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.bytes().await.unwrap().as_ref(), expected);
    }
    let refused = s
        .auth(s.client.get(&url), &s.b)
        .header("range", "bytes=30-40")
        .send()
        .await
        .unwrap();
    assert_eq!(refused.status(), StatusCode::RANGE_NOT_SATISFIABLE);
    assert_eq!(refused.headers()["content-range"], "bytes */10");
    // Serving an inline body never writes it out first.
    assert_eq!(
        std::fs::read_dir(s._dir.path().join("staging"))
            .unwrap()
            .count(),
        0
    );
}

fn text(len: usize) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(len);
    let mut line = 0u64;
    while bytes.len() < len {
        bytes.extend_from_slice(
            format!("synthetic line {line} of a text-heavy object\n").as_bytes(),
        );
        line += 1;
    }
    bytes.truncate(len);
    bytes
}
fn noise(len: usize) -> Vec<u8> {
    let mut state = 0x2545_f491_4f6c_dd1du64;
    (0..len)
        .map(|_| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            state as u8
        })
        .collect()
}
fn encoded(raw: &[u8]) -> Vec<u8> {
    body::encode(raw)
        .unwrap()
        .expect("synthetic text must compress")
}
fn marker(response: &reqwest::Response) -> Option<&str> {
    response
        .headers()
        .get(body::ENCODING_HEADER)
        .map(|value| value.to_str().unwrap())
}
async fn error_code(response: reqwest::Response) -> String {
    response.json::<serde_json::Value>().await.unwrap()["error"]
        .as_str()
        .unwrap()
        .to_owned()
}

#[tokio::test]
async fn encoded_request_bodies_are_decoded_under_the_raw_limit_of_their_path() {
    let s = Server::start().await;
    let object = text(300 * 1024);
    let response = s
        .auth(s.client.post(format!("{}/uploads/frames", s.base)), &s.a)
        .header(body::ENCODING_HEADER, body::ZSTD)
        .body(encoded(&full_frames(&[&object])))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    assert!(!s.download_full(&s.b, &object).await);

    let missing = serde_json::to_vec(
        &serde_json::json!([{"hash":hash(&object),"size":object.len().to_string()}]),
    )
    .unwrap();
    let mut trailing = encoded(&text(4096));
    trailing.push(0);
    for (values, payload) in [
        (vec![""], missing.clone()),
        (vec!["gzip"], missing.clone()),
        (vec!["zstd", "zstd"], encoded(&text(4096))),
        (vec!["zstd"], missing.clone()),
        (vec!["zstd"], trailing),
    ] {
        let mut request = s.auth(s.client.post(format!("{}/objects/missing", s.base)), &s.a);
        for value in &values {
            request = request.header(body::ENCODING_HEADER, *value);
        }
        let response = request.body(payload).send().await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{values:?}");
        assert_eq!(error_code(response).await, "invalid-body-encoding");
    }
    let response = s
        .auth(s.client.post(format!("{}/objects/missing", s.base)), &s.a)
        .header("content-encoding", "zstd")
        .body(encoded(&missing.repeat(64)))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);

    // Metadata decodes to at most 1 MiB.
    let response = s
        .auth(s.client.post(format!("{}/push", s.base)), &s.a)
        .header(body::ENCODING_HEADER, body::ZSTD)
        .body(encoded(&text(2 * 1024 * 1024)))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error_code(response).await, "body-too-large");

    // A chunk decodes to at most one chunk, tighter than the 8 MiB preflight.
    let large = text(2 * 1024 * 1024);
    let chunk = risunest_sync_server::store::UPLOAD_CHUNK_BYTES as usize;
    let upload = s
        .auth(s.client.post(format!("{}/uploads", s.base)), &s.a)
        .json(&serde_json::json!({"hash":hash(&large),"size":large.len().to_string()}))
        .send()
        .await
        .unwrap()
        .json::<serde_json::Value>()
        .await
        .unwrap()["uploadId"]
        .as_str()
        .unwrap()
        .to_owned();
    let put = |payload: Vec<u8>, encoded: bool| {
        let mut request = s
            .auth(
                s.client
                    .put(format!("{}/uploads/{upload}/chunks/0", s.base)),
                &s.a,
            )
            .header("x-content-sha256", hash(&large[..chunk]));
        if encoded {
            request = request.header(body::ENCODING_HEADER, body::ZSTD);
        }
        request.body(payload).send()
    };
    for payload in [encoded(&large), noise(chunk + 1)] {
        let response = put(payload, true).await.unwrap();
        assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert_eq!(error_code(response).await, "body-too-large");
    }
    let response = put(encoded(&large[..chunk]), true).await.unwrap();
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn replies_are_encoded_only_for_accepting_clients_on_bounded_routes() {
    use risunest_sync_connect::media::{MediaAccess, MediaObject, MediaRequest, MediaSigner};
    let s = Server::start().await;
    let object = text(600 * 1024);
    let random = noise(300 * 1024);
    s.upload(&s.a, &object).await;
    s.upload(&s.a, &random).await;
    let digest = hash(&object);
    let send = |request: RequestBuilder, accepting: bool| {
        let request = s.auth(request, &s.b);
        if accepting {
            request.header(body::ACCEPT_HEADER, body::ZSTD).send()
        } else {
            request.send()
        }
    };

    let transfer_request = || {
        s.client
            .post(format!("{}/objects/transfer", s.base))
            .json(&serde_json::json!([{"target":digest,"bases":[]}]))
    };
    let raw = send(transfer_request(), false).await.unwrap();
    assert_eq!(marker(&raw), None);
    assert_eq!(raw.headers()["cache-control"], "no-store");
    let raw = raw.bytes().await.unwrap();
    let response = send(transfer_request(), true).await.unwrap();
    assert_eq!(marker(&response), Some("zstd"));
    assert_eq!(
        response.headers()["content-type"],
        "application/octet-stream"
    );
    assert_eq!(
        response.headers()["cache-control"],
        "no-store, no-transform"
    );
    let wire = response.bytes().await.unwrap();
    assert!(
        wire.len() * 4 < raw.len(),
        "{} of {}",
        wire.len(),
        raw.len()
    );
    assert_eq!(body::decode(&wire, transfer::MAX_BATCH_BYTES).unwrap(), raw);

    // JSON replies too, decoded to the same document.
    let absent = (0..200)
        .map(|index| serde_json::json!({"hash":hash(format!("absent-{index}").as_bytes()),"size":"9"}))
        .collect::<Vec<_>>();
    let missing = || {
        s.client
            .post(format!("{}/objects/missing", s.base))
            .header(body::ENCODING_HEADER, body::ZSTD)
            .body(encoded(&serde_json::to_vec(&absent).unwrap()))
    };
    let raw = send(missing(), false).await.unwrap();
    assert_eq!(marker(&raw), None);
    let raw: serde_json::Value = raw.json().await.unwrap();
    assert_eq!(raw["missing"].as_array().unwrap().len(), 200);
    let response = send(missing(), true).await.unwrap();
    assert_eq!(marker(&response), Some("zstd"));
    let wire = response.bytes().await.unwrap();
    let decoded = body::decode(&wire, risunest_sync_wire::MAX_METADATA_BYTES).unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&decoded).unwrap(),
        raw
    );
    let short = send(s.client.get(format!("{}/session", s.base)), true)
        .await
        .unwrap();
    assert_eq!(short.status(), StatusCode::OK);
    assert_eq!(marker(&short), None);

    // Parts carry their raw position in a protocol header.
    for accepting in [true, false] {
        let response = send(
            s.client.get(format!(
                "{}/objects/{digest}/part?offset=4096&length=65536",
                s.base
            )),
            accepting,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()["x-risu-object-range"],
            format!("4096-69631/{}", object.len()).as_str()
        );
        assert!(response.headers().get("content-range").is_none());
        assert_eq!(marker(&response), accepting.then_some("zstd"));
        let encoded = marker(&response).is_some();
        let wire = response.bytes().await.unwrap();
        let part = if encoded {
            body::decode(&wire, 65536).unwrap()
        } else {
            wire.to_vec()
        };
        assert_eq!(part, &object[4096..69632]);
    }
    let response = send(
        s.client.get(format!(
            "{}/objects/{}/part?offset=0&length=65536",
            s.base,
            hash(&random)
        )),
        true,
    )
    .await
    .unwrap();
    assert_eq!(marker(&response), None);
    assert_eq!(response.bytes().await.unwrap(), &random[..65536]);
    for (target, query) in [
        (digest.clone(), "offset=0&length=0".to_owned()),
        (
            digest.clone(),
            format!("offset=0&length={}", 1024 * 1024 + 1),
        ),
        (
            digest.clone(),
            format!("offset={}&length=11", object.len() - 10),
        ),
        (digest.clone(), format!("offset={}&length=1", u64::MAX)),
    ] {
        let response = send(
            s.client
                .get(format!("{}/objects/{target}/part?{query}", s.base)),
            true,
        )
        .await
        .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{query}");
        assert_eq!(error_code(response).await, "invalid-object-range");
    }
    let response = send(
        s.client.get(format!(
            "{}/objects/{}/part?offset=0&length=1",
            s.base,
            hash(b"absent")
        )),
        true,
    )
    .await
    .unwrap();
    assert_eq!(response.status(), StatusCode::NOT_FOUND);

    // Streamed object reads stay raw HTTP, ranges included.
    let whole = send(s.client.get(format!("{}/objects/{digest}", s.base)), true)
        .await
        .unwrap();
    assert_eq!(marker(&whole), None);
    assert_eq!(whole.bytes().await.unwrap(), object);
    let range = send(
        s.client
            .get(format!("{}/objects/{digest}", s.base))
            .header("range", "bytes=0-99"),
        true,
    )
    .await
    .unwrap();
    assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
    assert_eq!(
        range.headers()["content-range"],
        format!("bytes 0-99/{}", object.len()).as_str()
    );
    assert_eq!(marker(&range), None);
    assert_eq!(range.bytes().await.unwrap(), &object[..100]);

    let head = s.head(&s.a).await;
    let media = MediaObject {
        hash: digest.clone(),
        size: (object.len() as u64).into(),
        mime: "image/custom".into(),
    };
    let refresh = MediaSigner::new(&[3; 32])
        .unwrap()
        .refresh_url("http://127.0.0.1:12345", &media)
        .unwrap();
    let grants: Vec<MediaAccess> = s
        .auth(s.client.post(format!("{}/media/access", s.base)), &s.a)
        .json(&serde_json::json!({"epoch":head.epoch,"requests":[MediaRequest {object:media,refresh_url:refresh}]}))
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .json()
        .await
        .unwrap();
    let response = s
        .client
        .get(format!("{}/media/{}", s.base, grants[0].token))
        .header(body::ACCEPT_HEADER, body::ZSTD)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(marker(&response), None);
    assert_eq!(response.bytes().await.unwrap(), object);
}

#[tokio::test]
async fn the_format_gate_admits_clients_by_the_level_they_declare() {
    let server = Server::start().await;
    // Status, error code, then the library and server levels the reply names.
    let send = |request: RequestBuilder| async move {
        let response = request.send().await.unwrap();
        let level = |name: &str| {
            response
                .headers()
                .get(name)
                .map(|value| value.to_str().unwrap().to_owned())
        };
        let levels = (
            level(library_format::HEADER),
            level(library_format::MAX_HEADER),
        );
        let status = response.status();
        let body: serde_json::Value = response.json().await.unwrap_or_default();
        (status, body["error"].as_str().map(str::to_owned), levels)
    };
    let get = |path: &str, declared: Option<&str>| {
        let request = server.auth(
            server.client.get(format!("{}{path}", server.base)),
            &server.a,
        );
        match declared {
            Some(declared) => request.header(library_format::HEADER, declared),
            None => request,
        }
    };
    let at = |level: &str| (Some(level.to_owned()), Some("3".to_owned()));
    let (status, _, levels) = send(server.client.get(format!("{}/session", server.base))).await;
    assert_eq!((status, levels), (StatusCode::UNAUTHORIZED, (None, None)));
    assert_eq!(
        send(get("/session", None)).await,
        (StatusCode::OK, None, at("1"))
    );
    assert_eq!(
        send(get("/session", Some("x"))).await,
        (
            StatusCode::BAD_REQUEST,
            Some("invalid-library-format".into()),
            at("1")
        )
    );

    let switch = request(
        &server.store,
        WRITER_A,
        "switch",
        vec![common::unit(
            &["library-format"],
            WRITER_A,
            1,
            library_format::value(2).unwrap(),
        )],
    );
    let push = |push: &PushRequest, precondition: Option<&str>| {
        let request = server
            .auth(
                server.client.post(format!("{}/push", server.base)),
                &server.a,
            )
            .header(library_format::HEADER, "2")
            .json(push);
        match precondition {
            Some(value) => request.header(library_format::PRECONDITION_HEADER, value),
            None => request,
        }
    };
    let content = request(
        &server.store,
        WRITER_B,
        "content",
        vec![inline("key", WRITER_B, 1, "value")],
    );
    assert_eq!(server.push(&server.b, &content).await.0, StatusCode::OK);
    assert_eq!(
        send(push(&switch, Some("full"))).await,
        (
            StatusCode::BAD_REQUEST,
            Some("invalid-precondition".into()),
            at("1")
        )
    );
    assert_eq!(
        send(push(&switch, Some(library_format::EMPTY_LIBRARY))).await,
        (
            StatusCode::CONFLICT,
            Some("library-not-empty".into()),
            at("1")
        )
    );
    let mut switch = switch;
    switch.operation_id = "user-switch".into();
    assert_eq!(
        send(push(&switch, None)).await,
        (StatusCode::OK, None, at("2"))
    );

    for path in ["/session", "/changes?after=0", "/head"] {
        assert_eq!(
            send(get(path, None)).await,
            (
                StatusCode::CONFLICT,
                Some("server-incompatible".into()),
                at("2")
            ),
            "{path}"
        );
        assert_eq!(
            send(get(path, Some("1"))).await,
            (
                StatusCode::CONFLICT,
                Some("app-update-required".into()),
                at("2")
            ),
            "{path}"
        );
    }
    assert_eq!(
        send(get("/session", Some("2"))).await,
        (StatusCode::OK, None, at("2"))
    );
    assert_eq!(
        send(get("/session", Some("3"))).await,
        (StatusCode::OK, None, at("2"))
    );
}
