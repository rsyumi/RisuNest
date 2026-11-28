// @vitest-environment happy-dom

import { afterEach, describe, expect, test, vi } from 'vitest'
import type { PlatformShape } from '../platform.testSupport'

const host = vi.hoisted(() => ({
    platform: { runtime: 'tauri', os: 'windows' } as PlatformShape,
    invoke: vi.fn(),
}))
vi.mock('../platform', async () => (await import('../platform.testSupport')).platformModule(() => host.platform))
vi.mock('@tauri-apps/api/core', async (importOriginal) => ({
    ...await importOriginal<typeof import('@tauri-apps/api/core')>(),
    invoke: host.invoke,
}))

import { createRisunestScreenCapture, defaultScreenSnapshot, type ScreenSnapshotSource } from './risunestScreenCapture'
import { risunestScreenError } from './risunestScreenErrors'

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason: unknown) => void
    const promise = new Promise<T>((done, fail) => {
        resolve = done
        reject = fail
    })
    return { promise, resolve, reject }
}

function captureFor(options: { granted?: boolean; snapshot?: ScreenSnapshotSource; lifetime?: AbortSignal } = {}) {
    const asked = vi.fn(async () => options.granted ?? true)
    const element = document.createElement('div')
    document.body.append(element)
    const iframe = document.createElement('iframe')
    const capture = createRisunestScreenCapture({
        pluginName: 'Synthetic Plugin',
        iframe,
        resolveElement: (value) => (value === 'element' ? element : null),
        hasMainDomPermission: async () => true,
        hasScreenCapturePermission: asked,
        hasFetchLogsPermission: async () => true,
        lifetimeSignal: options.lifetime ?? new AbortController().signal,
        snapshot: options.snapshot ?? (async () => { throw risunestScreenError('captureFailed', 'synthetic') }),
    })
    return { capture, asked }
}

afterEach(() => {
    vi.useRealTimers()
    host.platform = { runtime: 'tauri', os: 'windows' }
    host.invoke.mockReset()
    document.body.replaceChildren()
})

describe('risunestCaptureScreen arguments', () => {
    test.each([
        ['a target that is no element', 'not an element', undefined],
        ['options that are no object', undefined, 'jpeg'],
        ['an unknown option', undefined, { scale: 2 }],
        ['a maxEdge below the range', null, { maxEdge: 255 }],
        ['a maxEdge above the range', null, { maxEdge: 4097 }],
        ['a fractional maxEdge', null, { maxEdge: 1000.5 }],
        ['another format', null, { format: 'webp' }],
        ['a quality above 1', null, { quality: 1.1 }],
        ['a quality that is no number', null, { quality: '0.5' }],
        ['a signal that is no AbortSignal', null, { signal: {} }],
    ])('rejects %s with a TypeError before asking for permission', async (_name, target, options) => {
        const { capture, asked } = captureFor()
        await expect(capture.captureScreen(target, options)).rejects.toBeInstanceOf(TypeError)
        expect(asked).not.toHaveBeenCalled()
    })

    test('accepts the bounds of the documented range', async () => {
        const { capture } = captureFor()
        for (const options of [{ maxEdge: 256, quality: 0 }, { maxEdge: 4096, quality: 1, format: 'png' }]) {
            await expect(capture.captureScreen(null, options)).rejects.toMatchObject({ name: 'captureFailed' })
        }
    })
})

describe('risunestCaptureScreen before the snapshot', () => {
    test('rejects on the web build without asking for permission', async () => {
        host.platform = { runtime: 'web', os: 'windows' }
        const { capture, asked } = captureFor()
        await expect(capture.captureScreen()).rejects.toMatchObject({ name: 'captureUnsupported' })
        expect(asked).not.toHaveBeenCalled()
    })

    test('rejects while the app is in the background without asking for permission', async () => {
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        try {
            const { capture, asked } = captureFor()
            await expect(capture.captureScreen()).rejects.toMatchObject({ name: 'notVisible' })
            expect(asked).not.toHaveBeenCalled()
        } finally {
            visibility.mockRestore()
        }
    })

    test('resolves null and takes no snapshot when the permission is refused', async () => {
        const snapshot = vi.fn<ScreenSnapshotSource>()
        const { capture } = captureFor({ granted: false, snapshot })
        await expect(capture.captureScreen()).resolves.toBeNull()
        expect(snapshot).not.toHaveBeenCalled()
    })
})

