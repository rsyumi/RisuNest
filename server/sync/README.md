# RisuNest Sync

RisuNest Sync is a standalone daemon for synchronizing a RisuNest library between devices. It runs without Tauri, a WebView, Node.js, providers, or plugins.

Use synthetic data while developing or validating the server.

## Choose a distribution

- The managed distribution includes the daemon, management app, updater, and `cloudflared`.
- The raw distribution contains only `risunest-sync-server` and is intended for manual administration.

The managed distribution is recommended for normal use. Its GUI or TUI configures devices, startup, connections, and updates without editing the server database directly.

## Raw daemon quick start

These examples connect RisuNest on the same computer as the server. For another device, see [Registration and remote access](#registration-and-remote-access) before issuing a registration link.

Choose a new absolute data directory. The daemon refuses an existing incompatible store. The data directory may be a junction or symbolic link to a local folder, and the daemon then stores its data in that folder. It refuses a link whose target is missing, is not a folder, or is on a network location, and any link inside the store.

### Windows

```powershell
$data = Join-Path $env:LOCALAPPDATA 'RisuNestSyncData'
./risunest-sync-server.exe init --data-dir $data
./risunest-sync-server.exe connection configure --data-dir $data --endpoint http://127.0.0.1:14319
./risunest-sync-server.exe device add --data-dir $data
./risunest-sync-server.exe serve --data-dir $data
```

### Linux

```sh
data="${XDG_DATA_HOME:-$HOME/.local/share}/risunest-sync"
./risunest-sync-server init --data-dir "$data"
./risunest-sync-server connection configure --data-dir "$data" --endpoint http://127.0.0.1:14319
./risunest-sync-server device add --data-dir "$data"
./risunest-sync-server serve --data-dir "$data"
```

### macOS

```sh
data="$HOME/Library/Application Support/RisuNest Sync"
./risunest-sync-server init --data-dir "$data"
./risunest-sync-server connection configure --data-dir "$data" --endpoint http://127.0.0.1:14319
./risunest-sync-server device add --data-dir "$data"
./risunest-sync-server serve --data-dir "$data"
```

`device add` prints a private registration link once. With the daemon running, paste the whole link into the registration code field in RisuNest's server synchronization settings. Issue a separate link for each device.

If you skip `connection configure`, `device add` prints credentials in JSON. The app accepts registration links only. With the daemon stopped, revoke the unused credential with `device revoke ID` using the JSON's `deviceId`, configure the address and run `device add` again.

Run `risunest-sync-server --help` for CLI usage.

## Registration and remote access

After initialization, stop the daemon if it is running. Configure an HTTP or HTTPS address that the device can reach. Replace `https://sync.example` with your server's address. The optional `--qr` flag also displays the link as a QR code.

```powershell
./risunest-sync-server.exe connection configure --data-dir $data --endpoint https://sync.example
./risunest-sync-server.exe device add --data-dir $data --qr
./risunest-sync-server.exe serve --data-dir $data
```

Add `--registry https://registry.example` when the address should be discovered through an endpoint registry. The registry receives only an encrypted address, never the device token or decryption key.

For direct LAN access, set the listener with `network configure --listen IP:PORT` and the same `--data-dir`. Use the server's LAN IP or `0.0.0.0` for the listener and a reachable address such as `http://192.168.0.10:14319` for the fixed endpoint. Listener changes apply on the next server start. HTTP endpoints also work with registry discovery. HTTP sends credentials and library data in clear text. Use HTTPS for connections over untrusted networks.

For a daemon-owned Quick Tunnel, use `--cloudflared ABSOLUTE_EXECUTABLE` instead of `--endpoint` and include `--registry`. Quick Tunnel registration requires a registry because the address can change on restart. For the first registration, run `serve` to let the tunnel connect, stop the daemon, and check that `connection status` shows an endpoint. Then run `device add` and restart `serve` before connecting the app. For stable remote access, prefer a named Tunnel or another trusted HTTPS reverse proxy.

The `--https-proxy` option acknowledges an existing HTTPS proxy configuration. It does not install a proxy or add TLS to a public HTTP listener.

Treat the complete registration URI or QR code as a reusable device credential. Revoke the device if the credential is lost or exposed.

## Administration

Stop the daemon before running commands that modify its store, including:

```text
status
device add
device revoke ID
connection configure
connection repost
maintain
backup
restore
restore-epoch
```

The daemon uses an exclusive owner lock. A second daemon or administrative process fails rather than replacing live data.

Run `maintain` to collect history and objects that are no longer retained by active devices. Offline devices remain active until explicitly revoked. A revoked device leaves the device list once maintenance finds nothing it still holds; the daemon runs maintenance every 15 minutes.

## Backup and restore

Stop the daemon and use new absolute destination paths:

```powershell
./risunest-sync-server.exe backup --data-dir $data --backup-dir E:/backups/risunest-sync
./risunest-sync-server.exe restore --backup-dir E:/backups/risunest-sync --data-dir E:/restored/risunest-sync
```

Backup verifies registered objects and writes `backup.json` only after completion. A directory without that completion marker is not a valid backup.

Restore is a last resort for when the server data is lost and no device still holds the library. When the devices are intact, start over with a new, empty library instead: stop the daemon, run `init` with a new absolute data directory, which creates a new library, and add a registration for each device there (see [Registration and remote access](#registration-and-remote-access)). Connect the most up-to-date device first; it publishes its library to the empty server. Then connect the other devices; each one replaces its own library with the server library.

Restore verifies the backup, creates a new server epoch, and revokes every registered device. Register each device again. A device that was connected to the restored library reports that the server was restored and, after confirmation, connects as a new device, which replaces its library with the restored server state, so changes a device made after the backup was taken are lost unless saved separately before reconnecting.

Devices identify a library by its library ID and epoch, not by the address in the registration, so a device that reaches the same server under a new address or tunnel host keeps its unsent changes and receive position. Running a second server from a copy of a data directory is not supported: both copies share one library ID and epoch, and devices treat them as the same library. To run another server, `init` a new data directory.

If clients stop with an integrity error because the server library holds two different changes under the same identity, the app cannot repair the library in place. Connect the devices to a new, empty library as described above, or restore a backup taken before the problem.

The private `connection-state` file is operational configuration and is not part of a library backup. Preserve it separately under the same daemon OS account when restoring the same registry identity.

## Updates

Managed installations support automatic, notification-only, and disabled update policies through the management app.

The raw daemon provides a read-only check:

```powershell
./risunest-sync-server.exe update check
```

It verifies the signed release catalog and reports the matching raw package. It does not download or install anything.

## Build and verify from source

Use the repository's shared Cargo target directory:

```powershell
$env:CARGO_TARGET_DIR = (Resolve-Path 'src-tauri/target').Path
cargo test --manifest-path crates/sync-wire/Cargo.toml --locked
cargo test --manifest-path server/sync/Cargo.toml --locked
node --test crates/sync-wire/tests/golden.test.mjs
cargo clippy --manifest-path server/sync/Cargo.toml --locked --all-targets -- -D warnings
```
