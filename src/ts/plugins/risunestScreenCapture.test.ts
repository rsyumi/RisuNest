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
import { PAGE_HIDDEN_EVENT } from '../pageVisibility'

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
    return { capture, asked, element, iframe }
}

/** Lets a capture decode and encode a platform image of this size, which happy-dom cannot. Returns the undo. */
function decodeImagesAs(width: number, height: number): () => void {
    vi.stubGlobal('createImageBitmap', async () => ({ width, height, close() {} }))
    const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage() {} } as unknown as CanvasRenderingContext2D)
    const encode = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['jpeg'])))
    return () => {
        context.mockRestore()
        encode.mockRestore()
        vi.unstubAllGlobals()
    }
}

/** Sets window properties for the callback and puts the originals back afterwards. */
async function withWindow(values: Record<string, unknown>, callback: () => Promise<void>) {
    const originals = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(window, key)] as const)
    for (const [key, value] of Object.entries(values)) Object.defineProperty(window, key, { configurable: true, value })
    try {
        await callback()
    } finally {
        for (const [key, descriptor] of originals) {
            if (descriptor) Object.defineProperty(window, key, descriptor)
            else delete (window as unknown as Record<string, unknown>)[key]
        }
    }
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
        // A page the app shell keeps visible only for the always-keep-running option is in the background too.
        const shell = (hidden: boolean) => window.dispatchEvent(new CustomEvent(PAGE_HIDDEN_EVENT, { detail: { hidden } }))
        shell(true)
        try {
            const { capture, asked } = captureFor()
            await expect(capture.captureScreen()).rejects.toMatchObject({ name: 'notVisible' })
            expect(asked).not.toHaveBeenCalled()
        } finally {
            shell(false)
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

describe('risunestCaptureScreen snapshot', () => {
    // Readings measured in the apps: an Android webview 1080 x 2088 pixels at 2.75, and Windows at
    // 1.5, whose visual viewport width is a float32. Neither page can read its exact CSS size.
    test.each([
        ['Android', { innerWidth: 393, innerHeight: 760, devicePixelRatio: 2.75, visualViewport: { width: 393.0909, height: 760, scale: 1 } },
            { x: 322 / 2.75, y: 908 / 2.75, width: 160, height: 100 }, [322, 908, 762, 1183]],
        ['Windows at 1.5', { innerWidth: 1707, innerHeight: 913, devicePixelRatio: 1.5, visualViewport: { width: 1707.3333740234375, height: 913.3333129882812, scale: 1 } },
            { x: 1587, y: 101, width: 120, height: 90 }, [2381, 152, 2561, 287]],
    ])('sends the target box in CSS pixels with the pixel ratio, which put its edges on the pixels %s draws', async (_name, readings, box, edges) => {
        vi.useFakeTimers()
        const sent: Array<{ region: { x: number; y: number; width: number; height: number } | null; pixelRatio: number }> = []
        const { capture, element } = captureFor({
            snapshot: async (region, pixelRatio) => {
                sent.push({ region, pixelRatio })
                throw risunestScreenError('captureFailed', 'synthetic')
            },
        })
        element.getBoundingClientRect = () => DOMRect.fromRect(box)
        await withWindow(readings, async () => {
            const result = capture.captureScreen('element')
            void result.catch(() => {})
            await vi.advanceTimersByTimeAsync(1_100)
            await expect(result).rejects.toMatchObject({ name: 'captureFailed' })
        })
        const [{ region, pixelRatio }] = sent
        // Each platform rounds the product once, as the page draws the box.
        const pixel = (css: number) => Math.round(css * pixelRatio)
        expect([pixel(region!.x), pixel(region!.y), pixel(region!.x + region!.width), pixel(region!.y + region!.height)]).toEqual(edges)
    })

    test('maps a pinch-zoomed screen onto the page and places the caller window where it was when the screen was taken', async () => {
        vi.useFakeTimers()
        const sent: unknown[] = []
        let callerBox = DOMRect.fromRect({ x: 420, y: 230, width: 40, height: 30 })
        const { capture, element, iframe } = captureFor({
            snapshot: async (region) => {
                sent.push(region)
                // The caller's window moves while the image is made.
                callerBox = DOMRect.fromRect({ x: 0, y: 0, width: 40, height: 30 })
                return new Blob(['png'])
            },
        })
        document.body.append(iframe)
        iframe.getBoundingClientRect = () => callerBox
        element.getBoundingClientRect = () => DOMRect.fromRect({ x: 400, y: 200, width: 100, height: 100 })
        // The platform's image of the region: 200 screen pixels a side at 2 image pixels each.
        const restore = decodeImagesAs(400, 400)
        try {
            await withWindow({
                innerWidth: 1280, innerHeight: 720, devicePixelRatio: 2,
                visualViewport: { offsetLeft: 350, offsetTop: 150, width: 640, height: 360, scale: 2 },
            }, async () => {
                const result = capture.captureScreen('element', { maxEdge: 4096 })
                await vi.advanceTimersByTimeAsync(1_100)
                const answer = await result
                expect(sent).toEqual([{ x: 100, y: 100, width: 200, height: 200 }])
                // A page box minus region, times scale, lands on its image pixels.
                expect(answer).toMatchObject({
                    width: 400, height: 400, region: { x: 400, y: 200, width: 100, height: 100 }, scale: 4,
                    callerWindow: { x: 80, y: 120, width: 160, height: 120 },
                })
            })
        } finally {
            restore()
        }
    })

    test('leaves out the part of the viewport a screen keyboard covers', async () => {
        vi.useFakeTimers()
        const sent: unknown[] = []
        const { capture, element } = captureFor({ snapshot: async (region) => { sent.push(region); return new Blob(['png']) } })
        // The image of a 100 by 30 region at 2 image pixels each.
        const restore = decodeImagesAs(200, 60)
        try {
            await withWindow({
                innerWidth: 400, innerHeight: 700, devicePixelRatio: 2,
                visualViewport: { offsetLeft: 0, offsetTop: 0, width: 400, height: 380, scale: 1 },
            }, async () => {
                element.getBoundingClientRect = () => DOMRect.fromRect({ x: 20, y: 500, width: 100, height: 50 })
                const covered = capture.captureScreen('element')
                void covered.catch(() => {})
                await vi.advanceTimersByTimeAsync(1_100)
                await expect(covered).rejects.toMatchObject({ name: 'notVisible' })
                expect(sent).toEqual([])
                element.getBoundingClientRect = () => DOMRect.fromRect({ x: 20, y: 350, width: 100, height: 60 })
                const cut = capture.captureScreen('element', { maxEdge: 4096 })
                await vi.advanceTimersByTimeAsync(1_100)
                await expect(cut).resolves.toMatchObject({ region: { x: 20, y: 350, width: 100, height: 30 }, clipped: true })
                expect(sent).toEqual([{ x: 20, y: 350, width: 100, height: 30 }])
                const whole = capture.captureScreen(null, { maxEdge: 4096 })
                await vi.advanceTimersByTimeAsync(1_100)
                await whole
                expect(sent.at(-1)).toEqual({ x: 0, y: 0, width: 400, height: 380 })
            })
            // A visual viewport a fraction of a pixel under the window's rounded size has no keyboard over it.
            await withWindow({
                innerWidth: 400, innerHeight: 700, devicePixelRatio: 2.75,
                visualViewport: { offsetLeft: 0, offsetTop: 0, width: 399.6364, height: 699.6364, scale: 1 },
            }, async () => {
                const whole = capture.captureScreen(null, { maxEdge: 4096 })
                await vi.advanceTimersByTimeAsync(1_100)
                await whole
            })
            expect(sent.at(-1)).toBeNull()
        } finally {
            restore()
        }
    })

    test('rejects with notVisible once the app goes to the background during the snapshot, and so does every capture queued behind it', async () => {
        vi.useFakeTimers()
        let requested = false
        const result = captureFor({ snapshot: () => { requested = true; return deferred<Blob>().promise } }).capture.captureScreen()
        const queued = captureFor({ snapshot: async () => { throw new Error('unreachable') } }).capture.captureScreen()
        const outcomes: unknown[] = [undefined, undefined]
        void result.catch((error) => { outcomes[0] = error })
        void queued.catch((error) => { outcomes[1] = error })
        await vi.advanceTimersByTimeAsync(1_100)
        expect(requested).toBe(true)
        const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
        try {
            document.dispatchEvent(new Event('visibilitychange'))
            // Well before the frame wait of a capture that took its turn in the background would end.
            await vi.advanceTimersByTimeAsync(10)
            expect(outcomes).toMatchObject([{ name: 'notVisible' }, { name: 'notVisible' }])
        } finally {
            visibility.mockRestore()
        }
    })
})

describe('the platform snapshot command', () => {
    test('passes the region and the pixel ratio and returns the PNG bytes', async () => {
        host.invoke.mockResolvedValue(new Uint8Array([137, 80, 78, 71]).buffer)
        const region = { x: 117.5, y: 0, width: 160, height: 100 }
        const blob = await defaultScreenSnapshot(region, 2.75)
        expect(host.invoke).toHaveBeenCalledWith('screen_capture_snapshot', { region, pixelRatio: 2.75 })
        expect(blob.type).toBe('image/png')
        expect([...new Uint8Array(await blob.arrayBuffer())]).toEqual([137, 80, 78, 71])
    })

    test.each([
        ['capture-unsupported', 'captureUnsupported'],
        ['capture-failed', 'captureFailed'],
        ['capture-invalid-region', 'captureFailed'],
        ['capture-outside', 'notVisible'],
    ])('answers %s from the platform as %s', async (reason, code) => {
        host.invoke.mockRejectedValue(reason)
        await expect(defaultScreenSnapshot(null, 1)).rejects.toMatchObject({ name: code })
    })
})
