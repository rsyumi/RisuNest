import { invoke } from '@tauri-apps/api/core'
import { abortReason, joinAbortSignals, untilAborted } from '../abortSignals'
import { isTauri } from '../platform'
import { appLock } from '../appLock/appLock.svelte'
import { waitForDisplayRendersIdle } from '../process/displayRenderActivity'
import { isPlainJsonObject, throwIfAborted } from './risunestHostContext'
import type { NormalizedRegion, RisunestScreenContext } from './risunestScreenContext'
import { risunestScreenError } from './risunestScreenErrors'

// risunestCaptureScreen: an image of the app screen as the device shows it, through the
// platform's webview snapshot.

/** PNG of exactly `region` of the webview's visible area, or of the whole area for null. */
export type ScreenSnapshotSource = (region: NormalizedRegion | null) => Promise<Blob>

export const SCREEN_CAPTURE_COMMAND = 'screen_capture_snapshot'

export const defaultScreenSnapshot: ScreenSnapshotSource = async (region) => {
    let bytes: ArrayBuffer | ArrayBufferView | number[]
    try {
        bytes = await invoke<ArrayBuffer | ArrayBufferView | number[]>(SCREEN_CAPTURE_COMMAND, { region })
    } catch (error) {
        const reason = typeof error === 'string' ? error : error instanceof Error ? error.message : String(error)
        if (reason === 'capture-unsupported') throw risunestScreenError('captureUnsupported')
        throw risunestScreenError('captureFailed', reason.slice(0, 200))
    }
    const data = Array.isArray(bytes) ? new Uint8Array(bytes)
        : ArrayBuffer.isView(bytes) ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength).slice()
        : new Uint8Array(bytes)
    return new Blob([data], { type: 'image/png' })
}

export interface ScreenCaptureResult {
    mimeType: 'image/jpeg' | 'image/png'
    base64: string
    width: number
    height: number
    region: { x: number; y: number; width: number; height: number }
    scale: number
    clipped: boolean
    settled: boolean
    callerWindow: { x: number; y: number; width: number; height: number } | null
}

const DEFAULT_MAX_EDGE = 1536
const MIN_MAX_EDGE = 256
const MAX_MAX_EDGE = 4096
const DEFAULT_JPEG_QUALITY = 0.85
const RERENDER_WAIT_MS = 5_000
const SNAPSHOT_LIMIT_MS = 5_000
// A screen in the background draws no frame; the visibility check after the wait answers for it.
const FRAME_WAIT_LIMIT_MS = 1_000
const OPTION_NAMES = new Set(['maxEdge', 'format', 'quality', 'signal'])

interface CaptureOptions {
    maxEdge: number
    format: 'jpeg' | 'png'
    quality: number
    signal: AbortSignal | undefined
}

function readOptions(options: unknown): CaptureOptions {
    const input = options === undefined ? {} : options
    if (!isPlainJsonObject(input)) throw new TypeError('options must be an object')
    for (const key of Object.keys(input)) {
        if (!OPTION_NAMES.has(key)) throw new TypeError(`Unknown option: ${key}`)
    }
    const { maxEdge = DEFAULT_MAX_EDGE, format = 'jpeg', quality = DEFAULT_JPEG_QUALITY } = input
    if (typeof maxEdge !== 'number' || !Number.isInteger(maxEdge) || maxEdge < MIN_MAX_EDGE || maxEdge > MAX_MAX_EDGE) {
        throw new TypeError(`maxEdge must be an integer from ${MIN_MAX_EDGE} to ${MAX_MAX_EDGE}`)
    }
    if (format !== 'jpeg' && format !== 'png') throw new TypeError("format must be 'jpeg' or 'png'")
    if (typeof quality !== 'number' || !(quality >= 0 && quality <= 1)) throw new TypeError('quality must be a number from 0 to 1')
    const { signal } = input
    if (signal !== undefined && !(signal instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal')
    return { maxEdge, format, quality, signal: signal as AbortSignal | undefined }
}

function requireVisibleAndUnlocked(): void {
    if (document.visibilityState !== 'visible') throw risunestScreenError('notVisible', 'the app is in the background')
    if (appLock.gated) throw risunestScreenError('appLocked')
}

// One capture runs at a time across every plugin; later ones wait their turn.
let captureTail: Promise<void> = Promise.resolve()

async function takeCaptureTurn(signal: AbortSignal): Promise<() => void> {
    let release!: () => void
    const turn = new Promise<void>((resolve) => { release = resolve })
    const previous = captureTail
    captureTail = previous.then(() => turn)
    try {
        await untilAborted(previous, signal)
    } catch (error) {
        release()
        throw error
    }
    return release
}

/** Resolves after the next frame has been drawn, or once a frame takes too long. */
function nextRenderedFrame(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        let frame: number | undefined
        const finish = (error?: unknown) => {
            clearTimeout(limit)
            if (frame !== undefined) cancelAnimationFrame(frame)
            signal.removeEventListener('abort', onAbort)
            document.removeEventListener('visibilitychange', onVisibility)
            if (error === undefined) resolve()
            else reject(error)
        }
        const onAbort = () => finish(abortReason(signal))
        const onVisibility = () => {
            if (document.visibilityState !== 'visible') finish(risunestScreenError('notVisible', 'the app is in the background'))
        }
        const limit = setTimeout(() => finish(), FRAME_WAIT_LIMIT_MS)
        signal.addEventListener('abort', onAbort, { once: true })
        document.addEventListener('visibilitychange', onVisibility)
        // The first callback runs before the next frame is drawn, the second once it has been.
        frame = requestAnimationFrame(() => {
            frame = requestAnimationFrame(() => {
                frame = undefined
                finish()
            })
        })
    })
}

