import { readFileSync } from 'node:fs'
import { test, expect } from './fixture'
import type {} from './chatRenderingMain'

test('switching request views keeps the message reached by scrolling in either direction', async ({ page }) => {
    await page.goto('/chatRendering.html')
    await page.evaluate(() => window.chatRendering.showRequest(JSON.stringify({
        messages: Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: 'message ' + i })),
    })))
    const message = (index: number) => page.locator('[data-anchor="' + index + '"]')
    const scrollTo = (index: number) => message(index).evaluate(node => node.scrollIntoView({block:'start'}))
    const atTop = (index: number) => message(index).evaluate(node => {
        const container = (node as HTMLElement).offsetParent!
        return Math.abs(node.getBoundingClientRect().top - container.getBoundingClientRect().top)
    })
    await scrollTo(25)
    await page.getByRole('button', {name:'JSON'}).click()
    await expect.poll(() => atTop(25)).toBeLessThan(2)
    await scrollTo(13)
    await page.locator('button[aria-pressed=false]').click()
    await expect.poll(() => atTop(13)).toBeLessThan(2)
})

test('managed auto images reserve their final size and release only owned styles', async ({ page }) => {
    let release!: () => void
    const loading = new Promise<void>(resolve => { release = resolve })
    await page.route('**/synthetic-image-*', async route => {
        await loading
        if (route.request().url().endsWith('error')) return route.abort()
        await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"/>' })
    })
    await page.goto('/chatRendering.html')
    const before = await page.evaluate(() => {
        const style = document.createElement('style')
        style.textContent = '#fixture img { width:auto; height:auto; max-width:100%; max-height:480px } .authored { contain:paint }'
        document.head.append(style)
        const tests = ['auto', 'resize', 'hidden', 'authored', 'error', 'plugin', 'removed', 'replaced', 'cleanup'].map(name => {
            const host = document.createElement('div')
            host.style.width = '800px'
            const img = document.createElement('img')
            img.id = name
            if (name === 'hidden') img.style.display = 'none'
            if (name === 'authored') img.className = 'authored'
            const source = { url: `${location.origin}/synthetic-image-${name}`, width: 600, height: 900 }
            img.src = source.url
            window.chatRendering.applyImageDimensionHints(img, source)
            host.append(img)
            document.querySelector('#fixture')!.append(host)
            const cleanup = window.chatRendering.bindImageReservations([[img, { source }]])
            if (name === 'resize') host.style.width = '240px'
            const rect = img.getBoundingClientRect()
            if (name === 'plugin') { img.style.width = '72px'; img.style.setProperty('--risu-image-width', '777px') }
            if (name === 'removed') img.removeAttribute('src')
            if (name === 'replaced') img.src = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"/>'
            if (name === 'cleanup') cleanup()
            return { name, size: [rect.width, rect.height], reserved: img.hasAttribute('data-risu-image-size') }
        })
        return tests
    })
    expect(before.find(row => row.name === 'auto')!.size).toEqual([320, 480])
    expect(before.find(row => row.name === 'resize')!.size).toEqual([240, 360])
    expect(before.find(row => row.name === 'authored')!.reserved).toBe(false)
    await expect(page.locator('#removed')).not.toHaveAttribute('data-risu-image-size')
    release()
    await expect.poll(() => page.evaluate(() => [...document.querySelectorAll('img')].every(img => img.complete))).toBe(true)
    await expect(page.locator('img[data-risu-image-size]')).toHaveCount(0)
    for (const name of ['auto', 'resize', 'hidden']) {
        const size = await page.locator(`#${name}`).evaluate(img => { const r = img.getBoundingClientRect(); return [r.width, r.height] })
        expect(size).toEqual(before.find(row => row.name === name)!.size)
    }
    expect(await page.locator('#plugin').evaluate(img => [(img as HTMLElement).style.width, (img as HTMLElement).style.getPropertyValue('--risu-image-width')])).toEqual(['72px', '777px'])
    expect(await page.locator('#authored').evaluate(img => getComputedStyle(img).contain)).toBe('paint')
    expect(await page.locator('#replaced').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(100)
})

test('replacing tall rows with gaps preserves range, retained controls and their screen position', async ({ page }) => {
    await page.goto('/chatRendering.html')
    const result = await page.evaluate(async () => {
        document.querySelector('#fixture')!.innerHTML = '<div id="scroller" style="height:800px;width:600px;overflow:auto;display:flex;flex-direction:column-reverse;overflow-anchor:none"><div id="rows" style="display:flex;flex-direction:column-reverse;flex:none"><div style="height:18000px;flex:none"></div><div id="removed" style="height:24000px;flex:none"></div><div id="anchor" style="height:20000px;flex:none"><button>Retained control</button></div><div style="height:16000px;flex:none"></div></div></div>'
        const container = document.querySelector<HTMLElement>('#scroller')!, rows = document.querySelector<HTMLElement>('#rows')!
        const anchor = document.querySelector<HTMLElement>('#anchor')!, removed = document.querySelector<HTMLElement>('#removed')!
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        container.scrollTop = anchor.getBoundingClientRect().top - container.getBoundingClientRect().top + 1200
        anchor.querySelector('button')!.focus({ preventScroll: true })
        await frame()
        const read = () => ({ top: container.scrollTop, height: container.scrollHeight, offset: anchor.getBoundingClientRect().top - container.getBoundingClientRect().top })
        const before = read(), observations: ReturnType<typeof read>[] = []
        const gap = document.createElement('div'); gap.style.cssText = 'height:24000px;flex:none'
        const remove = removed.remove.bind(removed)
        removed.remove = () => { remove(); observations.push(read()) }
        window.chatRendering.reconcileChatViewportChildren(rows, [...rows.children].map(row => row === removed ? gap : row) as HTMLElement[])
        await frame()
        return { before, after: read(), observations, focus: document.activeElement === anchor.querySelector('button') }
    })
    expect(result.after).toEqual(result.before)
    expect(result.observations).toEqual([result.before])
    expect(result.focus).toBe(true)
})

test('rows measuring their content lay out content-visibility: auto content and keep its size when it is skipped', async ({ page }) => {
    await page.goto('/chatRendering.html')
    const result = await page.evaluate(async () => {
        const frames = async (count: number) => { for (let i = 0; i < count; i++) await new Promise<void>(resolve => requestAnimationFrame(() => resolve())) }
        const style = document.createElement('style')
        style.textContent = '.authored-cv { content-visibility:auto; contain-intrinsic-block-size:auto 500px; min-block-size:250px; contain:layout style paint }'
        document.head.append(style)
        const body = (lines: number) => '<p style="margin:0;height:20px">line</p>'.repeat(lines)
        document.querySelector('#fixture')!.innerHTML = '<div id="scroller" style="height:800px;width:600px;overflow:auto;display:flex;flex-direction:column-reverse"></div>'
        const scroller = document.querySelector<HTMLElement>('#scroller')!
        const row = (id: string, html: string, measuring = false) => {
            const element = document.createElement('div')
            element.id = id
            element.className = 'chat-message-container'
            element.style.flex = 'none'
            if (measuring) element.dataset.chatMeasuringContent = 'true'
            element.innerHTML = html
            return element
        }
        const spacer = (height: number) => Object.assign(document.createElement('div'), { style: `flex:none;height:${height}px` })
        // Column-reverse: the first children sit at the bottom, in view; the rest are far above it.
        const near = {
            plain: row('near-plain', body(10)),
            rendered: row('near-rendered', `<article class="authored-cv">${body(10)}</article>`),
            hidden: row('near-hidden', `<details><summary>s</summary>${body(10)}</details><div style="display:none">${body(5)}</div><div hidden="until-found">${body(5)}</div><div style="content-visibility:hidden">${body(5)}</div>`),
            contents: row('near-contents', `<div style="display:contents">${body(5)}</div>`),
        }
        const far = {
            measured: row('far-measured', `<article class="authored-cv">${body(80)}</article><img style="content-visibility:auto">`, true),
            unmeasured: row('far-unmeasured', `<article class="authored-cv">${body(80)}</article>`),
            wrapped: row('far-wrapped', `<div style="display:contents"><article class="authored-cv">${body(80)}</article></div>`),
        }
        scroller.append(near.plain, near.rendered, near.hidden, near.contents, spacer(12000), far.measured, spacer(6000), far.unmeasured, spacer(6000), far.wrapped)
        await frames(3)
        const height = (element: HTMLElement) => element.getBoundingClientRect().height
        const measuring = height(far.measured)
        const authoredImage = getComputedStyle(far.measured.querySelector('img')!).contentVisibility
        delete far.measured.dataset.chatMeasuringContent
        await frames(3)
        return {
            measuring,
            authoredImage,
            afterWindow: height(far.measured),
            unmeasured: height(far.unmeasured),
            skipped: Object.fromEntries([...Object.entries(near), ...Object.entries(far)].map(([name, element]) => [name, window.chatRendering.hasSkippedAutoContent(element)])),
        }
    })
    expect(result.measuring).toBe(1600)
    expect(result.authoredImage).toBe('auto')
    expect(result.afterWindow).toBe(1600)
    expect(result.unmeasured).toBe(500)
    expect(result.skipped).toEqual({ plain: false, rendered: false, hidden: false, contents: false, measured: true, unmeasured: true, wrapped: true })
})

test('cached, authored, responsive and unsupported images retain their own sizing', async ({ page }) => {
    await page.goto('/chatRendering.html')
    const results = await page.evaluate(async () => {
        const { applyImageDimensionHints: apply, bindImageReservations: bind } = window.chatRendering
        const url = 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg" width="600" height="900"/>'
        const source = { url, width: 600, height: 900 }
        const cached = document.createElement('img'); cached.src = url
        document.querySelector('#fixture')!.append(cached)
        await cached.decode()
        apply(cached, source)
        const cleanup = bind([[cached, { source }]])
        const cachedReleased = !cached.hasAttribute('data-risu-image-size')
        cleanup()
        cached.style.setProperty('--risu-image-width', '77px')
        cached.dispatchEvent(new Event('load'))
        const excluded = ['width', 'style', 'srcset', 'picture'].map(kind => {
            const img = document.createElement('img')
            if (kind === 'width') img.setAttribute('width', '72')
            if (kind === 'style') img.style.height = '90px'
            if (kind === 'srcset') img.srcset = `${url} 1x`
            if (kind === 'picture') {
                const picture = document.createElement('picture'), alternative = document.createElement('source')
                alternative.srcset = `${url} 1x`; picture.append(alternative, img)
            }
            apply(img, source)
            return !img.hasAttribute('data-risu-image-size')
        })
        const supports = CSS.supports, unsupported = document.createElement('img')
        try { CSS.supports = () => false; apply(unsupported, source) } finally { CSS.supports = supports }
        return { cachedReleased, staleLoad: cached.style.getPropertyValue('--risu-image-width'), excluded, unsupported: !unsupported.hasAttribute('data-risu-image-size') }
    })
    expect(results).toEqual({ cachedReleased: true, staleLoad: '77px', excluded: [true, true, true, true], unsupported: true })
})

test('repeated chat screenshots keep web fonts and leave the page style sheets unchanged', async ({ page }) => {
    const font = readFileSync(new URL('../../node_modules/katex/dist/fonts/KaTeX_Main-Regular.ttf', import.meta.url))
    const fontFace = (family: string, url: string) => `@font-face { font-family: '${family}'; src: url(${url}) format('truetype') }`
    // The page cannot read this cross-origin sheet, like the web font sheet that index.html links.
    await page.route('https://fonts.synthetic.test/**', route => route.fulfill({
        headers: { 'access-control-allow-origin': '*' },
        ...route.request().url().endsWith('.css')
            ? { contentType: 'text/css', body: fontFace('Synthetic Remote', 'https://fonts.synthetic.test/remote.ttf') }
            : { contentType: 'font/ttf', body: font },
    }))
    await page.route('**/synthetic-import.*', route => route.fulfill(route.request().url().endsWith('.css')
        ? { contentType: 'text/css', body: fontFace('Synthetic Import', '/synthetic-import.ttf') }
        : { contentType: 'font/ttf', body: font }))
    await page.goto('/chatRendering.html')
    const result = await page.evaluate(async () => {
        const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'https://fonts.synthetic.test/fonts.css' })
        const style = document.createElement('style')
        style.textContent = `@import url('${location.origin}/synthetic-import.css'); #shot { background: #fff; color: #000 }`
        await Promise.all([link, style].map(element => new Promise(resolve => { element.onload = resolve; document.head.append(element) })))
        const root = document.createElement('div')
        root.id = 'shot'
        root.style.width = '960px'
        document.querySelector('#fixture')!.append(root)
        const ruleCount = () => [...document.styleSheets].reduce((count, sheet) => {
            try { return count + sheet.cssRules.length } catch { return count }
        }, 0)
        const digest = async (data: ImageDataArray) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', data))].join()
        const encoder = window.chatRendering.createDomScreenshotEncoder()
        const counts = [ruleCount()], rows: string[][] = []
        // Like the capture surface, every batch reuses one root, and a later batch may use web fonts an earlier one did not.
        const webFonts = ['Synthetic Remote', 'Synthetic Import', 'Synthetic Missing']
        for (const families of [['Synthetic Missing'], webFonts, webFonts]) {
            root.innerHTML = families.map(family => `<div style="height:60px;font:40px/60px '${family}', serif">Wg</div>`).join('')
            const signal = new AbortController().signal, height = families.length * 60
            await encoder.prepare(root, signal)
            const bitmap = await createImageBitmap(await encoder.encodeTile(root, { offset: 0, height, width: 960 }, signal))
            counts.push(ruleCount())
            const context = Object.assign(document.createElement('canvas'), { width: 960, height }).getContext('2d', { willReadFrequently: true })!
            context.drawImage(bitmap, 0, 0)
            bitmap.close()
            rows.push(await Promise.all(families.map((_, index) => digest(context.getImageData(0, index * 60, 960, 60).data))))
        }
        return { counts, rows }
    })
    expect(result.counts).toEqual(result.counts.map(() => result.counts[0]))
    const [fallback, first, repeated] = result.rows
    expect(first[0]).not.toBe(first[2])
    expect(first[1]).not.toBe(first[2])
    expect(fallback).toEqual([first[2]])
    expect(repeated).toEqual(first)
})
