// @vitest-environment happy-dom

import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'

const f = vi.hoisted(() => ({
    android: false,
    ios: false,
    roots: vi.fn(),
    exportOriginalData: vi.fn(),
}))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule(() => ({
    runtime: 'tauri', os: f.ios ? 'ios' : f.android ? 'android' : 'windows',
})))
vi.mock('src/ts/storage/nativePaths', () => ({ nativeRoots: f.roots }))
vi.mock('src/ts/storage/rawRecoveryExport', () => ({ exportOriginalData: f.exportOriginalData }))
const alerts = vi.hoisted(() => ({ alertToast: vi.fn(), alertConfirm: vi.fn(async (_message: string) => true), alertError: vi.fn() }))
vi.mock('src/ts/alert', () => alerts)
// The native side of an empty data folder: no snapshots and nothing preserved.
const core = vi.hoisted(() => ({
    invoke: vi.fn(async (command: string, _args?: unknown): Promise<unknown> => command === 'pds_snapshot_list' ? [] : 0),
}))
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({ ...await importOriginal<typeof import('@tauri-apps/api/core')>(), invoke: core.invoke }))

import BootFailurePanel from './BootFailurePanel.svelte'
import { languageEnglish } from 'src/lang/en'
import type { BootFailure } from 'src/ts/stores.svelte'
import { formatRisuNestStorageBytes } from 'src/ts/storage/risuNestStorageDashboard'

const boot = languageEnglish.risuNest.boot
const schemaFailure: BootFailure = { kind: 'schema-unsupported', message: 'invalid-lww-schema', stage: 'persistent-storage' }
let mounted: ReturnType<typeof mount> | undefined

async function render(failure: BootFailure) {
    mounted = mount(BootFailurePanel, { target: document.body, props: { failure } })
    for (let index = 0; index < 12; index += 1) await tick()
}
const buttons = () => [...document.querySelectorAll('button')].map((button) => button.textContent?.trim())

afterEach(async () => {
    if (mounted) await unmount(mounted)
    mounted = undefined
    document.body.replaceChildren()
    f.android = false
    f.ios = false
    vi.clearAllMocks()
    core.invoke.mockReset()
})

