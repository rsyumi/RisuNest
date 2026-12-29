vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async importOriginal => ({
    ...await importOriginal<typeof import('src/ts/storage/persistentDataRuntime.svelte')>(),
    persistentLocalSaveFailure: (await import('svelte/store')).writable<unknown | null>(null),
}))
vi.mock('src/ts/globalApi.svelte', () => ({ saving: { state: false } }))
import { afterEach, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { get } from 'svelte/store'
import { language } from 'src/lang'
import { externalErrorMessage, externalStorageStrings } from 'src/lib/Setting/ExternalStorage/strings'
import { syncStatusPanel } from 'src/ts/gui/syncStatusPanel'
import { DBState, settingsOpen, SettingsMenuIndex } from 'src/ts/stores.svelte'
import { externalRenewalRequest } from 'src/ts/setting/externalRenewalRequest'
import { syncStatus, type SyncStatusSource } from 'src/ts/storage/sync/syncStatus'
import type { ServerSyncView } from 'src/ts/storage/sync/syncStatusView'
import type { ExternalConnectionSummary } from 'src/ts/storage/sync/external/types'
import { SyncPausedError } from 'src/ts/storage/sync/bindingFlow'
import { leaveToSyncStatus } from 'src/ts/storage/sync/syncStatusFailure'
import SyncStatusPanel from './SyncStatusPanel.svelte'

let component: ReturnType<typeof mount> | undefined
afterEach(async () => {
    vi.unstubAllGlobals()
    syncStatusPanel.set(null)
    if (component) await unmount(component)
    component = undefined
    document.body.replaceChildren()
    syncStatus.set(null)
    settingsOpen.set(false)
    externalRenewalRequest.set(null)
    DBState.db.risunestSyncStatusUi = true
})
async function open(source: SyncStatusSource) {
    const anchor = document.body.appendChild(document.createElement('button'))
    syncStatus.set(source)
    component = mount(SyncStatusPanel, { target: document.body })
    await tick()
    syncStatusPanel.set({ anchor, placement: 'side' })
    await tick()
}
const lastSuccess = new Date(0).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const rows = () => [...document.querySelectorAll('[data-sync-status-panel] dt')].map(term => [term.textContent, term.nextElementSibling?.textContent])

it('lists server rows it knows and reads pending changes when an attempt ends, not on each report', async () => {
    const pendingChanges = vi.fn(async () => 3)
    const server = (view: Partial<ServerSyncView>): SyncStatusSource => ({
        target: 'server',
        view: { status: { configured: true, bound: true }, running: false, paused: false, error: '', ...view } as ServerSyncView,
        pendingChanges,
        syncNow: async () => { throw { code: 'clock-skew' } }, pauseSync: async () => {}, resumeSync: async () => {},
    })
    const copy = language.risuNest.serverSync
    await open(server({}))
    await vi.waitFor(() => expect(rows()).toEqual([
        [copy.pendingChanges, copy.count.replace('{0}', '3')],
        [externalStorageStrings('en').thisDevice, language.risuNest.syncStatus.saved],
    ]))

    syncStatus.set(server({ running: true })); await tick()
    for (let report = 0; report < 3; report++) { syncStatus.set(server({ running: true })); await tick() }
    pendingChanges.mockResolvedValue(0)
    syncStatus.set(server({ lastSuccessAt: 0 })); await tick()
    await vi.waitFor(() => expect(rows().slice(0, 2)).toEqual([
        [copy.lastSuccess, lastSuccess],
        [copy.pendingChanges, copy.count.replace('{0}', '0')],
    ]))
    expect(pendingChanges).toHaveBeenCalledTimes(3)

    const syncNow = [...document.querySelectorAll('[data-sync-status-panel] button')].find(button => button.textContent?.trim() === copy.syncNow) as HTMLButtonElement
    syncNow.click()
    await vi.waitFor(() => expect(document.querySelector('[data-sync-status-panel]')?.textContent).toContain(language.lwwSync.clockBlocked))

    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); await tick()
    expect(get(syncStatusPanel)).toBeNull()
    expect(document.querySelector('[data-sync-status-panel]')).toBeNull()

    syncStatusPanel.set({ anchor: document.body.querySelector('button')!, placement: 'side' }); await tick()
    expect(document.querySelector('[data-sync-status-panel]')).not.toBeNull()
    DBState.db.risunestSyncStatusUi = false; await tick()
    expect(get(syncStatusPanel)).toBeNull()
    expect(document.querySelector('[data-sync-status-panel]')).toBeNull()
})

