import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import type { PlatformShape } from '../platform.testSupport'
import type { SyncExitDrainAdapter, SyncExitDrainResult, SyncExitState } from '../storage/syncExitCoordinator'

const boundary = vi.hoisted(() => ({
    platform: { runtime: 'tauri', os: 'windows' } as { runtime: 'web' | 'tauri', os: 'windows' | 'macos' | 'linux' | 'android' | 'ios' },
    invoke: vi.fn(async (..._args: unknown[]) => undefined as unknown),
    close: vi.fn(async () => {}),
    exit: vi.fn(async (_code?: number) => {}),
}))

vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule(() => boundary.platform as PlatformShape))
vi.mock('@tauri-apps/api/core', () => ({ invoke: boundary.invoke }))
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({ close: boundary.close }) }))
vi.mock('@tauri-apps/plugin-process', () => ({ exit: boundary.exit }))

const desktopCapability = JSON.parse(readFileSync('src-tauri/capabilities/desktop.json', 'utf8')) as {
    windows: string[]
    permissions: string[]
}

const target = { revision: 1, libraryEpoch: 'library', selectionEpoch: 'selection', selectionId: 'synthetic' }

/** A sync engine whose drains finish only when the test says so. */
function pendingSync() {
    const finishers: Array<(result: SyncExitDrainResult) => void> = []
    const adapter = {
        id: 'synthetic-sync',
        drain: vi.fn((_target, signal: AbortSignal) => new Promise<SyncExitDrainResult>((resolve, reject) => {
            finishers.push(resolve)
            signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        })),
        cancel: vi.fn(async (_reason: string) => {}),
    } satisfies SyncExitDrainAdapter
    return { adapter, finish: () => finishers.at(-1)!({ kind: 'complete' }) }
}

async function load(adapter: SyncExitDrainAdapter | null = null) {
    const production = await import('../storage/syncExitProduction')
    const { createSyncExitCoordinator } = await import('../storage/syncExitCoordinator')
    const coordinator = createSyncExitCoordinator({
        acquireEditFence: async () => ({ release() {} }),
        flushLocal: async () => {},
        checkpointLocal: async () => {},
        captureTarget: async () => target,
        selectedDrain: () => adapter,
        softWaitMillis: 1,
    })
    production.configureSyncExitCoordinator(coordinator)
    const controls = await import('./appControls')
    const phase = () => get(production.syncExitDialogState).phase
    const waitForPhase = (...phases: SyncExitState['phase'][]) => vi.waitFor(() => expect(phases).toContain(phase()))
    return { production, coordinator, controls, phase, waitForPhase }
}

