import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';

const compiler = process.env.NSIS_MAKENSIS ?? join(process.env.LOCALAPPDATA ?? '', 'tauri', 'NSIS', 'makensis.exe');
const skip = process.platform !== 'win32' ? 'NSIS execution requires Windows' : !existsSync(compiler) ? 'NSIS compiler is unavailable' : false;
if (process.env.RISUNEST_REQUIRE_NSIS === '1' && skip) throw new Error(skip);
const quote = value => value.replaceAll('$', '$$').replaceAll('"', '$\\"');
// NSIS sources below write #{...} for NSIS defines so that ${...} stays JavaScript.
const nsis = source => '﻿' + source.replaceAll('#{', '${');
const languages = String.raw`LoadLanguageFile "#{NSISDIR}\Contrib\Language files\English.nlf"
LoadLanguageFile "#{NSISDIR}\Contrib\Language files\Korean.nlf"`;

function compile(root, name, source) {
  const script = join(root, `${name}.nsi`);
  writeFileSync(script, nsis(source));
  const result = spawnSync(compiler, ['/V2', script], { encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
  return join(root, `${name}.exe`);
}

function rustConstant(file, name, type, pattern) {
  const value = readFileSync(resolve(file), 'utf8').match(new RegExp(`const ${name}: ${type} = ${pattern};`))?.[1];
  assert.ok(value, `${file}: ${name}`);
  return value;
}
const rustString = (file, name) => rustConstant(file, name, '&str', '"([^"]+)"');
const rustLimit = (file, name) => Number(rustConstant(file, name, 'usize', '(\\d+)'));

// The exit codes of the product commands, with each refusal under its name.
function rustCodes() {
  const source = readFileSync(resolve('crates/data-location/src/lib.rs'), 'utf8');
  const codes = Object.fromEntries([...source.matchAll(/pub const (\w+): i32 = (\d+);/g)].map(([, name, value]) => [name, Number(value)]));
  const refusals = source.match(/impl Refusal \{([\s\S]*?)pub const fn code/)?.[1] ?? '';
  codes.refusal = Object.fromEntries([...refusals.matchAll(/Self::(\w+) => (\d+),/g)].map(([, name, value]) => [name, Number(value)]));
  assert.equal(Object.keys(codes.refusal).length, 10);
  return codes;
}

// What the hooks and the product commands must agree on, read from the products.
const appCommands = 'src-tauri/src/data_location.rs';
const managerCommands = 'server/manager/src/data_location.rs';
const contract = {
  input: rustString('crates/data-location/src/lib.rs', 'INPUT_VARIABLE'),
  install: rustString('crates/data-location/src/lib.rs', 'INSTALL_DIR_VARIABLE'),
  anchor: rustString('crates/data-location/src/lib.rs', 'ANCHOR_VARIABLE'),
  check: [rustString(appCommands, 'CHECK'), `installer ${rustString(managerCommands, 'CHECK')}`],
  link: [rustString(appCommands, 'LINK'), `installer ${rustString(managerCommands, 'LINK')}`],
  appLimit: rustLimit(appCommands, 'DATA_LOCATION_LIMIT'),
  syncLimit: rustLimit(managerCommands, 'DATA_LOCATION_LIMIT'),
};
const exit = rustCodes();

// Both language variants of a message, with its defines and variables filled in.
// The installer picks the language, so a message matches either variant.
const strings = {};
for (const [, key, language, value] of readFileSync(resolve('src-tauri/windows-data-location.nsh'), 'utf8').matchAll(/^LangString (\w+) (1033|1042) "(.*)"\r?$/gm)) {
  (strings[key] ??= {})[language] = value;
}
function messages(key, values = {}) {
  assert.ok(strings[key], key);
  return Object.values(strings[key]).map(value => value.replaceAll('$\\r$\\n', '\r\n')
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (_, define, variable) => String(values[define ?? variable])));
}

function removeRoot(root) {
  assert.equal(dirname(root), resolve(tmpdir()));
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
}

test('installer hooks use the data folder names of the products they install', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'risunest-nsis-data-names-'));
  try {
    const appLeaf = rustString('src-tauri/src/app_paths.rs', 'WINDOWS_DATA_LEAF');
    const agentSuffix = rustString('src-tauri/src/app_paths.rs', 'AGENT_SUFFIX');
    const syncLeaf = rustString('server/manager/src/platform/paths.rs', 'WINDOWS_DATA_LEAF');
    const agentConfig = JSON.parse(readFileSync(resolve('src-tauri/tauri.agent.conf.json'), 'utf8'));
    const agentHook = resolve('src-tauri', agentConfig.bundle.windows.nsis.installerHooks);
    for (const [name, hook, leaf, limit] of [
      ['app', resolve('src-tauri/windows.nsh'), appLeaf, contract.appLimit],
      ['agent', agentHook, `${appLeaf}${agentSuffix}`, contract.appLimit],
      ['sync', resolve('server/manager/install/windows.nsh'), syncLeaf, contract.syncLimit],
    ]) {
      const output = join(root, name);
      compile(root, name, String.raw`Unicode true
OutFile "${quote(join(root, `${name}.exe`))}"
!include LogicLib.nsh
!include FileFunc.nsh
${languages}
Var UpdateMode
Var DeleteAppDataCheckboxState
!include "${quote(hook)}"
!appendfile "${quote(output)}" "#{DATA_LOCATION_LEAF}|#{DATA_LOCATION_LIMIT}"
Section
SectionEnd
`);
      assert.equal(readFileSync(output, 'utf8'), `${leaf}|${limit}`, name);
    }
  } finally { removeRoot(root); }
});

