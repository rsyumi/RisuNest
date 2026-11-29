import { createRisunestScreenCapture } from '../../src/ts/plugins/risunestScreenCapture'
import { appLock } from '../../src/ts/appLock/appLock.svelte'
import { createPinRecord, defaultAppLockRecord } from '../../src/ts/appLock/record'
import { beginDisplayRender } from '../../src/ts/process/displayRenderActivity'

type Box = { x: number; y: number; width: number; height: number }
type Point = { x: number; y: number }

// Frames drawn so far, which the synthetic snapshot command records when it is asked.
let frames = 0
const countFrame = () => { frames++; requestAnimationFrame(countFrame) }
requestAnimationFrame(countFrame)

const callerFrame = document.createElement('iframe')
callerFrame.style.position = 'fixed'
callerFrame.style.display = 'none'
document.body.append(callerFrame)

function place(id: string, box: Box, color: string) {
    let element = document.getElementById(id)
    if (!element) {
        element = document.createElement('div')
        element.id = id
        element.className = 'block'
        document.body.append(element)
    }
    Object.assign(element.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px`, background: color })
}

async function samplePixels(base64: string, mimeType: string, region: Box, scale: number, points: Point[]) {
    const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
    const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }))
    try {
        const canvas = document.createElement('canvas')
        canvas.width = bitmap.width
        canvas.height = bitmap.height
        const drawing = canvas.getContext('2d')!
        drawing.drawImage(bitmap, 0, 0)
        return {
            decoded: { width: bitmap.width, height: bitmap.height },
            signature: [...bytes.slice(0, 4)],
            pixels: points.map(({ x, y }) => [...drawing.getImageData(Math.floor((x - region.x) * scale), Math.floor((y - region.y) * scale), 1, 1).data].slice(0, 3)),
        }
    } finally {
        bitmap.close()
    }
}

const pendingRenders: Array<() => void> = []

export const screenCapture = {
    place,
    placeCallerFrame(box: Box) {
        Object.assign(callerFrame.style, { display: 'block', left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` })
    },
    async lock() {
        const record = JSON.stringify({ ...defaultAppLockRecord(), enabled: true, timing: 'immediate', pin: await createPinRecord('123456') })
        await appLock.initialize({ read: () => record, commit: async () => {} })
        return appLock.gated
    },
    /** A shown row's re-render that ends, recoloring `id`, after `ms`, or never without `ms`. */
    holdRender(id: string, color: string, ms?: number) {
        const end = beginDisplayRender()
        pendingRenders.push(end)
        if (ms !== undefined) setTimeout(() => { place(id, document.getElementById(id)!.getBoundingClientRect(), color); end() }, ms)
    },
    endRenders() {
        for (const end of pendingRenders.splice(0)) end()
    },
    async capture(request: {
        target?: string | null
        options?: Record<string, unknown>
        granted?: boolean
        points?: Point[]
        recolorFirst?: { id: string; color: string }
        input?: string
    }) {
        const capture = createRisunestScreenCapture({
            pluginName: 'Synthetic Capture Plugin',
            iframe: callerFrame,
            resolveElement: (value) => (typeof value === 'string' ? document.getElementById(value) : null),
            hasMainDomPermission: async () => true,
            hasScreenCapturePermission: async () => request.granted ?? true,
            hasFetchLogsPermission: async () => true,
            lifetimeSignal: new AbortController().signal,
        })
        let input: HTMLInputElement | null = null
        if (request.input !== undefined) {
            input = document.createElement('input')
            input.value = request.input
            Object.assign(input.style, { position: 'fixed', left: '600px', top: '20px', width: '200px' })
            document.body.append(input)
            input.focus()
        }
        if (request.recolorFirst) {
            const element = document.getElementById(request.recolorFirst.id)!
            element.style.background = request.recolorFirst.color
        }
        const framesAtCall = frames
        const changes: MutationRecord[] = []
        const observer = new MutationObserver((records) => changes.push(...records))
        const observe = () => observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true })
        observe()
        // The page screenshot standing in for the platform snapshot styles the page while it runs.
        window.screenCaptureSnapshotWindow = {
            opened: () => { changes.push(...observer.takeRecords()); observer.disconnect() },
            closed: observe,
        }
        const scroll = { x: scrollX, y: scrollY }
        try {
            const result = await capture.captureScreen(request.target, request.options)
            changes.push(...observer.takeRecords())
            const screen = {
                changes: changes.map((record) => [
                    record.type, record.target.nodeName, record.attributeName ?? '',
                    [...record.addedNodes, ...record.removedNodes].map((node) => node.nodeName).join(','),
                ].join(' ')),
                scrolled: scrollX !== scroll.x || scrollY !== scroll.y,
                focusKept: input ? document.activeElement === input && input.value === request.input : true,
                framesBeforeSnapshot: (window.screenCaptureNative?.snapshots.at(-1)?.frames ?? framesAtCall) - framesAtCall,
            }
            if (!result) return { result: null, screen }
            const { base64, ...answer } = result
            return {
                result: answer,
                image: await samplePixels(base64, result.mimeType, result.region, result.scale, request.points ?? []),
                screen,
            }
        } catch (error) {
            return { error: { name: (error as Error).name, message: (error as Error).message } }
        } finally {
            observer.disconnect()
            window.screenCaptureSnapshotWindow = undefined
            input?.remove()
        }
    },
    frames: () => frames,
}

declare global {
    interface Window {
        screenCapture: typeof screenCapture
        screenCaptureNative: {
            snapshots: Array<{ region: unknown; pixelRatio: number; frames: number }>
            /** The screen's size in CSS pixels where it ends inside the page's viewport. */
            screen?: { width: number; height: number }
            /** Snap snapshot edges to whole CSS pixels, as WebKit on macOS does. */
            wholePoints?: boolean
        }
        screenCaptureSnapshotWindow?: { opened(): void; closed(): void }
    }
}
window.screenCapture = screenCapture