describe('BootFailurePanel', () => {
    it('explains a store from another version with the data folder this build uses and the three controls', async () => {
        f.roots.mockResolvedValue({ data: 'C:\\Users\\synthetic\\AppData\\Local\\RisuNestData' })
        await render(schemaFailure)
        const text = document.body.textContent ?? ''
        expect(text).toContain(boot.schemaUnsupported)
        expect(text).toContain(boot.dataFolder)
        expect(text).toContain('C:\\Users\\synthetic\\AppData\\Local\\RisuNestData')
        expect(text).not.toContain('%APPDATA%')
        expect(text).not.toContain(boot.dataPathAndroid)
        expect(buttons()).toEqual([languageEnglish.risuNest.recovery.exportAction, boot.restart, boot.copyDetails])
    })

    it('offers no original data copy when the app failed while preparing to start', async () => {
        const recovery = languageEnglish.risuNest.recovery
        await render({ kind: 'unknown', message: 'native startup failed', stage: 'native-setup' })
        expect(document.body.textContent).toContain(boot.unknown)
        expect(document.body.textContent).not.toContain(recovery.exportTitle)
        expect(document.body.textContent).not.toContain(recovery.exportHelp)
        expect(buttons()).toEqual([boot.restart, boot.copyDetails])
        expect(document.querySelector('button:disabled')).toBeNull()
    })

    it('leaves the folder line out when the data folder cannot be resolved', async () => {
        f.roots.mockRejectedValue(new Error('roots unavailable'))
        await render(schemaFailure)
        expect(document.body.textContent).toContain(boot.schemaUnsupported)
        expect(document.body.textContent).not.toContain(boot.dataFolder)
    })

    it.each([
        ['Android', () => { f.android = true }, () => boot.dataPathAndroid],
        ['iOS', () => { f.ios = true }, () => boot.dataPathIos],
    ])('names how to clear the data on %s', async (_platform, select, hint) => {
        select()
        await render(schemaFailure)
        expect(document.body.textContent).toContain(hint())
        expect(document.body.textContent).not.toContain(boot.dataFolder)
        expect(f.roots).not.toHaveBeenCalled()
    })

    it('shows no data folder for a store that could not be opened for another reason', async () => {
        f.roots.mockResolvedValue({ data: 'C:\\Users\\synthetic\\AppData\\Local\\RisuNestData' })
        await render({ kind: 'store-open', message: 'database is locked', stage: 'persistent-database' })
        expect(document.body.textContent).toContain(boot.storeOpen)
        expect(document.body.textContent).not.toContain(boot.dataFolder)
        expect(f.roots).not.toHaveBeenCalled()
        expect(document.querySelector('[data-boot-reclaim]')).toBeNull()
        const report = document.querySelector('code')!.textContent!
        expect(report).toContain('RisuNest Version:')
        expect(report).toContain('Device:')
        expect(report).toContain('User-Agent:')
        expect(report).toContain('persistent-database')
        const writeText = vi.fn(async () => {})
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } })
        ;[...document.querySelectorAll('button')].find(button => button.textContent?.trim() === boot.copyDetails)!.click()
        await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith(report))
    })

    it.each([
        [4 * 1024 ** 3, () => boot.upgradeNoSpace.replace('{0}', formatRisuNestStorageBytes(4 * 1024 ** 3))],
        [null, () => boot.upgradeNoSpaceUnknown],
    ])('explains a database format switch that lacked space (%s bytes short)', async (shortfallBytes, explanation) => {
        await render({ kind: 'upgrade-no-space', message: 'no space', stage: 'persistent-storage', shortfallBytes })
        expect(document.body.textContent).toContain(explanation())
        expect(document.body.textContent).not.toContain(boot.dataFolder)
        expect(f.roots).not.toHaveBeenCalled()
    })

    it('explains a format switch that failed without offering to free space', async () => {
        await render({ kind: 'upgrade-failed', message: 'an unfinished change is still applying', stage: 'persistent-storage' })
        expect(document.body.textContent).toContain(boot.upgradeFailed)
        expect(document.querySelector('[data-boot-reclaim]')).toBeNull()
        expect(core.invoke).not.toHaveBeenCalledWith('pds_snapshot_list')
    })

    it('offers the snapshots and kept data to delete when the switch lacked space, until nothing is left', async () => {
        const storage = languageEnglish.risuNest.storage
        const snapshots = [
            { id: 'snapshot-a', reason: 'manual', bytes: 3 * 1024 ** 2, modifiedAt: Date.UTC(2026, 11, 1, 9) },
            { id: 'snapshot-b', reason: 'periodic', bytes: 1024, modifiedAt: Date.UTC(2026, 11, 2, 9) },
        ]
        let preserved = 2048
        core.invoke.mockImplementation(async (command, args) => {
            if (command === 'pds_snapshot_list') return snapshots.map((snapshot) => ({ ...snapshot }))
            if (command === 'pds_snapshot_delete') {
                snapshots.splice(snapshots.findIndex((snapshot) => snapshot.id === (args as { id: string }).id), 1)
                return
            }
            if (command === 'pds_preserved_sources_usage') return preserved
            if (command === 'pds_preserved_sources_delete') { preserved = 0; return }
            throw new Error(`Unexpected command: ${command}`)
        })
        await render({ kind: 'upgrade-no-space', message: 'no space', stage: 'store-upgrade', shortfallBytes: 4096 })
        const group = document.querySelector<HTMLElement>('[data-boot-reclaim]')!
        const snapshotRows = () => [...group.querySelectorAll<HTMLElement>('[data-boot-reclaim-snapshot]')]
        const preservedRow = () => group.querySelector<HTMLElement>('[data-storage-kept="preservedSources"]')
        await vi.waitFor(() => expect(snapshotRows()).toHaveLength(2))
        await vi.waitFor(() => expect(preservedRow()?.textContent).toContain('2.0 KiB'))
        expect(group.closest('.hidden')).toBeNull()
        expect(document.body.textContent).toContain(boot.reclaimTitle)
        expect(preservedRow()?.textContent).toContain(storage.preservedSourcesHelp)
        expect(snapshotRows()[0].textContent).toContain(new Date(snapshots[0].modifiedAt).toLocaleString())
        expect(snapshotRows()[0].textContent).toContain(storage.snapshotReasons.manual)
        expect(snapshotRows()[0].textContent).toContain('3.0 MiB')

        snapshotRows()[0].querySelector('button')!.click()
        await vi.waitFor(() => expect(snapshotRows()).toHaveLength(1))
        expect(alerts.alertConfirm).toHaveBeenLastCalledWith(storage.deleteSnapshotConfirm)
        expect(snapshotRows()[0].textContent).toContain(storage.snapshotReasons.periodic)

        preservedRow()!.querySelector('button')!.click()
        await vi.waitFor(() => expect(preservedRow()).toBeNull())
        expect(alerts.alertConfirm).toHaveBeenLastCalledWith(storage.deletePreservedSourcesConfirm)

        // A declined delete keeps the snapshot.
        alerts.alertConfirm.mockResolvedValueOnce(false)
        snapshotRows()[0].querySelector('button')!.click()
        await vi.waitFor(() => expect(alerts.alertConfirm).toHaveBeenCalledTimes(3))
        expect(snapshots).toHaveLength(1)
        expect(alerts.alertError).not.toHaveBeenCalled()

        for (const [kind, message] of [['localStorageFull', languageEnglish.risuNest.serverSync.localStorageFull], [undefined, boot.reclaimFailed]]) {
            core.invoke.mockRejectedValueOnce({ code: 'store-error', kind })
            snapshotRows()[0].querySelector('button')!.click()
            await vi.waitFor(() => expect(alerts.alertError).toHaveBeenLastCalledWith(message))
            expect(snapshotRows()).toHaveLength(1)
        }

        snapshotRows()[0].querySelector('button')!.click()
        await vi.waitFor(() => expect(snapshotRows()).toHaveLength(0))
        expect(group.closest('.hidden')).not.toBeNull()
    })

    it('names the export button in the message for a store from another version', async () => {
        const { languageKorean } = await import('src/lang/ko')
        for (const translation of [languageEnglish, languageKorean]) {
            expect(translation.risuNest.boot.schemaUnsupported).toContain(translation.risuNest.recovery.exportAction)
        }
    })
})