// A product command stand-in: records how it was called and exits with the next
// code queued for its mode.
const stubSource = root => String.raw`Unicode true
RequestExecutionLevel user
SilentInstall silent
OutFile "${quote(join(root, 'stub.exe'))}"
!include LogicLib.nsh
!include FileFunc.nsh
Function .onInit
  ReadEnvStr $0 RISUNEST_NSIS_FIXTURE
  ReadEnvStr $1 ${contract.input}
  ReadEnvStr $2 ${contract.install}
  ReadEnvStr $R0 ${contract.anchor}
  #{GetParameters} $3
  StrCpy $5 "other"
  #{If} $3 == "${contract.check[0]}"
  #{OrIf} $3 == "${contract.check[1]}"
    StrCpy $5 "check"
  #{EndIf}
  #{If} $3 == "${contract.link[0]}"
  #{OrIf} $3 == "${contract.link[1]}"
    StrCpy $5 "link"
  #{EndIf}
  FileOpen $4 "$0\calls" a
  FileSeek $4 0 END
  FileWriteUTF16LE $4 "$5|$1|$2|$EXEDIR|$R0#{U+1E}"
  FileClose $4
  StrCpy $6 0
  #{If} #{FileExists} "$0\$5-codes"
    FileOpen $4 "$0\$5-codes" r
    FileRead $4 $7
    FileClose $4
    StrCpy $8 0
    #{Do}
      StrCpy $9 $7 1 $8
      #{IfThen} $9 == "" #{|} #{Break} #{|}
      #{IfThen} $9 == " " #{|} #{Break} #{|}
      IntOp $8 $8 + 1
    #{Loop}
    StrCpy $6 $7 $8
    IntOp $8 $8 + 1
    StrCpy $7 $7 "" $8
    FileOpen $4 "$0\$5-codes" w
    FileWrite $4 $7
    FileClose $4
  #{EndIf}
  #{If} $5 == "link"
  #{AndIf} #{FileExists} "$0\link-touch"
    FileOpen $4 "$0\link-touch" r
    FileReadUTF16LE $4 $7
    FileClose $4
    CreateDirectory $7
    FileOpen $4 "$7\stray" w
    FileClose $4
  #{EndIf}
  #{IfThen} $6 == "" #{|} StrCpy $6 0 #{|}
  SetErrorLevel $6
  Quit
FunctionEnd
Section
SectionEnd
`;

// Messages and the retry question are recorded instead of shown, and the
// window stays off screen.
function fixtureLocationSource(root) {
  return readFileSync(resolve('src-tauri/windows-data-location.nsh'), 'utf8')
    .replace(/MessageBox MB_OK\|MB_ICON\w+ "([^"\r\n]+)"/g, '!insertmacro FixtureRecord "message|$1"');
}

// The template's unattended restart, recording the launch instead.
function templateRestart() {
  const source = readFileSync(resolve('src-tauri/windows-installer.nsi'), 'utf8').match(/^Function \.onInstSuccess\r?\n[\s\S]*?^FunctionEnd/m)?.[0];
  assert.ok(source?.includes('nsis_tauri_utils::RunAsUser'), 'the template restarts the app from .onInstSuccess');
  return source.replace(/nsis_tauri_utils::RunAsUser [^\r\n]+/, '!insertmacro FixtureRecord "run|$R0"');
}