describe('risunestCaptureScreen queue', () => {
    test('runs one snapshot at a time across plugins and gives up on a snapshot after about 5 seconds', async () => {
        vi.useFakeTimers()
        const requested: string[] = []
        const first = deferred<Blob>()
        const firstCapture = captureFor({ snapshot: () => { requested.push('first'); return first.promise } }).capture
        const secondCapture = captureFor({
            snapshot: async () => {
                requested.push('second')
                throw risunestScreenError('captureFailed', 'second')
            },
        }).capture

        const firstResult = firstCapture.captureScreen()
        void firstResult.catch(() => {})
        await vi.advanceTimersByTimeAsync(1_100)
        expect(requested).toEqual(['first'])
        const secondResult = secondCapture.captureScreen()
        void secondResult.catch(() => {})
        await vi.advanceTimersByTimeAsync(3_000)
        expect(requested).toEqual(['first'])

        await vi.advanceTimersByTimeAsync(2_000)
        await expect(firstResult).rejects.toMatchObject({ name: 'captureFailed' })
        await vi.advanceTimersByTimeAsync(1_100)
        expect(requested).toEqual(['first', 'second'])
        await expect(secondResult).rejects.toMatchObject({ name: 'captureFailed', message: 'captureFailed: second' })
        // A snapshot that answers after the limit changes nothing.
        first.resolve(new Blob([], { type: 'image/png' }))
        await vi.advanceTimersByTimeAsync(0)
        await expect(firstResult).rejects.toMatchObject({ name: 'captureFailed' })
    })

    test('a waiting capture that is aborted leaves the queue to the next one', async () => {
        vi.useFakeTimers()
        const requested: string[] = []
        const first = deferred<Blob>()
        const firstResult = captureFor({ snapshot: () => { requested.push('first'); return first.promise } }).capture.captureScreen()
        void firstResult.catch(() => {})
        await vi.advanceTimersByTimeAsync(1_100)

        const controller = new AbortController()
        const aborted = captureFor({ snapshot: async () => { requested.push('aborted'); throw new Error('unreachable') } })
            .capture.captureScreen(null, { signal: controller.signal })
        const next = captureFor({ snapshot: async () => { requested.push('next'); throw risunestScreenError('captureFailed', 'next') } })
            .capture.captureScreen()
        void next.catch(() => {})
        await vi.advanceTimersByTimeAsync(0)
        controller.abort(new DOMException('Stopped', 'AbortError'))
        await expect(aborted).rejects.toMatchObject({ name: 'AbortError' })

        first.reject(risunestScreenError('captureFailed', 'first'))
        await expect(firstResult).rejects.toMatchObject({ message: 'captureFailed: first' })
        await vi.advanceTimersByTimeAsync(1_100)
        await expect(next).rejects.toMatchObject({ message: 'captureFailed: next' })
        expect(requested).toEqual(['first', 'next'])
    })

    test('stops when the plugin closes', async () => {
        const lifetime = new AbortController()
        const permission = deferred<boolean>()
        const snapshot = vi.fn<ScreenSnapshotSource>()
        const { capture, asked } = captureFor({ lifetime: lifetime.signal, snapshot })
        asked.mockReturnValueOnce(permission.promise)
        const result = capture.captureScreen()
        await vi.waitFor(() => expect(asked).toHaveBeenCalled())
        lifetime.abort(new DOMException('Closed', 'AbortError'))
        await expect(result).rejects.toMatchObject({ name: 'AbortError' })
        permission.resolve(true)
        expect(snapshot).not.toHaveBeenCalled()
    })
})

describe('the platform snapshot command', () => {
    test('passes the region and returns the PNG bytes', async () => {
        host.invoke.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
        const region = { x: 0.25, y: 0, width: 0.5, height: 1 }
        const blob = await defaultScreenSnapshot(region)
        expect(host.invoke).toHaveBeenCalledWith('screen_capture_snapshot', { region })
        expect(blob.type).toBe('image/png')
        expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([137, 80, 78, 71])
    })

    test.each([
        ['capture-unsupported', 'captureUnsupported'],
        ['capture-failed', 'captureFailed'],
        ['capture-invalid-region', 'captureFailed'],
    ])('answers %s from the platform as %s', async (reason, code) => {
        host.invoke.mockRejectedValue(reason)
        await expect(defaultScreenSnapshot(null)).rejects.toMatchObject({ name: code })
    })
})
