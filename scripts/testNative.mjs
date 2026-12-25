import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const protocolManifests = [
  'crates/network-log/Cargo.toml',
  'crates/sync-wire/Cargo.toml',
  'crates/sync-connect/Cargo.toml',
  'crates/external-storage-format/Cargo.toml',
  'crates/release-update/Cargo.toml',
  'crates/small-object-store/Cargo.toml',
  'crates/data-location/Cargo.toml',
]
export const hostManifests = [
  'src-tauri/Cargo.toml',
  'crates/jpegli-encoder/Cargo.toml',
  'server/sync/Cargo.toml',
  'server/manager/Cargo.toml',
  'server/manager/gui/src-tauri/Cargo.toml',
]

export const harnessManifests = [
  'crates/cbs-experimental/Cargo.toml',
  'benchmarks/rust-cbs/native/Cargo.toml',
]

export const packageCrateTests = [
  {
    manifest: 'crates/tauri-plugin-window-state/Cargo.toml',
    runnerManifest: 'src-tauri/Cargo.toml',
    package: 'tauri-plugin-window-state',
    platforms: ['win32', 'linux', 'darwin'],
  },
  {
    manifest: 'crates/wry/Cargo.toml',
    runnerManifest: 'crates/wry/Cargo.toml',
    package: 'wry',
    platforms: ['win32', 'linux', 'darwin'],
  },
  {
    manifest: 'crates/tauri-plugin-http/Cargo.toml',
    runnerManifest: 'src-tauri/Cargo.toml',
    package: 'tauri-plugin-http',
    platforms: ['win32', 'linux', 'darwin'],
  },
  {
    manifest: 'crates/tauri-plugin-updater/Cargo.toml',
    runnerManifest: 'src-tauri/Cargo.toml',
    package: 'tauri-plugin-updater',
    platforms: ['win32', 'linux', 'darwin'],
  },
]

export const embeddedCrateTests = [
  {
    manifest: 'crates/tauri-plugin-ios-native/Cargo.toml',
    runnerManifest: 'src-tauri/Cargo.toml',
    integrationTarget: 'ios_native_contracts',
    source: 'crates/tauri-plugin-ios-native/src/lib.rs',
    platforms: ['win32', 'linux', 'darwin'],
  },
]

// Std-only modules whose tests sit behind a target their package runner never builds on a host.
export const standaloneRustTests = [
  {
    source: 'crates/wry/src/android/response_bodies.rs',
    name: 'wry_android_response_bodies',
    edition: '2021',
  },
]

export function standaloneRustCommands(directory, platform = process.platform) {
  return standaloneRustTests.flatMap(entry => {
    const binary = join(directory, `${entry.name}${platform === 'win32' ? '.exe' : ''}`)
    return [
      ['rustc', '--edition', entry.edition, '--test', entry.source, '-o', binary],
      [binary],
    ]
  })
}

export function sharedCargoTarget(commonGitDirectory, configuredTarget, root) {
  const common = resolve(root, commonGitDirectory.trim())
  if (basename(common) !== '.git') throw new Error('Cannot locate the main checkout shared Cargo target')
  const target = join(dirname(common), 'src-tauri', 'target')
  if (configuredTarget && resolve(root, configuredTarget) !== target) {
    throw new Error(`CARGO_TARGET_DIR must use the main checkout cache: ${target}`)
  }
  return target
}

// The app crate under test compiles unoptimized; its dependencies keep the release optimization.
export const appTestProfile = ['--config', 'profile.release.package.risunest.opt-level=0']

export function nativeCommands(group, platform = process.platform) {
  if (!['protocol', 'host', 'harness'].includes(group)) throw new Error('Expected protocol, host or harness')
  if (group === 'harness') {
    // The Sync server's source observer serves the LWW benchmark and compiles only into test builds
    // with this feature. Its copy of small-object-store repeats that crate's own tests, so they are skipped.
    return [...harnessManifests.map(manifest => [
      'cargo', 'test', '--manifest-path', manifest, '--release', '--locked',
    ]), [
      'cargo', 'test', '--manifest-path', 'server/sync/Cargo.toml', '--release', '--locked', '--lib',
      '--features', 'source-observer', '--', '--skip', 'source_observer::small_object_store::tests',
    ]]
  }
  const commands = []
  for (const manifest of group === 'protocol' ? protocolManifests : hostManifests) {
    if (manifest === 'src-tauri/Cargo.toml' && platform === 'linux') {
      commands.push(['dbus-run-session', '--', 'bash', 'scripts/linux-native-tests.sh', '--release', ...appTestProfile])
    } else if (manifest === 'crates/network-log/Cargo.toml') {
      commands.push(['cargo', 'test', '--manifest-path', manifest, '--features', 'reqwest', '--release', '--locked'])
    } else {
      commands.push(['cargo', 'test', '--manifest-path', manifest, '--release', '--locked', ...(manifest === 'src-tauri/Cargo.toml' ? appTestProfile : [])])
    }
  }
  if (group === 'host') {
    for (const entry of packageCrateTests.filter(entry => entry.platforms.includes(platform))) {
      commands.push([
        'cargo', 'test', '--manifest-path', entry.runnerManifest,
        '--package', entry.package, '--release', '--locked', '--lib',
      ])
    }
  }
  return commands
}

export function runNative(group) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8', windowsHide: true })
  if (git.error || git.status !== 0) throw git.error ?? new Error(git.stderr)
  const env = { ...process.env, CARGO_TARGET_DIR: sharedCargoTarget(git.stdout, process.env.CARGO_TARGET_DIR, root) }
  const run = (command, args) => {
    console.log(`> ${command} ${args.join(' ')}`)
    const result = spawnSync(command, args, { cwd: root, env, stdio: 'inherit', windowsHide: true })
    if (result.error) throw result.error
    if (result.status !== 0) throw new Error(`${command} failed: ${result.signal ?? result.status}`)
  }
  for (const [command, ...args] of nativeCommands(group)) run(command, args)
  if (group !== 'host') return
  const directory = mkdtempSync(join(tmpdir(), 'risunest-standalone-rust-'))
  try {
    for (const [command, ...args] of standaloneRustCommands(directory)) run(command, args)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const usage = 'Usage: node scripts/testNative.mjs protocol|host|--harness'
  const groups = { protocol: 'protocol', host: 'host', '--harness': 'harness' }
  try {
    if (process.argv[2] === '--help') {
      console.log(`${usage}\n--harness runs only the benchmark harness tests, which stay out of the protocol and host runs and CI.\nRequires the checked-in Rust toolchain and native build dependencies. Linux host tests require dbus-run-session and gnome-keyring-daemon. Uses only the main checkout src-tauri/target; never installs toolchains or skips missing prerequisites.`)
    } else {
      if (process.argv.length !== 3 || !Object.hasOwn(groups, process.argv[2])) throw new Error(usage)
      runNative(groups[process.argv[2]])
    }
  } catch (error) {
    console.error(error)
    process.exitCode = 1
  }
}