const fixtureCommon = (root, product, hooks, section) => String.raw`Unicode true
RequestExecutionLevel user
AutoCloseWindow true
OutFile "${quote(join(root, `${product}.exe`))}"
InstallDir "${quote(join(root, 'unused'))}"
!include MUI2.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!define MUI_CUSTOMFUNCTION_GUIINIT KeepFixtureOffScreen
!define MAINBINARYNAME "SyntheticRisuNest"
!define MAINBINARYSRCPATH "${quote(join(root, 'stub.exe'))}"
!define PRODUCTNAME "Synthetic"
!define BUNDLEID "synthetic.risunest.data-location"
!define DATA_LOCATION_ROOT "${quote(join(root, 'local'))}"
Var PassiveMode
Var UpdateMode
Var NoShortcutMode
Var WixMode
Var ExistingLocationUnavailable
Var DeleteAppDataCheckboxState
Var FixtureFile
Var FixtureAnswers
Var FixtureAsked
!macro FixtureRecord text
  ReadEnvStr $FixtureFile RISUNEST_NSIS_FIXTURE
  FileOpen $FixtureFile "$FixtureFile\calls" a
  FileSeek $FixtureFile 0 END
  FileWriteUTF16LE $FixtureFile "${'$'}{text}#{U+1E}"
  FileClose $FixtureFile
!macroend
!macro DataLocationAskRetry
  !insertmacro FixtureRecord "ask|$(DataLocationRetry)|$(DataLocationRetryDetail)|$(DataLocationRetryButton)|$(DataLocationUseDefault)"
  StrCpy $0 $FixtureAnswers 1 $FixtureAsked
  IntOp $FixtureAsked $FixtureAsked + 1
  #{If} $0 == "R"
    StrCpy $0 1
  #{ElseIf} $0 == "D"
    StrCpy $0 0
  #{Else}
    StrCpy $0 2
  #{EndIf}
!macroend
!macro CheckIfAppIsRunning executable product
!macroend
${hooks}
!include "${quote(join(root, 'location.nsh'))}"
${section}
${templateRestart()}
Function InitializationFailure
  !insertmacro FixtureRecord "failure|$InstallFailureMessage"
  SetErrorLevel 1
  Quit
FunctionEnd
Function KeepFixtureOffScreen
  System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i -20) i .r0'
  IntOp $0 $0 | 0x08080080
  System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -20, i r0)'
  System::Call 'user32::SetLayeredWindowAttributes(p $HWNDPARENT, i 0, i 0, i 2)'
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i -32000, i -32000, i 0, i 0, i 0x15)'
FunctionEnd
Function FixtureDirectoryPre
  #{IfThen} $PassiveMode = 1 #{|} Abort #{|}
FunctionEnd
!define MUI_PAGE_CUSTOMFUNCTION_PRE FixtureDirectoryPre
!define MUI_PAGE_CUSTOMFUNCTION_SHOW DataLocationDirectoryShow
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE DataLocationDirectoryLeave
!insertmacro MUI_PAGE_DIRECTORY
Page custom DataLocationPage DataLocationPageLeave
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "Korean"
Function .onInit
  StrCpy $LANGUAGE 1033
  ReadEnvStr $FixtureAnswers RISUNEST_NSIS_FIXTURE_ANSWERS
  StrCpy $FixtureAsked 0
  #{GetOptions} $CMDLINE "/P" $PassiveMode
  #{IfNot} #{Errors}
    StrCpy $PassiveMode 1
  #{EndIf}
  #{GetOptions} $CMDLINE "/NS" $NoShortcutMode
  #{IfNot} #{Errors}
    StrCpy $NoShortcutMode 1
  #{EndIf}
  #{GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  #{IfNot} #{Errors}
    StrCpy $UpdateMode 1
  #{EndIf}
  Call DataLocationParseCommandLine
  ReadEnvStr $DataLocationRegistered RISUNEST_NSIS_FIXTURE_REGISTERED
  Call DataLocationInit
  !insertmacro FixtureRecord "mode|$PassiveMode|$UpdateMode|$NoShortcutMode"
FunctionEnd
Function .onInstFailed
  !insertmacro FixtureRecord "aborted"
FunctionEnd
`;

function prepare(root) {
  mkdirSync(join(root, 'local'), { recursive: true });
  writeFileSync(join(root, 'location.nsh'), fixtureLocationSource(root));
  compile(root, 'stub', stubSource(root));
}

function runner(root, executable) {
  let count = 0;
  return (args, { codes = {}, env = {}, touch, verbatim, installDir } = {}) => {
    const fixture = join(root, `${basename(executable, '.exe')}-${++count}`);
    const install = installDir ?? join(fixture, 'install');
    mkdirSync(fixture);
    for (const [mode, queue] of Object.entries(codes)) writeFileSync(join(fixture, `${mode}-codes`), queue.join(' '));
    if (touch) writeFileSync(join(fixture, 'link-touch'), Buffer.from(touch, 'utf16le'));
    const temp = join(fixture, 'temp');
    mkdirSync(temp);
    const options = { env: { ...process.env, ...env, TEMP: temp, TMP: temp, RISUNEST_NSIS_FIXTURE: fixture }, timeout: 60000, windowsHide: true };
    const result = verbatim
      ? spawnSync(executable, [`${verbatim} /D=${install}`], { ...options, windowsVerbatimArguments: true })
      : spawnSync(executable, [...args, `/D=${install}`], options);
    const calls = existsSync(join(fixture, 'calls'))
      ? readFileSync(join(fixture, 'calls'), 'utf16le').split('\u001e').filter(Boolean).map(line => line.split('|'))
      : [];
    return { status: result.status, calls, install, fixture, error: result.error };
  };
}

const kinds = calls => calls.map(([kind]) => kind);