interface CaptureArea {
    /** Viewport CSS pixels. */
    rect: { x: number; y: number; width: number; height: number }
    normalized: NormalizedRegion | null
    clipped: boolean
}

/**
 * The viewport in CSS pixels. innerWidth and innerHeight round it to whole pixels, which moves a
 * region by a device pixel or two at a fractional pixel ratio. The visual viewport keeps the
 * fraction but leaves out a classic scrollbar, which the snapshot shows, so it counts only where
 * the two differ by less than a pixel.
 */
function viewportSize(): { width: number; height: number } {
    const visual = window.visualViewport
    const exact = (rounded: number, length: number | undefined) =>
        length !== undefined && Number.isFinite(length) && Math.abs(length - rounded) < 1 ? length : rounded
    return {
        width: exact(window.innerWidth, visual ? visual.width * visual.scale : undefined),
        height: exact(window.innerHeight, visual ? visual.height * visual.scale : undefined),
    }
}

function captureArea(target: HTMLElement | null): CaptureArea {
    const { width: viewportWidth, height: viewportHeight } = viewportSize()
    if (!target) {
        return { rect: { x: 0, y: 0, width: viewportWidth, height: viewportHeight }, normalized: null, clipped: false }
    }
    const box = target.getBoundingClientRect()
    const left = Math.min(Math.max(box.left, 0), viewportWidth)
    const right = Math.min(Math.max(box.right, 0), viewportWidth)
    const top = Math.min(Math.max(box.top, 0), viewportHeight)
    const bottom = Math.min(Math.max(box.bottom, 0), viewportHeight)
    if (!target.isConnected || right - left <= 0 || bottom - top <= 0) {
        throw risunestScreenError('notVisible', 'the target is not on the visible screen')
    }
    const x = left / viewportWidth
    const y = top / viewportHeight
    return {
        rect: { x: left, y: top, width: right - left, height: bottom - top },
        normalized: {
            x,
            y,
            width: Math.min((right - left) / viewportWidth, 1 - x),
            height: Math.min((bottom - top) / viewportHeight, 1 - y),
        },
        clipped: left > box.left || right < box.right || top > box.top || bottom < box.bottom,
    }
}

function callerWindowIn(iframe: HTMLIFrameElement, area: CaptureArea['rect'], scale: number): ScreenCaptureResult['callerWindow'] {
    if (!iframe.isConnected) return null
    const box = iframe.getBoundingClientRect()
    const left = Math.max(box.left, area.x)
    const right = Math.min(box.right, area.x + area.width)
    const top = Math.max(box.top, area.y)
    const bottom = Math.min(box.bottom, area.y + area.height)
    if (right - left <= 0 || bottom - top <= 0) return null
    const x = Math.round((left - area.x) * scale)
    const y = Math.round((top - area.y) * scale)
    return {
        x,
        y,
        width: Math.round((right - area.x) * scale) - x,
        height: Math.round((bottom - area.y) * scale) - y,
    }
}

