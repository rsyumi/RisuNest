import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { PlatformShape } from '../platform.testSupport'

const mocks = vi.hoisted(() => ({
    invoke: vi.fn(),
    platform: { runtime: 'web', os: 'windows' } as PlatformShape,
}))
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }))
vi.mock('../platform', async () => (await import('../platform.testSupport')).platformModule(() => mocks.platform))

import { consoleLog, type ConsoleLogEntry } from '../consoleLog'
import type { NativeLogEntry } from '../nativeLog'
import { createRisunestAppLogReader, type AppLogEntry } from './risunestAppLog'

function reader(options: {
    native?: NativeLogEntry[]
    console?: ConsoleLogEntry[]
    granted?: boolean
    permission?: () => Promise<boolean>
    lifetime?: AbortController
    readNativeLog?: () => Promise<NativeLogEntry[]>
} = {}) {
    const askedFor: string[] = []
    const log = createRisunestAppLogReader({
        pluginName: 'log-reader',
        iframe: document.createElement('iframe'),
        resolveElement: () => null,
        hasMainDomPermission: async () => true,
        hasScreenCapturePermission: async () => true,
        hasFetchLogsPermission: options.permission ?? (async () => {
            askedFor.push('fetchLogs')
            return options.granted ?? true
        }),
        lifetimeSignal: (options.lifetime ?? new AbortController()).signal,
        ...(options.native ? { readNativeLog: async () => options.native! } : {}),
        ...(options.readNativeLog ? { readNativeLog: options.readNativeLog } : {}),
        ...(options.console ? { consoleEntries: () => options.console! } : {}),
    })
    return { read: log.readAppLog, askedFor }
}

const native = (tsMs: number, level: string, target: string, message = `${target} ${tsMs}`): NativeLogEntry =>
    ({ tsMs, level, target, message })
const consoleEntry = (tsMs: number, level: ConsoleLogEntry['level'], source: string, message = `${source} ${tsMs}`): ConsoleLogEntry =>
    ({ tsMs, level, source, message })
const stamps = (entries: AppLogEntry[]) => entries.map((entry) => entry.tsMs)
const answerBytes = (answer: unknown) => new TextEncoder().encode(JSON.stringify(answer)).length