test('unattended RisuNest installs check /DATADIR before installing and link it after the files', { skip }, () => {
  const root = mkdtempSync(join(tmpdir(), 'risunest-nsis-data-app-'));
  try {
    prepare(root);
    const installer = compile(root, 'app', fixtureCommon(root, 'app', `!include "${quote(resolve('src-tauri/windows.nsh'))}"`, String.raw`Section
  SetOutPath "$INSTDIR"
  !insertmacro FixtureRecord "install"
  File /oname=SyntheticRisuNest.exe "#{MAINBINARYSRCPATH}"
  !insertmacro NSIS_HOOK_POSTINSTALL
  !insertmacro FixtureRecord "complete"
SectionEnd`));
    const run = runner(root, installer);
    const chosen = join(root, '선택한 폴더', 'Data 📁');
    const defaultEntry = join(root, 'local', 'RisuNestData');

    // Without the option nothing runs.
    let result = run(['/S']);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', 'complete']);

    // A valid choice is checked from the installer's own copy before anything is
    // installed and linked by the installed binary after the files are in place.
    result = run(['/S', `/DATADIR=${chosen}`]);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'complete']);
    const [check, , , link] = result.calls;
    assert.equal(check[1], chosen);
    assert.equal(check[2], result.install);
    assert.notEqual(check[3], result.install);
    assert.deepEqual(link.slice(1, 4), [chosen, result.install, result.install]);
    // The link reads the anchor its check left in the installer's own folder.
    assert.ok(check[4].startsWith(join(result.fixture, 'temp')), check[4]);
    assert.equal(link[4], check[4]);

    // The option's value never supplies the restart options read after
    // installation, and the restart still sees the real ones.
    const slashed = join(root, 'R', 'ARGS', 'Data').replaceAll('\\', '/');
    result = run(['/S', `/DATADIR=${slashed}`]);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'complete']);
    result = run(['/S', '/R', `/DATADIR=${slashed}`, '/ARGS', 'synthetic']);
    assert.deepEqual(result.calls.at(-1), ['run', 'synthetic']);
    const restart = ['/R', '/ARGS', '--profile', 'two words'];
    const dataOption = `/DATADIR=${chosen}`;
    for (const args of [restart, [dataOption, ...restart], [...restart, dataOption]]) {
      result = run(['/S', ...args]);
      assert.deepEqual(result.calls.at(-1), ['run', '--profile "two words"']);
    }
    result = run(['/S', dataOption, '/REPAIR']);
    assert.equal(result.status, 0);
    assert.ok(!kinds(result.calls).includes('run'));

    // Quoting keeps spaces and a trailing separator in the value, and the value
    // cannot switch modes.
    result = run([], { verbatim: `/S "/DATADIR=${chosen} /UPDATE /P\\\\"` });
    assert.equal(result.status, 0);
    assert.equal(result.calls[0][1], `${chosen} /UPDATE /P\\`);
    assert.deepEqual(result.calls[1], ['mode', '0', '0', '0']);

    // The default value and a same-folder link continue without linking.
    for (const code of [exit.DEFAULT, exit.ALREADY_LINKED]) {
      result = run(['/S', `/DATADIR=${defaultEntry}`], { codes: { check: [code] } });
      assert.equal(result.status, 0, `${code}`);
      assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'complete'], `${code}`);
    }

    // A rejected choice exits 1 before installation with the product's message.
    const rejected = Object.entries(exit.refusal).filter(([name]) => name !== 'Ineligible').map(([name, code]) => [code, `DataLocation${name}`]);
    for (const [code, key] of [...rejected, [exit.USAGE, 'DataLocationUnusable']]) {
      result = run(['/S', `/DATADIR=${chosen}`], { codes: { check: [code] } });
      assert.equal(result.status, 1, `${code}`);
      assert.deepEqual(kinds(result.calls), ['check', 'failure'], `${code}`);
      assert.ok(messages(key, { DATA_LOCATION_LIMIT: contract.appLimit }).includes(result.calls[1][1]), `${code}: ${result.calls[1][1]}`);
      assert.equal(existsSync(result.install), false, `${code}`);
    }

    // Malformed, empty and repeated options fail without running the product.
    for (const verbatim of [`/S /DATADIR="${chosen}`, '/S /DATADIR=', '/S /DATADIR', `/S "/DATADIR=${chosen}" "/DATADIR=${chosen}"`, '/P /DATADIR=']) {
      result = run([], { verbatim });
      assert.equal(result.status, 1, verbatim);
      assert.deepEqual(kinds(result.calls), ['failure'], verbatim);
      assert.ok(messages('DataLocationInvalidPath').includes(result.calls[0][1]), verbatim);
    }

    // /UPDATE ignores the option entirely.
    result = run(['/S', '/UPDATE', '/DATADIR=']);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', 'complete']);
    result = run(['/P', '/UPDATE', `/DATADIR=${chosen}`]);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', 'complete']);

    // A registered installation or data at the default location only accepts a
    // request the current state already satisfies.
    for (const setup of ['registered', 'data']) {
      const env = setup === 'registered' ? { RISUNEST_NSIS_FIXTURE_REGISTERED: '1' } : {};
      if (setup === 'data') { mkdirSync(defaultEntry, { recursive: true }); writeFileSync(join(defaultEntry, 'store'), 'fixture'); }
      result = run(['/S', `/DATADIR=${chosen}`], { env, codes: { check: [exit.ALREADY_LINKED] } });
      assert.equal(result.status, 0, setup);
      assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'complete'], setup);
      for (const code of [exit.CUSTOM, exit.DEFAULT]) {
        result = run(['/S', `/DATADIR=${chosen}`], { env, codes: { check: [code] } });
        assert.equal(result.status, 1, `${setup} ${code}`);
        assert.deepEqual(kinds(result.calls), ['check', 'failure'], `${setup} ${code}`);
        assert.ok(messages('DataLocationUnusable').includes(result.calls[1][1]), `${setup} ${code}`);
      }
      rmSync(defaultEntry, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }

    // An empty default directory still counts as a new installation.
    mkdirSync(defaultEntry);
    result = run(['/S', `/DATADIR=${chosen}`]);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'complete']);
    rmSync(defaultEntry, { recursive: true, maxRetries: 20, retryDelay: 100 });

    // A failure after the files, or a default entry that changed after the
    // check, completes silently at the default with exit 1, and a passive
    // install warns and continues.
    for (const code of [exit.ROLLED_BACK, exit.refusal.Ineligible]) {
      result = run(['/S', `/DATADIR=${chosen}`], { codes: { link: [code] } });
      assert.equal(result.status, 1, `${code}`);
      assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'complete'], `${code}`);
    }
    result = run(['/P', `/DATADIR=${chosen}`], { codes: { link: [exit.refusal.NotEmpty] } });
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'message', 'complete']);
    assert.ok(messages('DataLocationFallback', { DataLocationDefault: defaultEntry }).includes(result.calls[4][1]), result.calls[4][1]);

    // When the default entry cannot be shown to be untouched, installation stops.
    for (const [codes, touch] of [[[exit.UNRECOVERABLE]], [[exit.USAGE]], [[exit.ROLLED_BACK], defaultEntry]]) {
      result = run(['/S', `/DATADIR=${chosen}`], { codes: { link: codes }, touch });
      assert.equal(result.status, 1, `${codes}`);
      assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', 'aborted'], `${codes}`);
      rmSync(defaultEntry, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  } finally { removeRoot(root); }
});

