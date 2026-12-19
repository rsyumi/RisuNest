import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlatformShape } from 'src/ts/platform.testSupport'

const h = vi.hoisted(() => ({
    platform: { runtime: 'tauri', os: 'windows' } as PlatformShape,
    dialog: vi.fn(),
    stat: vi.fn(),
    readFile: vi.fn(),
    importPlugin: vi.fn<typeof import('src/ts/plugins/plugins.svelte')['importPlugin']>(async () => true),
}))
vi.mock('@tauri-apps/plugin-dialog', async importOriginal => ({ ...await importOriginal<typeof import('@tauri-apps/plugin-dialog')>(), open: h.dialog }))
vi.mock('@tauri-apps/plugin-fs', async () => (await import('src/ts/storage/tauriFs.testSupport')).pluginFsModule({ stat: h.stat, readFile: h.readFile }))
vi.mock('src/ts/plugins/plugins.svelte', () => ({ importPlugin: h.importPlugin }) satisfies Partial<typeof import('src/ts/plugins/plugins.svelte')>)
vi.mock('src/ts/util', () => ({ sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) }) satisfies Partial<typeof import('src/ts/util')>)
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }) satisfies Partial<typeof import('src/ts/alert')>)
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule(() => h.platform))

import { hotReloadPluginFiles } from './developMode'
import { isLibraryFileOperationReserved } from 'src/ts/storage/libraryFileOperation'

const reload = { isHotReload: true, isUpdate: true, isTypescript: true }

beforeEach(() => {
    vi.clearAllMocks()
    h.platform = { runtime: 'tauri', os: 'windows' }
    vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.restoreAllMocks()
})

describe('plugin hot reload', () => {
    it('watches the file picked in the native dialog and reinstalls it when it changes', async () => {
        vi.useFakeTimers()
        let mtime = new Date(1_000)
        let code = 'first'
        h.dialog.mockResolvedValue('C:\\plugins\\demo.ts')
        h.stat.mockImplementation(async () => ({ mtime }))
        h.readFile.mockImplementation(async () => new TextEncoder().encode(code))
        void hotReloadPluginFiles()
        await vi.advanceTimersByTimeAsync(0)
        expect(h.dialog).toHaveBeenCalledExactlyOnceWith({ filters: [{ name: 'JavaScript or TypeScript Plugin File', extensions: ['ts', 'js'] }] })
        expect(isLibraryFileOperationReserved()).toBe(false)
        expect(h.importPlugin).toHaveBeenCalledExactlyOnceWith('first', reload)

        await vi.advanceTimersByTimeAsync(500)
        expect(h.importPlugin).toHaveBeenCalledTimes(1)

        mtime = new Date(2_000)
        code = 'second'
        await vi.advanceTimersByTimeAsync(500)
        expect(h.importPlugin).toHaveBeenCalledTimes(2)
        expect(h.importPlugin).toHaveBeenLastCalledWith('second', reload)
        expect(h.readFile).toHaveBeenLastCalledWith('C:\\plugins\\demo.ts')
    })

    it.each(['tauri', 'web'] as const)('rereads a file it could not read and skips an empty save (%s)', async runtime => {
        vi.useFakeTimers()
        vi.spyOn(console, 'error').mockImplementation(() => {})
        h.platform = { runtime, os: 'windows' }
        const source = { mtime: 1_000, code: 'first', readable: false }
        const text = async () => {
            if (!source.readable) throw new Error('file is locked')
            return source.code
        }
        h.dialog.mockResolvedValue('C:\\plugins\\demo.ts')
        h.stat.mockImplementation(async () => ({ mtime: new Date(source.mtime) }))
        h.readFile.mockImplementation(async () => new TextEncoder().encode(await text()))
        const handle = { getFile: async () => ({ name: 'demo.ts', lastModified: source.mtime, text }) }
        Object.assign(window, { showOpenFilePicker: async () => [handle] })
        try {
            void hotReloadPluginFiles()
            await vi.advanceTimersByTimeAsync(0)
            expect(h.importPlugin).not.toHaveBeenCalled()
            source.readable = true
            await vi.advanceTimersByTimeAsync(500)
            expect(h.importPlugin).toHaveBeenCalledExactlyOnceWith('first', reload)

            source.mtime = 2_000
            source.code = ''
            await vi.advanceTimersByTimeAsync(500)
            source.code = 'second'
            await vi.advanceTimersByTimeAsync(500)
            expect(h.importPlugin.mock.calls).toEqual([['first', reload], ['second', reload]])
        } finally {
            Reflect.deleteProperty(window, 'showOpenFilePicker')
        }
    })

    it('stops when the dialog is cancelled', async () => {
        h.dialog.mockResolvedValue(null)
        await expect(hotReloadPluginFiles()).resolves.toBeUndefined()
        expect(h.stat).not.toHaveBeenCalled()
        expect(h.importPlugin).not.toHaveBeenCalled()
    })
})
