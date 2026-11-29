import type { Page } from '@playwright/test'
import { test, expect } from './fixture'

// The platform snapshot of the webview, at the device's pixel density, is a page screenshot here.
test.use({
    deviceScaleFactor: 2,
    viewport: { width: 1280, height: 720 },
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko)',
})

const red = 'rgb(255, 0, 0)'
const blue = 'rgb(0, 0, 255)'
const green = 'rgb(0, 128, 0)'
const near = (actual: number[], expected: number[]) => expect(actual.map((value, index) => Math.abs(value - expected[index]) <= 12)).toEqual([true, true, true])

async function installNative(page: Page) {
    await page.exposeFunction('screenCaptureSnapshot', async (clip: { x: number; y: number; width: number; height: number }) =>
        (await page.screenshot({ clip, scale: 'device', caret: 'initial', type: 'png' })).toString('base64'))
    await page.addInitScript(() => {
        let callback = 0
        const snapshots: Array<{ region: unknown; pixelRatio: number; frames: number }> = []
        const native: { snapshots: typeof snapshots; screen?: { width: number; height: number }; wholePoints?: boolean } = { snapshots }
        const page = window as unknown as {
            screenCapture?: { frames(): number }
            screenCaptureSnapshotWindow?: { opened(): void; closed(): void }
            screenCaptureSnapshot(clip: { x: number; y: number; width: number; height: number }): Promise<string>
        }
        Object.assign(window, {
            screenCaptureNative: native,
            __TAURI_INTERNALS__: {
                metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
                transformCallback: () => ++callback,
                invoke: async (command: string, args?: { region: { x: number; y: number; width: number; height: number } | null; pixelRatio: number }) => {
                    if (command === 'screen_capture_snapshot') {
                        snapshots.push({ region: args!.region, pixelRatio: args!.pixelRatio, frames: page.screenCapture?.frames() ?? 0 })
                        // The page screenshot is at the device pixel ratio, so a CSS clip gives the region,
                        // cut at the screen's edge as the platforms cut it.
                        const screen = native.screen ?? { width: innerWidth, height: innerHeight }
                        const asked = args!.region ?? { x: 0, y: 0, width: Infinity, height: Infinity }
                        if (asked.x >= screen.width || asked.y >= screen.height) throw 'capture-outside'
                        const edge = native.wholePoints ? Math.round : (css: number) => css
                        const [left, top] = [edge(asked.x), edge(asked.y)]
                        const region = {
                            x: left,
                            y: top,
                            width: edge(Math.min(asked.x + asked.width, screen.width)) - left,
                            height: edge(Math.min(asked.y + asked.height, screen.height)) - top,
                        }
                        page.screenCaptureSnapshotWindow?.opened()
                        const base64 = await page.screenCaptureSnapshot(region)
                            .finally(() => page.screenCaptureSnapshotWindow?.closed())
                        return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)).buffer
                    }
                    if (command === 'app_lock_check') return { auth: { status: 'unsupported' }, previewSupported: false }
                    if (command === 'app_lock_set_policy') return { active: true, epoch: 0, atMs: 0, departedAtMs: null }
                    if (command === 'app_lock_ready') return true
                    if (command === 'plugin:event|listen') return 1
                    if (command === 'diagnostic_device_info') return { model: 'Synthetic', arch: 'synthetic' }
                    throw new Error(`Unexpected synthetic native command: ${command}`)
                },
            },
        })
    })
}

const snapshots = (page: Page) => page.evaluate(() => window.screenCaptureNative.snapshots.map(({ region, pixelRatio }) => ({ region, pixelRatio })))