// Drives the page through window messages. The fixture window stays off screen.
const driverSource = String.raw`param([int] $ProcessId, [string] $Fixture, [string] $DataTitle, [string] $DataGroup, [string] $Typed = '', [int] $Refusals = 0, [string] $Folder = '', [switch] $FolderRefusal, [switch] $Direct, [switch] $CloseFailed)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class PageDriver {
  public delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc cb, IntPtr lParam);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr hwnd, StringBuilder name, int max);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowExW(IntPtr parent, IntPtr after, string cls, string title);
  [DllImport("user32.dll")] static extern IntPtr GetDlgItem(IntPtr hwnd, int id);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr w, string l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr w, StringBuilder l);
  [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr hwnd, uint msg, IntPtr w, IntPtr l);
  static string Class(IntPtr hwnd) { var name = new StringBuilder(64); GetClassNameW(hwnd, name, 64); return name.ToString(); }
  public static IntPtr Window(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hwnd, l) => { uint owner; GetWindowThreadProcessId(hwnd, out owner); if (owner == pid && Class(hwnd) == "#32770") { found = hwnd; return false; } return true; }, IntPtr.Zero);
    return found;
  }
  // The folder page has an edit control too, so the data page is recognized by its group box.
  public static IntPtr DataEdit(IntPtr main, string group) {
    IntPtr inner = FindWindowExW(main, IntPtr.Zero, "#32770", null);
    if (inner == IntPtr.Zero) return IntPtr.Zero;
    bool found = false;
    EnumChildWindows(inner, (hwnd, l) => { if (Class(hwnd) == "Button" && Text(hwnd) == group) found = true; return !found; }, IntPtr.Zero);
    return found ? FindWindowExW(inner, IntPtr.Zero, "Edit", null) : IntPtr.Zero;
  }
  public static string Text(IntPtr hwnd) {
    int length = (int)SendMessageW(hwnd, 0x000E, IntPtr.Zero, IntPtr.Zero);
    var text = new StringBuilder(length + 1);
    SendMessageW(hwnd, 0x000D, (IntPtr)(length + 1), text);
    return text.ToString();
  }
  public static void SetText(IntPtr hwnd, string text) { SendMessageW(hwnd, 0x000C, IntPtr.Zero, text); }
  public static string Button(IntPtr main, int id) { return Text(GetDlgItem(main, id)); }
  public static IntPtr FolderEdit(IntPtr main) { return GetDlgItem(FindWindowExW(main, IntPtr.Zero, "#32770", null), 1019); }
  public static string Header(IntPtr main) { return Text(GetDlgItem(main, 1037)); }
  public static string Intro(IntPtr main) { return Text(GetDlgItem(FindWindowExW(main, IntPtr.Zero, "#32770", null), 1006)); }
  public static void Click(IntPtr main, int id) { PostMessageW(main, 0x0111, (IntPtr)id, GetDlgItem(main, id)); }
  public static string[] Labels(IntPtr main) {
    var labels = new List<string>();
    IntPtr inner = FindWindowExW(main, IntPtr.Zero, "#32770", null);
    EnumChildWindows(inner, (hwnd, l) => { if (Class(hwnd) == "Static") labels.Add(Text(hwnd)); return true; }, IntPtr.Zero);
    return labels.ToArray();
  }
}
'@
function Wait-Until([scriptblock] $probe, [string] $what) {
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while ([DateTime]::UtcNow -lt $deadline) {
    $value = & $probe
    if ($null -ne $value) { return $value }
    Start-Sleep -Milliseconds 50
  }
  throw "timed out waiting for $what; page: $([PageDriver]::Header($main)); calls: $((Read-Calls) -replace [char]0x1e, ' / ')"
}
function Wait-Edit([IntPtr] $main, [string] $what) {
  Wait-Until { $edit = [PageDriver]::DataEdit($main, $DataGroup); if ([PageDriver]::Header($main) -eq $DataTitle -and $edit -ne [IntPtr]::Zero) { $edit } } $what
}
function Count-Messages { ([regex]::Matches((Read-Calls), 'message\|')).Count }
# The installer and its stubs append to calls while the driver polls, so the read shares the file with a writer.
function Read-Calls {
  $path = Join-Path $Fixture 'calls'
  if (-not (Test-Path $path)) { return '' }
  $stream = [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try { (New-Object IO.StreamReader($stream, [Text.Encoding]::Unicode)).ReadToEnd() } finally { $stream.Dispose() }
}
$main = Wait-Until { $hwnd = [PageDriver]::Window($ProcessId); if ($hwnd -ne [IntPtr]::Zero) { $hwnd } } 'the installer window'
Wait-Until { if ([PageDriver]::Intro($main) -ne '') { $true } } 'the installation folder page' | Out-Null
$result = [ordered]@{ folderButton = [PageDriver]::Button($main, 1); folderIntro = [PageDriver]::Intro($main) }
if ($Folder -ne '') {
  $original = [PageDriver]::Text([PageDriver]::FolderEdit($main))
  [PageDriver]::SetText([PageDriver]::FolderEdit($main), $Folder)
  Wait-Until { if ([PageDriver]::Button($main, 1) -ne $result.folderButton) { $true } } 'the folder page to follow the folder' | Out-Null
  $result.changedButton = [PageDriver]::Button($main, 1)
  $result.changedIntro = [PageDriver]::Intro($main)
  if ($FolderRefusal) {
    $before = Count-Messages
    [PageDriver]::Click($main, 1)
    Wait-Until { if ((Count-Messages) -gt $before) { $true } } 'the folder refusal' | Out-Null
    $result.folderStayed = [PageDriver]::FolderEdit($main) -ne [IntPtr]::Zero
    [PageDriver]::SetText([PageDriver]::FolderEdit($main), $original)
    Wait-Until { if ([PageDriver]::Button($main, 1) -eq $result.folderButton) { $true } } 'the folder page to follow the original folder' | Out-Null
  }
}
[PageDriver]::Click($main, 1)
if ($Direct) { $result | ConvertTo-Json -Compress; exit 0 }
$edit = Wait-Edit $main 'the data location page'
$result.initial = [PageDriver]::Text($edit)
$result.labels = [PageDriver]::Labels($main)
if ($Typed -ne '') {
  [PageDriver]::SetText($edit, $Typed)
  $result.typedLabels = [PageDriver]::Labels($main)
  [PageDriver]::Click($main, 3)
  Wait-Until { if ([PageDriver]::Header($main) -ne $DataTitle -and [PageDriver]::Intro($main) -ne '') { $true } } 'the previous page' | Out-Null
  [PageDriver]::Click($main, 1)
  $edit = Wait-Edit $main 'the data location page after Back'
  $result.returned = [PageDriver]::Text($edit)
}
for ($refusal = 1; $refusal -le $Refusals; $refusal++) {
  $before = Count-Messages
  [PageDriver]::Click($main, 1)
  Wait-Until { if ((Count-Messages) -gt $before) { $true } } 'the refusal' | Out-Null
  $result.stayed = [PageDriver]::Header($main) -eq $DataTitle
}
[PageDriver]::Click($main, 1)
# A failed installation waits for its Cancel button.
if ($CloseFailed) { Wait-Until { if ([PageDriver]::Window($ProcessId) -eq [IntPtr]::Zero) { $true } else { [PageDriver]::Click($main, 2) } } 'the failed installation to close' | Out-Null }
$result | ConvertTo-Json -Compress
`;