it.each([['server', 'syncNow'], ['server', 'resumeSync'], ['external', 'syncNow'], ['external', 'resumeSync']] as const)('leaves a failure of %s %s to the status, and shows one the status did not take until the next action', async (target, action) => {
    const busy = { code: 'library-operation-busy', kind: 'localFailure' }
    let failure: unknown
    const refuse = async () => { if (failure) throw failure }
    const actions = { syncNow: refuse, pauseSync: async () => {}, resumeSync: refuse }
    const stopped = action === 'resumeSync'
    const source = (failed: boolean): SyncStatusSource => target === 'server'
        ? { ...actions, target, pendingChanges: async () => 0, view: { status: { configured: true, bound: true }, running: false, paused: stopped && !failed, error: failed ? busy.code : '' } as ServerSyncView }
        : { ...actions, target, refresh() {}, syncStopped: stopped, failure: failed ? busy : undefined,
            connection: { id: 'webdav-1', purpose: 'sync', status: 'ready' } as Partial<ExternalConnectionSummary> as ExternalConnectionSummary }
    const help = target === 'server' ? language.risuNest.serverSync.errorHelp : externalErrorMessage(externalStorageStrings('en'), busy)
    const panel = () => document.querySelector('[data-sync-status-panel]')!
    const click = async () => {
        [...panel().querySelectorAll('button')].find(button => button.textContent?.trim() === (stopped ? language.risuNest.syncStatus.resume : language.risuNest.serverSync.syncNow))!.click()
        await tick(); await vi.waitFor(() => expect(panel().querySelector('[aria-busy="true"]')).toBeNull())
    }
    await open(source(false))
    // The status took this failure, and sync worked again before the action answered.
    failure = { ...busy }; leaveToSyncStatus(failure)
    await click()
    expect(panel().textContent).not.toContain(help)
    syncStatus.set(source(true)); await tick()
    expect(panel().textContent).toContain(help)
    syncStatus.set(source(false)); await tick()
    expect(panel().textContent).not.toContain(help)

    failure = { ...busy }
    await click()
    expect(panel().textContent).toContain(help)
    syncStatus.set(source(true)); await tick(); syncStatus.set(source(false)); await tick()
    expect(panel().textContent).toContain(help)
    failure = undefined
    await click()
    expect(panel().textContent).not.toContain(help)
})

it('fits the sync panel on a narrow screen and moves it beside the sidebar when space allows', async () => {
    await open({ target: 'external', connection: { status: 'ready' } as ExternalConnectionSummary,
        syncStopped: false, refresh() {}, syncNow: async () => {}, pauseSync: async () => {}, resumeSync: async () => {} })
    const sidebar = document.body.appendChild(document.createElement('div'))
    sidebar.className = 'rs-sidebar'
    sidebar.append(get(syncStatusPanel)!.anchor)
    const panel = document.querySelector<HTMLElement>('[data-sync-status-panel]')!
    for (const [width, rail] of [[360, 224], [360, 80], [800, 224]]) {
        sidebar.getBoundingClientRect = () => new DOMRect(0, 0, rail, 640)
        vi.stubGlobal('innerWidth', width)
        window.dispatchEvent(new Event('resize'))
        await tick()
        expect(parseFloat(panel.style.width)).toBeGreaterThanOrEqual(240)
        expect(parseFloat(panel.style.left) + parseFloat(panel.style.width)).toBeLessThan(width)
        if (width === 800 || rail === 80) expect(parseFloat(panel.style.left)).toBeGreaterThan(rail)
    }
})

it('reads external storage again when it opens and shows its last sync without pending changes', async () => {
    const refresh = vi.fn()
    const connection = { id: 'webdav-1', purpose: 'sync', status: 'ready', lastSyncAtMs: '0' } as Partial<ExternalConnectionSummary> as ExternalConnectionSummary
    const source: SyncStatusSource = { target: 'external', connection, syncStopped: false, refresh, syncNow: async () => {}, pauseSync: async () => {}, resumeSync: async () => {} }
    await open(source)
    syncStatus.set({ ...source }); await tick()
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(document.querySelector('[data-sync-status-panel] h2')?.textContent).toBe(externalStorageStrings('en').title)
    expect(rows()).toEqual([
        [language.risuNest.serverSync.lastSuccess, lastSuccess],
        [externalStorageStrings('en').thisDevice, language.risuNest.syncStatus.saved],
    ])
})

it('offers to sign in again in place of Sync Now while an external sync stops on its sign-in', async () => {
    const strings = externalStorageStrings('en')
    const connection = { id: 'drive-1', purpose: 'sync', status: 'ready' } as Partial<ExternalConnectionSummary> as ExternalConnectionSummary
    await open({ target: 'external', connection, failure: { kind: 'reauthRequired' }, syncStopped: false, refresh: () => {}, syncNow: async () => {}, pauseSync: async () => {}, resumeSync: async () => {} })
    const buttons = () => [...document.querySelectorAll('[data-sync-status-panel] .border-t button')].map(button => button.textContent?.trim())
    expect(buttons()).toEqual([strings.renew, language.risuNest.syncStatus.pause, language.risuNest.tabs.sync])

    ;[...document.querySelectorAll<HTMLButtonElement>('[data-sync-status-panel] button')].find(button => button.textContent?.trim() === strings.renew)!.click()
    await tick()
    expect(get(syncStatusPanel)).toBeNull()
    expect(get(externalRenewalRequest)).toBe('drive-1')
    expect([get(settingsOpen), get(SettingsMenuIndex)]).toEqual([true, 17])

    syncStatus.set({ target: 'external', connection, syncStopped: false, refresh: () => {}, syncNow: async () => {}, pauseSync: async () => {}, resumeSync: async () => {} })
    syncStatusPanel.set({ anchor: document.body.querySelector('button')!, placement: 'side' }); await tick()
    expect(buttons()[0]).toBe(language.risuNest.serverSync.syncNow)
})