describe('app exit from the sidebar menu', () => {
    beforeEach(() => {
        vi.resetModules()
        boundary.platform = { runtime: 'tauri', os: 'windows' }
    })

    afterEach(() => {
        vi.clearAllMocks()
        delete window.RisuLifecycleBridge
    })

    it('is not offered in a browser tab', async () => {
        boundary.platform = { runtime: 'web', os: 'windows' }
        const { controls } = await load()
        expect(controls.appExitAvailable()).toBe(false)
        await controls.exitApp()
        expect(boundary.close).not.toHaveBeenCalled()
        expect(boundary.exit).not.toHaveBeenCalled()
    })

    it('may close the main window and quit the desktop app', () => {
        expect(desktopCapability.windows).toContain('main')
        // process:default grants exit.
        expect(desktopCapability.permissions).toEqual(expect.arrayContaining(['core:window:allow-close', 'process:default']))
    })

    it.each(['windows', 'linux'] as const)('on %s, a double press never turns the close into an exit without sync', async (os) => {
        boundary.platform = { runtime: 'tauri', os }
        const sync = pendingSync()
        const { production, coordinator, controls, phase, waitForPhase } = await load(sync.adapter)
        // The window close path as bootstrap registers it: each close request reaches the drain.
        let onClose!: (event: { preventDefault(): void }) => Promise<void>
        const appWindow = {
            onCloseRequested: async (handler: typeof onClose) => { onClose = handler; return () => {} },
            destroy: vi.fn(async () => {}),
        }
        await production.registerWindowCloseDrain(appWindow, coordinator, () => {}, async () => {})
        boundary.close.mockImplementation(async () => { void onClose({ preventDefault() {} }) })

        const first = controls.exitApp()
        void controls.exitApp()
        await waitForPhase('remote-delayed')
        // Another press while the drain waits for sync.
        await controls.exitApp()
        expect(phase()).toBe('remote-delayed')
        expect(sync.adapter.cancel).not.toHaveBeenCalled()
        expect(appWindow.destroy).not.toHaveBeenCalled()

        // Cancelling keeps the app open and lets the next press start a new exit.
        expect(production.decideSyncExit('cancel-exit')).toBe(true)
        await first
        expect(appWindow.destroy).not.toHaveBeenCalled()
        expect(sync.adapter.cancel).toHaveBeenCalledWith('cancel-exit')

        const third = controls.exitApp()
        await vi.waitFor(() => expect(sync.adapter.drain).toHaveBeenCalledTimes(2))
        sync.finish()
        await third
        await vi.waitFor(() => expect(appWindow.destroy).toHaveBeenCalledOnce())
        expect(sync.adapter.cancel).not.toHaveBeenCalledWith('exit-unsynced')
    })

    it('on macOS, quits the app through a runtime exit that the quit handler drains', async () => {
        boundary.platform = { runtime: 'tauri', os: 'macos' }
        const sync = pendingSync()
        const { coordinator, controls, waitForPhase } = await load(sync.adapter)
        const { createMacosExitHandler } = await import('../storage/macosLifecycle')
        const respond = vi.fn(async (_token: string, _exit: boolean) => {})
        const handle = createMacosExitHandler({ coordinator, respond, reportError: () => {}, saveLocally: async () => {} })
        boundary.exit.mockImplementation(async () => { void handle({ token: 'synthetic-quit', sessionEnd: false }) })

        const exited = controls.exitApp()
        await waitForPhase('remote-delayed')
        expect(boundary.exit).toHaveBeenCalledWith(0)
        expect(boundary.close).not.toHaveBeenCalled()
        expect(respond).not.toHaveBeenCalled()

        sync.finish()
        await exited
        await vi.waitFor(() => expect(respond).toHaveBeenCalledWith('synthetic-quit', true))
    })

    it('on Android, leaves through the shell only after the drain decides to exit', async () => {
        boundary.platform = { runtime: 'tauri', os: 'android' }
        const sync = pendingSync()
        const { production, controls, waitForPhase } = await load(sync.adapter)
        const requestExit = vi.fn()
        window.RisuLifecycleBridge = { requestExit }

        const cancelled = controls.exitApp()
        await waitForPhase('remote-delayed')
        production.decideSyncExit('cancel-exit')
        await cancelled
        expect(requestExit).not.toHaveBeenCalled()

        const exited = controls.exitApp()
        await vi.waitFor(() => expect(sync.adapter.drain).toHaveBeenCalledTimes(2))
        void controls.exitApp()
        sync.finish()
        await exited
        expect(requestExit).toHaveBeenCalledOnce()
        await controls.exitApp()
        expect(sync.adapter.drain).toHaveBeenCalledTimes(2)
    })

    it('on iOS, asks the app to leave only after the drain decides to exit', async () => {
        boundary.platform = { runtime: 'tauri', os: 'ios' }
        const sync = pendingSync()
        const { production, controls, waitForPhase } = await load(sync.adapter)
        const leaves = () => boundary.invoke.mock.calls.filter(([command]) => command === 'plugin:ios-native|leave_app')

        const cancelled = controls.exitApp()
        await waitForPhase('remote-delayed')
        production.decideSyncExit('cancel-exit')
        await cancelled
        expect(leaves()).toHaveLength(0)

        const exited = controls.exitApp()
        await vi.waitFor(() => expect(sync.adapter.drain).toHaveBeenCalledTimes(2))
        sync.finish()
        await exited
        expect(leaves()).toHaveLength(1)
        // The app is leaving, so another press starts nothing.
        await controls.exitApp()
        expect(sync.adapter.drain).toHaveBeenCalledTimes(2)
        expect(leaves()).toHaveLength(1)
    })
})
