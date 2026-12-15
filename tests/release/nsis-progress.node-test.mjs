import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const compiler = process.env.NSIS_MAKENSIS ?? join(process.env.LOCALAPPDATA ?? '', 'tauri', 'NSIS', 'makensis.exe');
const skip = process.platform !== 'win32' || !existsSync(compiler);
if (process.env.RISUNEST_REQUIRE_NSIS === '1' && skip) throw new Error('NSIS compiler is required');
const quote = value => value.replaceAll('$', '$$').replaceAll('"', '$\\"');
const nonce = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const stages = {
  register: 'Registering this RisuNest Sync installation...',
  obsolete: 'Removing obsolete RisuNest Sync program files...',
  files: 'Removing RisuNest Sync program files...',
  prepare: 'Stopping RisuNest Sync and preparing the installation...',
  baseline: 'Stopping RisuNest Sync and preparing the installation...',
  schedule: 'Applying scheduled update settings...',
  autostart: 'Registering automatic server startup...',
  start: 'Starting RisuNest Sync and checking the server response...',
  finish: 'Finishing RisuNest Sync installation...',
  check: 'Checking whether RisuNest Sync can be removed...',
  cleanup: 'Stopping the server and removing startup and update tasks...',
  data: 'Removing RisuNest Sync server data...',
  forget: 'Removing RisuNest Sync installation registration...',
  commit: 'Removing RisuNest Sync installation registration...',
  'finish-removal': 'Finishing RisuNest Sync removal...',
  update: 'Stopping RisuNest Sync for the update...',
  app: 'Removing RisuNest application data...',
};

function commandStage(command) {
  if (command.includes('installer register')) return 'register';
  if (command.includes('obsolete-files')) return 'obsolete';
  if (command.includes('remove-files')) return 'files';
  if (command.includes('installer removal-check')) return 'check';
  if (command.includes('installer preserve-files')) return 'baseline';
  if (command.includes('installer prepare')) return 'prepare';
  if (command.includes('schedule reconcile')) return 'schedule';
  if (command.includes('autostart install')) return 'autostart';
  if (command.includes('start-and-verify')) return 'start';
  if (command.includes('installer finish')) return command.includes('risunest-sync-remove.exe') ? 'finish-removal' : 'finish';
  if (command.includes('prepare-update')) return 'update';
  if (command.includes('uninstall lock-held')) return 'cleanup';
  if (command.includes('installer delete-data')) return 'data';
  if (command.includes('forget-removal')) return 'forget';
  if (command.includes('commit-removal')) return 'commit';
  if (command.includes('resume-removal')) return 'files';
  throw new Error(`Unrecognized synthetic manager command: ${command}`);
}

async function removeFixture(root) {
  const deadline = performance.now() + 5000;
  for (;;) {
    try {
      rmSync(root, { recursive: true, force: true });
      return;
    } catch (error) {
      const remaining = deadline - performance.now();
      if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'ENOTEMPTY'].includes(error.code) || remaining <= 0) throw error;
      await delay(Math.min(50, remaining));
    }
  }
}