describe('risunestReadAppLog', () => {
    beforeEach(() => {
        mocks.platform = { runtime: 'web', os: 'windows' }
        mocks.invoke.mockReset()
        consoleLog.clear()
    })
    afterEach(() => {
        consoleLog.clear()
        vi.useRealTimers()
    })

    it('merges the error log and the console log in time order with their sources', async () => {
        const { read } = reader({
            native: [native(10, 'warn', 'persistent_store'), native(30, 'panic', 'panic')],
            console: [consoleEntry(20, 'log', 'App'), consoleEntry(30, 'error', 'Synthetic Plugin'), consoleEntry(40, 'debug', 'App')],
        })
        await expect(read()).resolves.toEqual({
            entries: [
                { tsMs: 10, log: 'error', level: 'warn', source: 'persistent_store', message: 'persistent_store 10' },
                { tsMs: 20, log: 'console', level: 'log', source: 'App', message: 'App 20' },
                { tsMs: 30, log: 'error', level: 'panic', source: 'panic', message: 'panic 30' },
                { tsMs: 30, log: 'console', level: 'error', source: 'Synthetic Plugin', message: 'Synthetic Plugin 30' },
                { tsMs: 40, log: 'console', level: 'debug', source: 'App', message: 'App 40' },
            ],
            truncated: false,
        })
    })

    it('filters by level, counting a panic as an error, and by source', async () => {
        const { read } = reader({
            native: [native(1, 'info', 'startup'), native(2, 'panic', 'panic'), native(3, 'error', 'sync')],
            console: [consoleEntry(4, 'error', 'App'), consoleEntry(5, 'warn', 'Synthetic Plugin'), consoleEntry(6, 'error', 'Synthetic Plugin')],
        })
        expect(stamps((await read({ levels: ['error'] }))!.entries)).toEqual([2, 3, 4, 6])
        expect(stamps((await read({ levels: ['info', 'warn'] }))!.entries)).toEqual([1, 5])
        expect(stamps((await read({ sources: ['Synthetic Plugin', 'sync'] }))!.entries)).toEqual([3, 5, 6])
        expect(stamps((await read({ levels: ['error'], sources: ['Synthetic Plugin'] }))!.entries)).toEqual([6])
    })

    it('returns the newest entries that fit without after, and marks the older ones left out', async () => {
        const console = Array.from({ length: 8 }, (_, index) => consoleEntry(index + 1, 'log', 'App'))
        const { read } = reader({ native: [], console })
        await expect(read({ limit: 3 })).resolves.toMatchObject({ truncated: true })
        expect(stamps((await read({ limit: 3 }))!.entries)).toEqual([6, 7, 8])
        expect(stamps((await read({ limit: 8 }))!.entries)).toEqual([1, 2, 3, 4, 5, 6, 7, 8])
        expect((await read({ limit: 8 }))!.truncated).toBe(false)
    })

    it('pages forward with after without losing entries that share a millisecond', async () => {
        const console = [
            consoleEntry(1, 'log', 'App'), consoleEntry(2, 'log', 'App'),
            consoleEntry(3, 'log', 'App', 'first at 3'), consoleEntry(3, 'log', 'App', 'second at 3'),
            consoleEntry(4, 'log', 'App'),
        ]
        const { read } = reader({ native: [native(3, 'error', 'sync', 'native at 3')], console })
        const first = (await read({ after: 0, limit: 3 }))!
        // The millisecond 3 holds three entries, which do not fit after 1 and 2.
        expect(first).toMatchObject({ truncated: true })
        expect(stamps(first.entries)).toEqual([1, 2])
        const second = (await read({ after: 2, limit: 3 }))!
        expect(second.entries.map((entry) => entry.message)).toEqual(['native at 3', 'first at 3', 'second at 3'])
        expect(second.truncated).toBe(true)
        const third = (await read({ after: 3, limit: 3 }))!
        expect(third).toEqual({ entries: [expect.objectContaining({ tsMs: 4 })], truncated: false })
    })

    it('returns the first millisecond after the cursor whole even past limit, so the next call misses nothing', async () => {
        const console = [
            ...Array.from({ length: 5 }, (_, index) => consoleEntry(7, 'log', 'App', `burst ${index}`)),
            consoleEntry(8, 'log', 'App', 'after the burst'),
        ]
        const { read } = reader({ native: [], console })
        const answer = (await read({ after: 0, limit: 2 }))!
        expect(answer.entries.map((entry) => entry.message)).toEqual(['burst 0', 'burst 1', 'burst 2', 'burst 3', 'burst 4'])
        expect(answer.truncated).toBe(true)
        expect((await read({ after: 7, limit: 2 }))!).toEqual({ entries: [expect.objectContaining({ message: 'after the burst' })], truncated: false })
    })

    it('pages through error log entries of one millisecond within maxBytes, each once and whole', async () => {
        const burst = Array.from({ length: 16 }, (_, index) => native(50, 'error', 'sync', `failure ${index}`))
        const { read } = reader({ native: burst, console: [] })
        const messages: string[] = []
        let after = 0
        for (let call = 0; call < 16; call++) {
            const answer = (await read({ after, maxBytes: 1024 }))!
            expect(answerBytes(answer)).toBeLessThanOrEqual(1024)
            expect(answer.entries.every((entry) => !entry.partial)).toBe(true)
            messages.push(...answer.entries.map((entry) => entry.message))
            if (!answer.truncated) break
            after = answer.entries.at(-1)!.tsMs
        }
        expect(messages).toEqual(burst.map((entry) => entry.message))
    })

    it('cuts the messages of entries that cannot fit whole, so neither cut stops at them', async () => {
        const large = (tsMs: number, label: string) => consoleEntry(tsMs, 'error', 'App', `${label} ${'가'.repeat(6000)}`)
        const { read } = reader({ native: [], console: [consoleEntry(1, 'log', 'App', 'small'), large(2, 'newest')] })
        const newest = (await read())!
        expect(answerBytes(newest)).toBeLessThanOrEqual(16 * 1024)
        expect(newest).toMatchObject({ entries: [{ tsMs: 2, partial: true }], truncated: true })
        expect(newest.entries[0].message.startsWith('newest 가')).toBe(true)
        expect((await read({ after: 1 }))!).toMatchObject({ entries: [{ tsMs: 2, partial: true }], truncated: false })

        const burst = reader({ native: [], console: [large(5, 'one'), large(5, 'two'), large(5, 'three'), consoleEntry(9, 'log', 'App', 'later')] })
        const first = (await burst.read({ after: 0 }))!
        expect(answerBytes(first)).toBeLessThanOrEqual(16 * 1024)
        expect(first.entries.map((entry) => [entry.message.split(' ')[0], entry.partial])).toEqual([['one', true], ['two', true], ['three', true]])
        expect(first.truncated).toBe(true)
        expect((await burst.read({ after: 5 }))!.entries.map((entry) => entry.message)).toEqual(['later'])
    })

    it('keeps the answer within maxBytes', async () => {
        const console = Array.from({ length: 40 }, (_, index) => consoleEntry(index, 'log', 'App', 'é'.repeat(300)))
        const { read } = reader({ native: [], console })
        const answer = (await read({ maxBytes: 4096 }))!
        expect(answerBytes(answer)).toBeLessThanOrEqual(4096)
        expect(answer.truncated).toBe(true)
        expect(answer.entries.length).toBeGreaterThan(0)
        expect(stamps(answer.entries).at(-1)).toBe(39)
        // The next entry would not have fit.
        const older = console[39 - answer.entries.length]
        const oneMore = { ...answer, entries: [{ tsMs: older.tsMs, log: 'console', level: older.level, source: older.source, message: older.message }, ...answer.entries] }
        expect(answerBytes(oneMore)).toBeGreaterThan(4096)
    })

    it('answers null when fetchLogs is refused and asks for nothing at limit 0', async () => {
        const refused = reader({ native: [native(1, 'error', 'sync')], console: [], granted: false })
        await expect(refused.read()).resolves.toBeNull()
        const probe = reader({ native: [native(1, 'error', 'sync')], console: [], granted: false })
        await expect(probe.read({ limit: 0 })).resolves.toEqual({ entries: [], truncated: false })
        expect(probe.askedFor).toEqual([])
    })

    it('leaves the current millisecond for the next call, so an entry added later in it is not skipped', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(1_000)
        const log = [native(999, 'error', 'sync'), native(1_000, 'error', 'sync', 'first')]
        const { read } = reader({ native: log, console: [] })
        await expect(read({ after: 0 }).then((answer) => answer?.entries.map((entry) => entry.message))).resolves.toEqual(['sync 999'])
        log.push(native(1_000, 'error', 'sync', 'second'))
        vi.setSystemTime(1_001)
        await expect(read({ after: 999 }).then((answer) => answer?.entries.map((entry) => entry.message))).resolves.toEqual(['first', 'second'])
    })

    it('leaves what is written during a slow read for the next call, so the cursor does not pass it', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(100_000)
        const logged: ConsoleLogEntry[] = []
        const { read } = reader({
            console: logged,
            readNativeLog: async () => {
                if (!logged.length) {
                    // The read takes 1.2 seconds, in which the app logs twice.
                    logged.push(consoleEntry(100_020, 'error', 'App', 'early'), consoleEntry(101_050, 'log', 'App', 'late'))
                    vi.setSystemTime(101_200)
                }
                return []
            },
        })
        const first = (await read({ after: 0 }))!
        const second = (await read({ after: first.entries.at(-1)?.tsMs ?? 0 }))!
        expect([...first.entries, ...second.entries].map((entry) => entry.message)).toEqual(['early', 'late'])
    })

    it('still returns console entries once the clock is set back past their times', async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(100_000)
        consoleLog.append('log', 'App', 'before the set-back')
        vi.setSystemTime(40_000)
        consoleLog.append('error', 'App', 'after the set-back')
        const { read } = reader({ native: [] })
        const messages = async () => (await read())!.entries.map((entry) => entry.message)
        expect(await messages()).toEqual(['before the set-back', 'after the set-back'])
        consoleLog.clear()
        consoleLog.append('error', 'App', 'after clearing')
        expect(await messages()).toEqual(['after clearing'])
    })

    it('reads the live console log, which clearing empties, and no error log on the web build', async () => {
        consoleLog.append('warn', 'App', 'from the app', 5)
        consoleLog.append('log', 'Synthetic Plugin', 'from a plugin', 6)
        const { read } = reader()
        await expect(read()).resolves.toEqual({
            entries: [
                { tsMs: 5, log: 'console', level: 'warn', source: 'App', message: 'from the app' },
                { tsMs: 6, log: 'console', level: 'log', source: 'Synthetic Plugin', message: 'from a plugin' },
            ],
            truncated: false,
        })
        expect(mocks.invoke).not.toHaveBeenCalled()
        consoleLog.clear()
        await expect(read()).resolves.toEqual({ entries: [], truncated: false })
    })

    it('reads the whole native error log ring on native targets', async () => {
        mocks.platform = { runtime: 'tauri', os: 'windows' }
        mocks.invoke.mockImplementation(async (command: string, args: { limit: number }) =>
            command === 'native_log_tail' && args.limit >= 1000 ? [native(1, 'error', 'sync')] : [])
        const { read } = reader({ console: [] })
        await expect(read()).resolves.toEqual({
            entries: [{ tsMs: 1, log: 'error', level: 'error', source: 'sync', message: 'sync 1' }],
            truncated: false,
        })
    })

    it('rejects malformed options before asking', async () => {
        const { read, askedFor } = reader({ native: [], console: [] })
        for (const options of [
            [], 'all', { after: Number.NaN }, { levels: [] }, { levels: ['trace'] }, { sources: [1] },
            { limit: -1 }, { limit: 1.5 }, { limit: 1001 }, { maxBytes: 10 }, { maxBytes: 70_000 }, { signal: {} },
            { limt: 0 },
        ]) {
            await expect(read(options), JSON.stringify(options)).rejects.toThrow(TypeError)
        }
        expect(askedFor).toEqual([])
    })

    it('rejects once the call or the plugin is aborted', async () => {
        const controller = new AbortController()
        controller.abort()
        await expect(reader({ native: [], console: [] }).read({ signal: controller.signal }))
            .rejects.toMatchObject({ name: 'AbortError' })
        const lifetime = new AbortController()
        const unloading = reader({ native: [], console: [], lifetime })
        lifetime.abort()
        await expect(unloading.read()).rejects.toMatchObject({ name: 'AbortError' })

        // Also while the permission prompt is still open.
        const prompting = new AbortController()
        const waiting = reader({ native: [], console: [], permission: () => new Promise<boolean>(() => {}) })
            .read({ signal: prompting.signal })
        prompting.abort()
        await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    })
})