// NSIS's own English strings for the folder page.
const buttons = { next: '&Next >', install: '&Install', clickNext: 'Click Next to continue.', clickInstall: 'Click Install to start the installation.' };

// Runs the installer with the window driver and returns what the pages showed.
function pageDriver(root, executable, running) {
  writeFileSync(join(root, 'driver.ps1'), '\ufeff' + driverSource);
  return async (name, args, { codes = {}, answers = '', typed = '', refusals = 0, folder = '', folderRefusal = false, direct = false, closeFailed = false, env: extra = {} }) => {
    const fixture = join(root, name);
    const temp = join(fixture, 'temp');
    mkdirSync(temp, { recursive: true });
    for (const [mode, queue] of Object.entries(codes)) writeFileSync(join(fixture, `${mode}-codes`), queue.join(' '));
    const install = join(fixture, 'install');
    const env = { ...process.env, TEMP: temp, TMP: temp, RISUNEST_NSIS_FIXTURE: fixture, RISUNEST_NSIS_FIXTURE_ANSWERS: answers, ...extra };
    const installer = spawn(executable, [...args, `/D=${install}`], { env, stdio: 'ignore', windowsHide: true });
    running.push(installer);
    const exited = once(installer, 'exit', { signal: AbortSignal.timeout(120000) });
    const driver = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(root, 'driver.ps1'),
      '-ProcessId', String(installer.pid), '-Fixture', fixture, '-DataTitle', strings.DataLocationTitle['1033'], '-DataGroup', strings.DataLocationGroup['1033'],
      '-Typed', typed, '-Refusals', String(refusals), '-Folder', folder, ...(folderRefusal ? ['-FolderRefusal'] : []), ...(direct ? ['-Direct'] : []), ...(closeFailed ? ['-CloseFailed'] : [])], { encoding: 'utf8', timeout: 120000, windowsHide: true });
    assert.equal(driver.status, 0, `${driver.error ?? ''}\n${driver.stdout}\n${driver.stderr}`);
    const readCalls = () => readFileSync(join(fixture, 'calls'), 'utf16le').split('\u001e').filter(Boolean).map(line => line.split('|'));
    const [status] = await exited.catch(error => { throw new Error(`${name}: the installer did not finish after ${kinds(readCalls())}`, { cause: error }); });
    return { status, calls: readCalls(), observed: JSON.parse(driver.stdout) };
  };
}

async function stopAll(running) {
  for (const installer of running) {
    if (installer.exitCode === null && installer.signalCode === null) {
      installer.kill();
      await once(installer, 'exit');
    }
  }
}