function snapshotWithin(snapshot: ScreenSnapshotSource, region: NormalizedRegion | null, signal: AbortSignal): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
        const finish = (settle: () => void) => {
            clearTimeout(limit)
            signal.removeEventListener('abort', onAbort)
            document.removeEventListener('visibilitychange', onVisibility)
            settle()
        }
        const onAbort = () => finish(() => reject(abortReason(signal)))
        // A screen sent to the background draws nothing more, so its snapshot is not waited for.
        const onVisibility = () => {
            if (document.visibilityState !== 'visible') {
                finish(() => reject(risunestScreenError('notVisible', 'the app is in the background')))
            }
        }
        // A snapshot that answers after this is dropped.
        const limit = setTimeout(
            () => finish(() => reject(risunestScreenError('captureFailed', 'the platform snapshot took too long'))),
            SNAPSHOT_LIMIT_MS,
        )
        signal.addEventListener('abort', onAbort, { once: true })
        document.addEventListener('visibilitychange', onVisibility)
        let taken: Promise<Blob>
        try {
            taken = Promise.resolve(snapshot(region))
        } catch (error) {
            taken = Promise.reject(error)
        }
        taken.then(
            (blob) => finish(() => resolve(blob)),
            (error) => finish(() => reject(
                error instanceof Error && (error.name === 'captureUnsupported' || error.name === 'captureFailed')
                    ? error
                    : risunestScreenError('captureFailed'),
            )),
        )
    })
}

function encodeCanvas(canvas: HTMLCanvasElement, mimeType: string, quality: number): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
            if (blob) resolve(blob)
            else reject(risunestScreenError('captureFailed', 'the image could not be encoded'))
        }, mimeType, quality)
    })
}

function toBase64(bytes: Uint8Array): string {
    let binary = ''
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
    }
    return btoa(binary)
}

export function createRisunestScreenCapture(context: RisunestScreenContext & { snapshot?: ScreenSnapshotSource }) {
    const snapshot = context.snapshot ?? defaultScreenSnapshot
    return {
        async captureScreen(target?: unknown, options?: unknown): Promise<ScreenCaptureResult | null> {
            const element = target === undefined || target === null ? null : context.resolveElement(target)
            if ((target !== undefined && target !== null) && !element) {
                throw new TypeError('target must be an element from getRootDocument')
            }
            const { maxEdge, format, quality, signal: callerSignal } = readOptions(options)
            if (!isTauri) throw risunestScreenError('captureUnsupported', 'the web build cannot capture the screen')
            const linked = joinAbortSignals([callerSignal, context.lifetimeSignal])
            const signal = linked.signal
            try {
                throwIfAborted(signal)
                requireVisibleAndUnlocked()
                const granted = await untilAborted(context.hasScreenCapturePermission(), signal)
                if (!granted) return null
                requireVisibleAndUnlocked()

                const release = await takeCaptureTurn(signal)
                try {
                    const settled = await waitForDisplayRendersIdle({ timeoutMs: RERENDER_WAIT_MS, signal })
                    await nextRenderedFrame(signal)
                    throwIfAborted(signal)
                    requireVisibleAndUnlocked()
                    const area = captureArea(element)
                    const blob = await snapshotWithin(snapshot, area.normalized, signal)
                    throwIfAborted(signal)

                    let bitmap: ImageBitmap
                    try {
                        bitmap = await createImageBitmap(blob)
                    } catch {
                        throw risunestScreenError('captureFailed', 'the platform snapshot is not an image')
                    }
                    const canvas = document.createElement('canvas')
                    try {
                        throwIfAborted(signal)
                        const factor = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height))
                        canvas.width = Math.max(1, Math.round(bitmap.width * factor))
                        canvas.height = Math.max(1, Math.round(bitmap.height * factor))
                        const drawing = canvas.getContext('2d')
                        if (!drawing) throw risunestScreenError('captureFailed', 'the image could not be drawn')
                        drawing.imageSmoothingQuality = 'high'
                        drawing.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
                        bitmap.close()
                        const mimeType = format === 'png' ? 'image/png' : 'image/jpeg'
                        const encoded = await encodeCanvas(canvas, mimeType, quality)
                        throwIfAborted(signal)
                        const bytes = new Uint8Array(await encoded.arrayBuffer())
                        throwIfAborted(signal)
                        // Image pixels per CSS pixel, from the snapshot's width over the area it shows.
                        const scale = canvas.width / area.rect.width
                        return {
                            mimeType,
                            base64: toBase64(bytes),
                            width: canvas.width,
                            height: canvas.height,
                            region: area.rect,
                            scale,
                            clipped: area.clipped,
                            settled,
                            callerWindow: callerWindowIn(context.iframe, area.rect, scale),
                        }
                    } finally {
                        bitmap.close()
                        canvas.width = 0
                        canvas.height = 0
                    }
                } finally {
                    release()
                }
            } finally {
                linked.dispose()
            }
        },
    }
}