it('offers a pause beside the sync action, holds both while it stops, and offers only resume once paused', async () => {
    const copy = language.risuNest.serverSync
    const status = language.risuNest.syncStatus
    let finish!: () => void
    const pauseSync = vi.fn(() => new Promise<void>(resolve => { finish = resolve }))
    const resumeSync = vi.fn(async () => {})
    const server = (view: Partial<ServerSyncView>): SyncStatusSource => ({
        target: 'server',
        view: { status: { configured: true, bound: true }, running: false, paused: false, error: '', ...view } as ServerSyncView,
        pendingChanges: async () => 0,
        syncNow: async () => {}, pauseSync, resumeSync,
    })
    // Each footer action with whether it can be pressed; `busy` while its work runs.
    const footer = () => [...document.querySelectorAll<HTMLButtonElement>('[data-sync-status-panel] .border-t button')]
        .map(button => [button.textContent?.replace(language.loading, '').trim(), button.getAttribute('aria-busy') === 'true' ? 'busy' : !button.disabled])
    const click = (label: string) => [...document.querySelectorAll<HTMLButtonElement>('[data-sync-status-panel] button')].find(button => button.textContent?.trim() === label)!.click()
    const panelText = () => document.querySelector('[data-sync-status-panel]')?.textContent ?? ''
    const notice = () => {
        const next = document.querySelector('[data-sync-status-panel] dl')?.nextElementSibling
        return next && !next.classList.contains('border-t') ? next.textContent?.trim() : ''
    }

    // A server that is not connected has nothing to pause.
    await open(server({ status: { configured: true, bound: false } as ServerSyncView['status'] }))
    expect(footer()).toEqual([[copy.syncNow, true], [language.risuNest.tabs.sync, true]])
    // A sync stopped by an error still offers the pause.
    syncStatus.set(server({ error: 'server-unreachable' })); await tick()
    expect(footer()).toEqual([[copy.syncNow, true], [status.pause, true], [language.risuNest.tabs.sync, true]])
    click(status.pause); await tick()
    expect(pauseSync).toHaveBeenCalledOnce()
    syncStatus.set(server({ userPaused: true, pausing: true })); await tick()
    expect(panelText()).toContain(status.pausing)
    expect(footer()).toEqual([[copy.syncNow, false], [status.pause, 'busy'], [language.risuNest.tabs.sync, true]])
    finish(); await tick()

    syncStatus.set(server({ userPaused: true, paused: true })); await tick()
    expect(panelText()).toContain(copy.paused)
    expect(footer()).toEqual([[status.resume, true], [language.risuNest.tabs.sync, true]])
    click(status.resume)
    await vi.waitFor(() => expect(resumeSync).toHaveBeenCalledOnce())

    // A pause of external storage hides the error it stopped on, and a restore hold offers the same resume.
    const strings = externalStorageStrings('en')
    const connection = { id: 'webdav-1', purpose: 'sync', status: 'ready', lastError: { code: 'storageFull', message: 'synthetic', retryable: false } } as Partial<ExternalConnectionSummary> as ExternalConnectionSummary
    const external = (source: Partial<Extract<SyncStatusSource, { target: 'external' }>>): SyncStatusSource =>
        ({ target: 'external', connection, syncStopped: false, refresh: () => {}, syncNow: async () => {}, pauseSync, resumeSync, ...source })
    syncStatus.set(external({})); await tick()
    expect(notice()).not.toBe('')
    syncStatus.set(external({ pause: 'pausing' })); await tick()
    expect(panelText()).toContain(status.pausing)
    expect(footer().slice(0, 2)).toEqual([[copy.syncNow, false], [status.pause, 'busy']])
    syncStatus.set(external({ pause: 'paused' })); await tick()
    expect(panelText()).toContain(strings.statusPaused)
    expect(notice()).toBe('')
    expect(footer()).toEqual([[status.resume, true], [language.risuNest.tabs.sync, true]])
    syncStatus.set(external({ syncStopped: true, connection: { ...connection, lastError: undefined } })); await tick()
    expect(footer()).toEqual([[status.resume, true], [language.risuNest.tabs.sync, true]])

    // A pause from elsewhere ends a sync started here, which shows no failure.
    let stop!: () => void
    const syncNow = () => new Promise<void>((_resolve, reject) => { stop = () => reject(new SyncPausedError()) })
    syncStatus.set({ ...server({}), syncNow }); await tick()
    click(copy.syncNow); await tick()
    syncStatus.set({ ...server({ userPaused: true, paused: true }), syncNow }); await tick()
    stop()
    await vi.waitFor(() => expect(footer()).toEqual([[status.resume, true], [language.risuNest.tabs.sync, true]]))
    expect(notice()).toBe('')
})