test('NSIS displays the active operation and does not complete failed Sync setup or removal', { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'risunest-nsis-progress-'));
  const compile = (name, source) => {
    const script = join(root, `${name}.nsi`);
    writeFileSync(script, source);
    const result = spawnSync(compiler, ['/V2', script], { encoding: 'utf8', timeout: 30000, windowsHide: true });
    assert.equal(result.status, 0, `${result.error ?? ''}\n${result.stdout}\n${result.stderr}`);
    return join(root, `${name}.exe`);
  };
  let verificationError;
  try {
    // NSIS executes the hooks, renders its real progress control, and handles Abort.
    // Manager processes and modal error dialogs are simulated to keep failures unattended.
    const syncHook = readFileSync(resolve('server/manager/install/windows.nsh'), 'utf8')
      .replaceAll('$LOCALAPPDATA', '$INSTDIR\\local')
      .replace(/!include [^\r\n]+windows-common.nsh"/, `!include "${resolve('src-tauri/windows-common.nsh')}"`)
      .replace(/MessageBox MB_OK\|MB_ICON(?:STOP|EXCLAMATION) "\$SyncFailureMessage"/g, 'DetailPrint "$SyncFailureMessage"')
      .replace(/nsExec::ExecToStack '([^\r\n]+)'/g, (_, command) => command.includes('installer removal-guard') ? '!insertmacro Disposition'
        : command.includes('installer cancel') ? '!insertmacro CancelGuard' : `!insertmacro Manager "${commandStage(command)}"`);
    writeFileSync(join(root, 'sync.nsh'), syncHook);
    const appHook = readFileSync(resolve('src-tauri/windows.nsh'), 'utf8')
      .replace(/!include [^\r\n]+windows-common.nsh"/, `!include "${resolve('src-tauri/windows-common.nsh')}"`)
      .replace(/(ExecWait [^\r\n]+)/, '$1\n    !insertmacro Capture "app"');
    writeFileSync(join(root, 'app.nsh'), appHook);
    const cleanup = compile('cleanup', `Unicode true\nRequestExecutionLevel user\nSilentInstall silent\nOutFile "${quote(join(root, 'cleanup.exe'))}"\nSection\nSectionEnd\n`);

    const fixtures = {};
    for (const product of ['sync', 'app']) {
      fixtures[product] = compile(product, String.raw`
Unicode true
RequestExecutionLevel user
AutoCloseWindow true
OutFile "${quote(join(root, `${product}.exe`))}"
!include LogicLib.nsh
!include FileFunc.nsh
LoadLanguageFile "${'$'}{NSISDIR}\Contrib\Language files\English.nlf"
LoadLanguageFile "${'$'}{NSISDIR}\Contrib\Language files\Korean.nlf"
!define MAINBINARYNAME "SyntheticRisuNest"
!define PRODUCTNAME "Synthetic RisuNest"
!define BUNDLEID "synthetic.risunest.progress"
Var UpdateMode
Var DeleteAppDataCheckboxState
Var FixtureFail
Var ProbeWindow
Var ProbeText
Var ProbeFile
Var ProbeHadError
!macro CheckIfAppIsRunning executable product
!macroend
!macro Capture stage
  StrCpy $ProbeHadError 0
  ${'$'}{If} ${'$'}{Errors}
    StrCpy $ProbeHadError 1
  ${'$'}{EndIf}
  FindWindow $ProbeWindow "#32770" "" $HWNDPARENT
  GetDlgItem $ProbeWindow $ProbeWindow 1006
  Push $0
  System::Call 'user32::GetWindowTextW(p $ProbeWindow, w .r0, i ${'$'}{NSIS_MAX_STRLEN})'
  StrCpy $ProbeText $0
  Pop $0
  FileOpen $ProbeFile "$INSTDIR\progress" a
  FileSeek $ProbeFile 0 END
  FileWrite $ProbeFile "${'$'}{stage}|$ProbeText$\r$\n"
  FileClose $ProbeFile
  ${'$'}{If} $ProbeHadError = 1
    SetErrors
  ${'$'}{Else}
    ClearErrors
  ${'$'}{EndIf}
!macroend
!macro Manager stage
  !insertmacro Capture "${'$'}{stage}"
  ${'$'}{If} $FixtureFail == "${'$'}{stage}"
    Push "synthetic-failure:80070005$\r$\nignored diagnostic text"
    Push 9
  ${'$'}{Else}
    Push "${nonce}"
    Push 0
  ${'$'}{EndIf}
!macroend
; The data directory exists, and a cancelled guard is recorded without a progress stage.
!macro Disposition
  Push "prepare"
  Push 0
!macroend
!macro CancelGuard
  FileOpen $ProbeFile "$INSTDIR\cancelled" w
  FileClose $ProbeFile
  Push ""
  Push 0
!macroend
!include "${quote(join(root, `${product}.nsh`))}"
Page instfiles "" HideFixture
UninstPage instfiles "" un.HideFixture
Function HideFixture
  HideWindow
FunctionEnd
Function un.HideFixture
  HideWindow
FunctionEnd
; The probe reads control text, so the window never needs to reach the screen or the taskbar.
!macro KeepFixtureOffScreen
  Push $0
  System::Call 'user32::GetWindowLongW(p $HWNDPARENT, i -20) i .r0'
  IntOp $0 $0 | 0x08080080
  System::Call 'user32::SetWindowLongW(p $HWNDPARENT, i -20, i r0)'
  System::Call 'user32::SetLayeredWindowAttributes(p $HWNDPARENT, i 0, i 0, i 2)'
  System::Call 'user32::SetWindowPos(p $HWNDPARENT, p 0, i -32000, i -32000, i 0, i 0, i 0x15)'
  Pop $0
!macroend
Function .onGUIInit
  !insertmacro KeepFixtureOffScreen
FunctionEnd
Function un.onGUIInit
  !insertmacro KeepFixtureOffScreen
FunctionEnd
!macro InitFixture
  ReadEnvStr $FixtureFail RISUNEST_NSIS_FIXTURE_FAIL
  ReadEnvStr $UpdateMode RISUNEST_NSIS_FIXTURE_UPDATE
  ReadEnvStr $DeleteAppDataCheckboxState RISUNEST_NSIS_FIXTURE_DELETE
!macroend
Function .onInit
  StrCpy $LANGUAGE 1033
  !insertmacro InitFixture
FunctionEnd
Function un.onInit
  StrCpy $LANGUAGE 1033
  !insertmacro InitFixture
FunctionEnd
!macro Failed
  FileOpen $ProbeFile "$INSTDIR\failed" w
  ${product === 'sync' ? 'FileWrite $ProbeFile "$SyncFailureMessage"' : 'FileWrite $ProbeFile "failed"'}
  FileClose $ProbeFile
!macroend
Function .onInstFailed
  !insertmacro Failed
  SetErrorLevel 1
  Quit
FunctionEnd
Function un.onUninstFailed
  !insertmacro Failed
  SetErrorLevel 1
  Quit
FunctionEnd
Section
  SetOutPath "$INSTDIR"
  File /oname=SyntheticRisuNest.exe "${quote(cleanup)}"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  ${product === 'sync' ? '!insertmacro NSIS_HOOK_PREINSTALL\n  DetailPrint "Create shortcut: synthetic.lnk"\n  !insertmacro NSIS_HOOK_POSTINSTALL' : ''}
  FileOpen $ProbeFile "$INSTDIR\installed" w
  FileClose $ProbeFile
SectionEnd
Section Uninstall
  SetAutoClose true
  !insertmacro NSIS_HOOK_PREUNINSTALL
  DetailPrint "Delete: synthetic program files"
  ; A retained unowned file makes the template's nonrecursive RMDir set this flag.
  SetErrors
  ${product === 'sync' ? '!insertmacro NSIS_HOOK_POSTUNINSTALL' : ''}
  FileOpen $ProbeFile "$INSTDIR\removed" w
  FileClose $ProbeFile
SectionEnd
`);
    }

    const run = (product, name, { remove = false, deleteData = false, update = false, existing = true, fail = '' } = {}) => {
      const location = join(root, name);
      const data = join(location, 'local/RisuNestSyncData');
      mkdirSync(data, { recursive: true });
      writeFileSync(join(data, 'risunest-sync-instance.json'), '{}');
      if (existing) writeFileSync(join(location, 'risunest-sync-manager.exe'), 'synthetic manager boundary');
      const env = { ...process.env, RISUNEST_SYNC_UNINSTALL_DATA_DIR: '', RISUNEST_NSIS_FIXTURE_FAIL: remove ? '' : fail, RISUNEST_NSIS_FIXTURE_DELETE: deleteData ? '1' : '0', RISUNEST_NSIS_FIXTURE_UPDATE: update ? '1' : '0' };
      const install = spawnSync(fixtures[product], [...(!remove && fail ? ['/S'] : []), `/D=${location}`], { env, timeout: 30000, windowsHide: true });
      assert.equal(install.status, !remove && fail ? 1 : 0, `${name}: install ${install.error ?? ''}`);
      if (remove) {
        rmSync(join(location, 'progress'), { force: true });
        const result = spawnSync(join(location, 'uninstall.exe'), [...(fail ? ['/S'] : []), `_?=${location}`], { env: { ...env, RISUNEST_NSIS_FIXTURE_FAIL: fail }, timeout: 30000, windowsHide: true });
        assert.equal(result.status, fail ? 1 : 0, `${name}: removal ${result.error ?? ''}\n${existsSync(join(location, 'progress')) ? readFileSync(join(location, 'progress'), 'utf8') : 'no progress'}`);
      }
      assert.equal(existsSync(join(location, remove ? 'removed' : 'installed')), !fail, `${name}: completion`);
      assert.equal(existsSync(join(location, 'failed')), !!fail, `${name}: failure callback`);
      const progress = existsSync(join(location, 'progress')) ? readFileSync(join(location, 'progress'), 'utf8').trim().split(/\r?\n/).map(line => line.split('|')) : [];
      return { progress, failure: fail ? readFileSync(join(location, 'failed'), 'utf8') : '', cancelled: existsSync(join(location, 'cancelled')) };
    };
    const expectStages = (result, names, overrides = {}) => {
      assert.deepEqual(result.progress, names.map(name => [name, overrides[name] ?? stages[name]]));
    };
    expectStages(run('sync', 'install'), ['prepare', 'baseline', 'register', 'obsolete', 'schedule', 'autostart', 'start', 'finish']);
    expectStages(run('sync', 'fresh', { existing: false }), ['register', 'schedule', 'autostart', 'start']);
    const removing = { prepare: 'Stopping RisuNest Sync and preparing removal...', finish: 'Preparing to remove RisuNest Sync server data...' };
    expectStages(run('sync', 'preserve', { remove: true }), ['check', 'prepare', 'cleanup', 'files', 'finish-removal', 'forget', 'commit'], removing);
    expectStages(run('sync', 'delete', { remove: true, deleteData: true }), ['check', 'prepare', 'cleanup', 'finish', 'data', 'files', 'forget', 'commit'], removing);
    expectStages(run('sync', 'update', { remove: true, update: true, deleteData: true }), ['update']);
    expectStages(run('app', 'app-delete', { remove: true, deleteData: true }), ['app']);
    expectStages(run('app', 'app-preserve', { remove: true }), []);
    expectStages(run('app', 'app-update', { remove: true, update: true, deleteData: true }), []);

    for (const [stage, message] of [
      ['baseline', /prepared for installation/], ['register', /installation could not be registered/], ['obsolete', /program files could not be removed/], ['prepare', /prepared for installation/], ['schedule', /Scheduled update settings could not be applied/],
      ['autostart', /Automatic server startup could not be registered/], ['start', /could not be started or verified/],
      ['finish', /installation could not be finalized/],
    ]) {
      const result = run('sync', `install-fail-${stage}`, { fail: stage });
      assert.match(result.failure, message);
      assert.equal(result.cancelled, ['register', 'obsolete', 'schedule', 'autostart', 'start'].includes(stage), `${stage}: a failure after preparation cancels the guard`);
      assert.match(result.failure, /synthetic-failure:80070005/);
      assert.doesNotMatch(result.failure, /ignored diagnostic text/);
      assert.equal(result.progress.at(-1)[0], stage, 'failed installation stops before the next manager command');
    }
    const freshFailure = run('sync', 'fresh-failure', { existing: false, fail: 'autostart' });
    assert.match(freshFailure.failure, /Automatic server startup could not be registered/);
    assert.equal(freshFailure.cancelled, false);
    for (const [stage, message] of [
      ['files', /removal is incomplete/], ['check', /removal checks did not pass/], ['prepare', /prepared for removal/],
      ['cleanup', /could not stop the server or remove/], ['finish', /preparing to remove server data/],
      ['data', /server data could not be completely removed/], ['forget', /installation registration could not be removed/], ['commit', /installation registration could not be removed/], ['update', /prepared for the update/],
    ]) {
      const result = run('sync', `remove-fail-${stage}`, { remove: true, deleteData: true, update: stage === 'update', fail: stage });
      assert.match(result.failure, message);
      assert.equal(result.cancelled, ['cleanup', 'finish'].includes(stage), `${stage}: a failure while the guard is held cancels it`);
      assert.match(result.failure, /synthetic-failure:80070005/);
      assert.doesNotMatch(result.failure, /ignored diagnostic text/);
      assert.equal(result.progress.at(-1)[0], stage, 'failed removal stops before the next manager command');
    }
    const waiting = run('sync', 'remove-wait-failure', { remove: true, fail: 'finish-removal' });
    assert.match(waiting.failure, /program files were removed, but removal could not be finalized/);
    assert.match(waiting.failure, /synthetic-failure:80070005/);
    assert.doesNotMatch(waiting.failure, /ignored diagnostic text/);
    assert.equal(waiting.progress.at(-1)[0], 'finish-removal');
  } catch (error) {
    verificationError = error;
    throw error;
  } finally {
    try {
      assert.equal(dirname(root), resolve(tmpdir()));
      await removeFixture(root);
    } catch (cleanupError) {
      if (verificationError) throw new AggregateError([verificationError, cleanupError], 'NSIS progress verification and fixture cleanup failed');
      throw cleanupError;
    }
  }
});