test.describe('native screen capture', () => {
    test.beforeEach(async ({ page }) => {
        await installNative(page)
        await page.goto('/screenCapture.html')
        await page.waitForFunction(() => !!window.screenCapture)
    })

    test('captures the visible screen within maxEdge, and region and scale map a box onto the image', async ({ page }) => {
        await page.evaluate((color) => window.screenCapture.place('block', { x: 100, y: 80, width: 200, height: 120 }, color), red)
        const points = [{ x: 200, y: 140 }, { x: 50, y: 50 }]
        const scaled = await page.evaluate((points) => window.screenCapture.capture({ options: { format: 'png' }, points }), points)
        expect(scaled.result).toMatchObject({
            mimeType: 'image/png', width: 1536, height: 864,
            region: { x: 0, y: 0, width: 1280, height: 720 }, clipped: false, settled: true, callerWindow: null,
        })
        expect(scaled.result!.scale).toBeCloseTo(1.2, 5)
        expect(scaled.image).toMatchObject({ decoded: { width: 1536, height: 864 }, signature: [137, 80, 78, 71] })
        near(scaled.image!.pixels[0], [255, 0, 0])
        near(scaled.image!.pixels[1], [255, 255, 255])

        const full = await page.evaluate((points) => window.screenCapture.capture({ options: { maxEdge: 4096 }, points }), points)
        expect(full.result).toMatchObject({ mimeType: 'image/jpeg', width: 2560, height: 1440, scale: 2 })
        expect(full.image!.signature.slice(0, 3)).toEqual([255, 216, 255])
        near(full.image!.pixels[0], [255, 0, 0])
        expect(await snapshots(page)).toEqual([{ region: null, pixelRatio: 2 }, { region: null, pixelRatio: 2 }])
    })

    test('cuts a target to the viewport and rejects one outside it', async ({ page }) => {
        await page.evaluate((color) => window.screenCapture.place('edge', { x: -50, y: 600, width: 200, height: 200 }, color), blue)
        const cut = await page.evaluate(() => window.screenCapture.capture({
            target: 'edge', options: { format: 'png', maxEdge: 4096 }, points: [{ x: 1, y: 601 }, { x: 149, y: 719 }],
        }))
        expect(cut.result).toMatchObject({ region: { x: 0, y: 600, width: 150, height: 120 }, clipped: true, width: 300, height: 240, scale: 2 })
        for (const pixel of cut.image!.pixels) near(pixel, [0, 0, 255])
        expect(await snapshots(page)).toEqual([{ region: { x: 0, y: 600, width: 150, height: 120 }, pixelRatio: 2 }])

        const whole = await page.evaluate(() => {
            window.screenCapture.place('inside', { x: 300, y: 200, width: 100, height: 50 }, 'rgb(0, 0, 0)')
            return window.screenCapture.capture({ target: 'inside', options: { format: 'png' } })
        })
        expect(whole.result).toMatchObject({ region: { x: 300, y: 200, width: 100, height: 50 }, clipped: false, width: 200, height: 100 })

        const outside = await page.evaluate(() => {
            window.screenCapture.place('away', { x: 1400, y: 10, width: 50, height: 50 }, 'rgb(0, 0, 0)')
            return window.screenCapture.capture({ target: 'away' })
        })
        expect(outside.error).toMatchObject({ name: 'notVisible' })
        expect(await snapshots(page)).toHaveLength(2)
    })

    test('reports a target that the screen cuts at an edge inside the page\'s viewport as clipped, and one past that edge as not visible', async ({ page }) => {
        // A screen that ends inside the page's viewport, whose size the page rounds up.
        await page.evaluate((color) => {
            window.screenCaptureNative.screen = { width: 1279, height: 719 }
            window.screenCapture.place('corner', { x: 1180, y: 620, width: 100, height: 100 }, color)
        }, red)
        const corner = await page.evaluate(() => window.screenCapture.capture({ target: 'corner', options: { format: 'png', maxEdge: 4096 } }))
        expect(corner.result).toMatchObject({ region: { x: 1180, y: 620, width: 99, height: 99 }, clipped: true, width: 198, height: 198, scale: 2 })

        const past = await page.evaluate(() => {
            window.screenCapture.place('sliver', { x: 1279.5, y: 10, width: 0.5, height: 20 }, 'rgb(0, 0, 0)')
            return window.screenCapture.capture({ target: 'sliver' })
        })
        expect(past.error).toMatchObject({ name: 'notVisible' })
    })

    test('reports the caller window in image pixels and leaves the screen as it is', async ({ page }) => {
        await page.evaluate((color) => {
            window.screenCapture.placeCallerFrame({ x: 900, y: 400, width: 300, height: 200 })
            window.screenCapture.place('block', { x: 800, y: 300, width: 200, height: 200 }, color)
        }, red)
        const whole = await page.evaluate(() => window.screenCapture.capture({ options: { maxEdge: 4096, format: 'png' }, input: 'synthetic typed value' }))
        expect(whole.result).toMatchObject({ callerWindow: { x: 1800, y: 800, width: 600, height: 400 } })
        expect(whole.screen).toMatchObject({ changes: [], scrolled: false, focusKept: true })

        const element = await page.evaluate(() => window.screenCapture.capture({ target: 'block', options: { maxEdge: 4096, format: 'png' } }))
        expect(element.result).toMatchObject({ callerWindow: { x: 200, y: 200, width: 200, height: 200 } })
    })

    test('rejects while the app lock gates the app', async ({ page }) => {
        expect(await page.evaluate(() => window.screenCapture.lock())).toBe(true)
        const locked = await page.evaluate(() => window.screenCapture.capture({}))
        expect(locked.error).toMatchObject({ name: 'appLocked' })
        expect(await snapshots(page)).toEqual([])
    })

    test('resolves null without a snapshot when the permission is refused', async ({ page }) => {
        const refused = await page.evaluate(() => window.screenCapture.capture({ granted: false }))
        expect(refused.result).toBeNull()
        expect(await snapshots(page)).toEqual([])
    })

    test('waits for a queued re-render and for the next frame before the snapshot', async ({ page }) => {
        const center = [{ x: 200, y: 140 }]
        await page.evaluate((color) => window.screenCapture.place('block', { x: 100, y: 80, width: 200, height: 120 }, color), red)
        const rendered = await page.evaluate(({ center, color }) => {
            window.screenCapture.holdRender('block', color, 300)
            return window.screenCapture.capture({ options: { format: 'png' }, points: center })
        }, { center, color: green })
        expect(rendered.result).toMatchObject({ settled: true })
        near(rendered.image!.pixels[0], [0, 128, 0])

        const restyled = await page.evaluate(({ center, color }) =>
            window.screenCapture.capture({ options: { format: 'png' }, points: center, recolorFirst: { id: 'block', color } }), { center, color: blue })
        near(restyled.image!.pixels[0], [0, 0, 255])
        expect(restyled.screen!.framesBeforeSnapshot).toBeGreaterThanOrEqual(1)
    })

    test('answers settled false when a queued re-render does not finish in about 5 seconds', async ({ page }) => {
        test.setTimeout(30_000)
        const unsettled = await page.evaluate(() => {
            window.screenCapture.holdRender('block', 'rgb(0, 0, 0)')
            return window.screenCapture.capture({ options: { format: 'png' } }).finally(() => window.screenCapture.endRenders())
        })
        expect(unsettled.result).toMatchObject({ settled: false })
    })
})

for (const [platform, userAgent] of [
    ['macOS', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)'],
    ['iOS', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)'],
]) test.describe(`native screen capture on ${platform}`, () => {
    test.use({ userAgent })

    test.beforeEach(async ({ page }) => {
        await installNative(page)
        await page.goto('/screenCapture.html')
        await page.waitForFunction(() => !!window.screenCapture)
    })

    test('keeps a target unclipped when the snapshot snaps its edges to whole points', async ({ page }) => {
        await page.evaluate((color) => {
            window.screenCaptureNative.wholePoints = true
            window.screenCapture.place('block', { x: 300.5, y: 200, width: 100.25, height: 50 }, color)
        }, red)
        const block = await page.evaluate(() => window.screenCapture.capture({ target: 'block', options: { format: 'png' } }))
        expect(block.result).toMatchObject({ region: { x: 300.5, y: 200, width: 100, height: 50 }, clipped: false, width: 200, height: 100 })
    })
})

test('rejects on the web build', async ({ page }) => {
    await page.goto('/screenCapture.html')
    await page.waitForFunction(() => !!window.screenCapture)
    const web = await page.evaluate(() => window.screenCapture.capture({}))
    expect(web.error).toMatchObject({ name: 'captureUnsupported' })
})
