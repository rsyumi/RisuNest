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

Automatic backup is off by default. Open **백업** in the manager to choose a folder, change the schedule, run a backup or restore a snapshot. The initial schedule runs every 24 hours and keeps seven backups with no size limit. An overdue backup starts about five minutes after the server starts. Failed runs retry after about an hour. **지금 백업** requires a running server and also works with the schedule off. An unchanged library skips the run.

The manager CLI accepts the following commands. Use `--data-dir PATH` for a custom server location.

```text
backup status
backup list
backup now
backup settings --enabled true --interval-hours 24 --max-count 7 --max-size-gib none
backup settings --folder ABSOLUTE_PATH
backup settings --default-folder
backup delete SET SNAPSHOT
backup restore PATH --yes
```

For the raw server use `backup status`, `backup now` and `backup configure` with the same settings options. Select an interval of 1 to 720 whole hours. Set a count of 1 to 1000, a size in GiB, or both. Clear one limit with `none`. Saving a lower limit or completing a new backup can delete the oldest backups immediately, including manual backups. Past the size limit, unreadable backups are deleted before older ones. The newest backup stays even if it exceeds the limit. Each library has its own limits.

By default the backup folder is beside the physical data folder. Its name is RisuNestSyncBackups on Windows, RisuNest Sync Backups on macOS and risunest-sync-backups on Linux. Use an absolute path without links, outside the data folder and its ancestors. Network shares are supported. Changing the folder leaves existing backups in place. Protect access to backups as you would the server data.

Each snapshot contains a database and a completion marker. Images and other large files are shared within the library's set. To move backups, copy the entire set including its objects folder. To restore one snapshot, select its directory under `snapshots` or a standalone v1 backup directory. Older servers can restore only v1 backups.

**Restoring replaces the server library with the selected point in time and revokes every device.** Save any newer changes separately first. Register all devices again. On reconnection, confirm replacement of the device library with the restored server data. Changes after the backup will be lost. The manager stops a running server and restarts it after the restore. An in-place restore keeps connection, listener, update and backup settings. Restoring another library also changes the server library ID.

For standalone v1 backup or either raw restore command, stop the daemon first. Standalone backup and restore to a new location require new absolute destination directories. Use `--replace` only to replace the current library.

```powershell
./risunest-sync-server.exe backup --data-dir $data --backup-dir E:/backups/standalone
./risunest-sync-server.exe restore --backup-dir E:/backups/standalone --data-dir E:/restored/risunest-sync
./risunest-sync-server.exe restore --backup-dir $snapshot --data-dir $data --replace
```

Uninstall keeps backups by default. **백업 삭제** or `uninstall --delete-backups` removes all marked sets in the current and default folders, including those of other libraries. Move unrelated files out of a set before removing it. Backups in previously selected folders stay there.

Devices identify a library by its library ID and epoch, not by the address in the registration, so a device that reaches the same server under a new address or tunnel host keeps its unsent changes and receive position. Running a second server from a copy of a data directory is not supported: both copies share one library ID and epoch, and devices treat them as the same library. To run another server, `init` a new data directory.

If clients stop with an integrity error because the server library holds two different changes under the same identity, the app cannot repair the library in place. Restore a backup taken before the problem, or start over with a new library: stop the daemon, run `init` with a new absolute data directory and [register each device](#registration-and-remote-access) there. Connect the most up-to-date device first; the others replace their own library with the one it publishes.

The private `connection-state` file is operational configuration and is not part of a library backup. For a restore to a new directory, preserve it separately under the same daemon OS account to retain the registry identity.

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