test('Sync installs settle the data location before registration and refuse leftovers', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'risunest-nsis-data-sync-'));
  const running = [];
  try {
    prepare(root);
    const local = join(root, 'local');
    const defaultInstall = join(root, 'SyncDefault');
    const effectiveInstall = join(root, 'SyncInstall');
    // Manager commands other than the data location ones are recorded and succeed.
    const hook = readFileSync(resolve('server/manager/install/windows.nsh'), 'utf8')
      .replaceAll('$LOCALAPPDATA', quote(local))
      .replace(/!include [^\r\n]+windows-common.nsh"/, `!include "${quote(resolve('src-tauri/windows-common.nsh'))}"`)
      .replace(/nsExec::ExecToStack '"[^"]+" ([\w-]+(?: [\w-]+)?)[^'\r\n]*'/g, '!insertmacro FakeManager "$1"')
      .replace(/MessageBox MB_OK\|MB_ICON\w+ "([^"\r\n]+)"/g, '!insertmacro FixtureRecord "message|$1"');
    writeFileSync(join(root, 'sync.nsh'), hook);
    const hooks = manager => String.raw`!define RISUNEST_SYNC_DEFAULT_INSTALL_DIR "${quote(defaultInstall)}"
!define RISUNEST_SYNC_INSTALL_DIR "${quote(effectiveInstall)}"
${manager ? `!define SYNC_INSTALLER_MANAGER "${quote(join(root, 'stub.exe'))}"\n!define SYNC_INSTALLER_BACKGROUND "${quote(join(root, 'stub.exe'))}"` : ''}
!macro FakeManager command
  !insertmacro FixtureRecord "${'$'}{command}"
  Push "00000000-0000-4000-8000-000000000000"
  Push 0
!macroend
!include "${quote(join(root, 'sync.nsh'))}"`;
    const section = String.raw`Section
  SetOutPath "$INSTDIR"
  !insertmacro NSIS_HOOK_PREINSTALL
  !insertmacro FixtureRecord "install"
  SetOutPath "$INSTDIR"
  File /oname=risunest-sync-manager.exe "#{MAINBINARYSRCPATH}"
  !insertmacro NSIS_HOOK_POSTINSTALL
  !insertmacro FixtureRecord "complete"
SectionEnd`;
    const syncExecutable = compile(root, 'sync', fixtureCommon(root, 'sync', hooks(true), section));
    const withManager = runner(root, syncExecutable);
    const chosen = join(root, 'D', 'RisuNestSyncData');
    const setup = ['installer register', 'update schedule', 'autostart install', 'installer start-and-verify'];

    // The check sees the installation folder the hook will use, and the link
    // runs before registration creates anything below the data folder.
    let result = withManager(['/S', `/DATADIR=${chosen}`], { installDir: defaultInstall });
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', ...setup, 'complete']);
    assert.deepEqual(result.calls[0].slice(1, 3), [chosen, effectiveInstall]);
    assert.deepEqual(result.calls[3].slice(1, 4), [chosen, effectiveInstall, effectiveInstall]);
    assert.equal(result.calls[3][4], result.calls[0][4]);
    rmSync(effectiveInstall, { recursive: true, maxRetries: 20, retryDelay: 100 });

    // A failed link still registers at the default and keeps exit code 1.
    result = withManager(['/S', `/DATADIR=${chosen}`], { codes: { link: [exit.ROLLED_BACK] } });
    assert.equal(result.status, 1);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'install', 'link', ...setup, 'complete']);

    // Program files left in the installation folder belong to earlier data.
    const leftover = join(root, 'leftover');
    mkdirSync(leftover);
    writeFileSync(join(leftover, 'risunest-sync-manager.exe'), 'fixture');
    result = withManager(['/S', `/DATADIR=${chosen}`], { installDir: leftover });
    assert.equal(result.status, 1);
    assert.deepEqual(kinds(result.calls), ['check', 'failure']);
    assert.ok(messages('DataLocationUnusable').includes(result.calls[1][1]));

    // The folder page follows the folder: choosing one with an earlier
    // installation hides the data page, so the folder page offers to install.
    const interactive = pageDriver(root, syncExecutable, running);
    result = await interactive('sync-folder', [], { folder: leftover, direct: true });
    assert.equal(result.status, 0);
    assert.equal(result.observed.folderButton, buttons.next);
    assert.equal(result.observed.changedButton, buttons.install);
    assert.ok(result.observed.changedIntro.endsWith(buttons.clickInstall), result.observed.changedIntro);
    // The earlier installation is prepared as usual; the data location is left alone.
    assert.deepEqual(kinds(result.calls).filter(kind => ['check', 'link', 'install', 'complete'].includes(kind)), ['install', 'complete']);

    // A requested location is not silently dropped when the folder changes:
    // the folder page reports the conflict and keeps the request.
    result = await interactive('sync-request', [`/DATADIR=${chosen}`], { codes: { check: [exit.CUSTOM, exit.CUSTOM] }, folder: leftover, folderRefusal: true });
    assert.equal(result.status, 0);
    assert.equal(result.observed.changedButton, buttons.install);
    assert.equal(result.observed.folderStayed, true);
    assert.equal(result.observed.initial, chosen);
    assert.deepEqual(kinds(result.calls), ['mode', 'check', 'message', 'check', 'install', 'link', ...setup, 'complete']);
    assert.equal(result.calls[1][2], leftover);
    assert.ok(messages('DataLocationUnusable').includes(result.calls[2][1]));

    // Without the bundled manager there is nothing to check with, so the option fails.
    const withoutManager = runner(root, compile(root, 'sync-plain', fixtureCommon(root, 'sync-plain', hooks(false), section)));
    result = withoutManager(['/S', `/DATADIR=${chosen}`]);
    assert.equal(result.status, 1);
    assert.deepEqual(kinds(result.calls), ['failure']);
    result = withoutManager(['/S']);
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', ...setup, 'complete']);
  } finally {
    await stopAll(running);
    removeRoot(root);
  }
});

test('the data location page keeps a typed folder, reports refusals and asks before using the default', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'risunest-nsis-data-page-'));
  const running = [];
  try {
    prepare(root);
    const executable = compile(root, 'app', fixtureCommon(root, 'app', `!include "${quote(resolve('src-tauri/windows.nsh'))}"`, String.raw`Section
  SetOutPath "$INSTDIR"
  !insertmacro FixtureRecord "install"
  File /oname=SyntheticRisuNest.exe "#{MAINBINARYSRCPATH}"
  !insertmacro NSIS_HOOK_POSTINSTALL
  !insertmacro FixtureRecord "complete"
SectionEnd`));
    const interactive = pageDriver(root, executable, running);
    const defaultEntry = join(root, 'local', 'RisuNestData');

    // The page opens on the default folder with its free space, keeps a typed
    // folder across Back, stays open on a refusal, and retries a failed link.
    const typed = join(root, '입력한 폴더', 'RisuNestData');
    let result = await interactive('typed', [], { codes: { check: [exit.refusal.TooLong, exit.CUSTOM], link: [exit.ROLLED_BACK, exit.CUSTOM] }, answers: 'R', typed, refusals: 1 });
    assert.equal(result.status, 0);
    // The folder page leads to the data page, so it offers to continue.
    assert.equal(result.observed.folderButton, buttons.next);
    assert.ok(result.observed.folderIntro.endsWith(buttons.clickNext), result.observed.folderIntro);
    assert.equal(result.observed.initial, defaultEntry);
    const space = labels => labels.filter(label => /^(Space available: |남은 디스크 공간: )\d/.test(label));
    assert.equal(space(result.observed.labels).length, 1, `${result.observed.labels}`);
    assert.equal(space(result.observed.typedLabels).length, 1, `${result.observed.typedLabels}`);
    assert.equal(result.observed.returned, typed);
    assert.equal(result.observed.stayed, true);
    assert.deepEqual(kinds(result.calls), ['mode', 'check', 'message', 'check', 'install', 'link', 'ask', 'link', 'complete']);
    assert.equal(result.calls[1][1], typed);
    assert.ok(messages('DataLocationTooLong', { DATA_LOCATION_LIMIT: contract.appLimit }).includes(result.calls[2][1]));
    const ask = result.calls[6].slice(1);
    assert.ok(messages('DataLocationRetry').includes(ask[0]));
    assert.ok(messages('DataLocationRetryDetail', { DataLocationInput: typed, DataLocationDefault: defaultEntry }).includes(ask[1]));
    assert.deepEqual(ask.slice(2).map((label, index) => messages(['DataLocationRetryButton', 'DataLocationUseDefault'][index]).includes(label)), [true, true]);

    // /DATADIR fills the page; choosing the default after a failure finishes
    // without another attempt.
    const requested = join(root, 'requested', 'RisuNestData');
    result = await interactive('requested', [`/DATADIR=${requested}`], { codes: { link: [exit.refusal.NotEmpty] }, answers: 'D' });
    assert.equal(result.status, 0);
    assert.equal(result.observed.initial, requested);
    assert.deepEqual(kinds(result.calls), ['mode', 'check', 'install', 'link', 'ask', 'complete']);

    // A folder that became unusable while the page was open is reported there;
    // the page never falls back to the default on its own.
    result = await interactive('conflict', [], { codes: { check: [exit.refusal.Ineligible, exit.CUSTOM] }, typed, refusals: 1 });
    assert.equal(result.status, 0);
    assert.equal(result.observed.stayed, true);
    assert.deepEqual(kinds(result.calls), ['mode', 'check', 'message', 'check', 'install', 'link', 'complete']);
    assert.ok(messages('DataLocationUnusable').includes(result.calls[2][1]));

    // A link refused after the files asks too, and a question answered with
    // neither choice stops the installation instead of using the default.
    result = await interactive('changed', [], { codes: { check: [exit.CUSTOM], link: [exit.refusal.Ineligible] }, typed, closeFailed: true });
    assert.equal(result.status, 1);
    assert.deepEqual(kinds(result.calls), ['mode', 'check', 'install', 'link', 'ask', 'message', 'aborted']);
    assert.ok(messages('DataLocationRecovery', { DataLocationDefault: defaultEntry }).includes(result.calls[5][1]));

    // A request already satisfied on a registered installation continues
    // without the page; the folder page checks it again before installing.
    result = await interactive('satisfied', [`/DATADIR=${requested}`], { codes: { check: [exit.ALREADY_LINKED, exit.ALREADY_LINKED] }, direct: true, env: { RISUNEST_NSIS_FIXTURE_REGISTERED: '1' } });
    assert.equal(result.status, 0);
    assert.equal(result.observed.folderButton, buttons.install);
    assert.deepEqual(kinds(result.calls), ['check', 'mode', 'check', 'install', 'complete']);

    // Leaving the default in place installs without running the product.
    result = await interactive('default', [], { codes: {}, answers: '' });
    assert.equal(result.status, 0);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', 'complete']);

    // With data already at the default the page stays hidden, and the folder
    // page installs as it did before the page existed.
    mkdirSync(defaultEntry);
    writeFileSync(join(defaultEntry, 'store'), 'fixture');
    result = await interactive('retained', [], { codes: {}, answers: '', direct: true });
    assert.equal(result.status, 0);
    assert.equal(result.observed.folderButton, buttons.install);
    assert.ok(result.observed.folderIntro.endsWith(buttons.clickInstall), result.observed.folderIntro);
    assert.deepEqual(kinds(result.calls), ['mode', 'install', 'complete']);
  } finally {
    await stopAll(running);
    removeRoot(root);
  }
});
