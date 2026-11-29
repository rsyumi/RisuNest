import type { Page, Route } from '@playwright/test'
import { test, expect } from './fixture'

// risunestInspectElements over the live page: boxes, flags, layout context and styles as the engine computes them.

async function open(page: Page, html: string) {
    await page.goto('/elementInspection.html')
    await page.waitForFunction(() => window.elementInspection !== undefined)
    await page.evaluate(html => { document.querySelector('#fixture')!.innerHTML = html }, html)
}

function inspect(page: Page, target: string | null, query: object): Promise<any> {
    return page.evaluate(([target, query]) => window.elementInspection.inspect(target, query), [target, query] as const)
}

const byId = (answer: any) => Object.fromEntries(answer.elements.map((element: any) => [element.id, element]))

const layoutFixture = `
<style>
    body { margin: 0; font-family: sans-serif; font-size: 16px }
    @keyframes inspect-spin { to { transform: rotate(360deg) } }
    @font-face { font-family: "Unloaded Synthetic"; src: url(/synthetic-missing-font.woff2) }
    #card::before { content: '*'; color: rgb(4, 5, 6) }
</style>
<div id="message" class="chattext" style="position:absolute;left:20px;top:30px;width:600px;padding:10px;transform:translateX(0px);overflow-y:auto;max-height:300px">
    <div id="row" class="x-risu-row" style="display:flex;flex-wrap:wrap;gap:8px;width:400px;position:relative;z-index:2"><div id="before-card" class="x-risu-side" style="width:50px;height:20px"></div><div id="card" class="x-risu-card main" style="width:120px;height:40px;overflow:hidden;white-space:nowrap;--accent:rgb(1, 2, 3);color:var(--accent);font-family:'Unloaded Synthetic', sans-serif">A long line of text that cannot fit in the card</div><div id="after-card" style="width:30px;height:20px"></div></div>
</div>
<div id="flags" style="position:absolute;left:0;top:400px">
    <div id="spill" style="width:50px;white-space:nowrap">spilling text that is far wider than fifty pixels</div>
    <div id="gone" style="display:none">gone</div>
    <div style="opacity:0"><div id="faded">faded</div></div>
    <div id="invisible" style="visibility:hidden">invisible</div>
    <div id="empty"></div>
    <div id="far" style="position:absolute;left:-500px;top:0;width:100px;height:10px"></div>
    <div id="spinner" style="animation:inspect-spin 1s linear infinite;width:20px;height:20px"><div id="spinning-child" style="width:10px;height:10px"></div></div>
    <div id="plain" style="font-family:monospace">plain</div>
    <div id="contents" style="display:contents"><span>inside</span></div>
    <div style="perspective:100px"><div id="in-perspective">depth</div></div>
</div>`

// What `styles` reports when no `properties` are named.
const fixedStyleProperties = [
    'position', 'top', 'right', 'bottom', 'left', 'width', 'height',
    'min-width', 'min-height', 'max-width', 'max-height', 'margin', 'padding', 'border-width', 'box-sizing',
    'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap', 'flex',
    'grid-template-columns', 'grid-template-rows', 'grid-area',
    'overflow-x', 'overflow-y', 'z-index', 'transform', 'opacity', 'visibility',
    'color', 'background-color', 'background-image', 'font-family', 'font-size', 'font-weight', 'line-height',
    'white-space', 'word-break', 'overflow-wrap', 'text-align',
]

test('a live element comes back with its boxes, flags, ancestors, children and styles, and the page is left as it was', async ({ page }) => {
    await open(page, layoutFixture)
    await page.evaluate(() => {
        document.documentElement.style.colorScheme = 'dark'
        document.documentElement.style.setProperty('--risu-font-family', 'Georgia, serif')
        window.elementInspection.setDisplaySettings({
            zoomsize: 120, lineHeight: 1.5, assetWidth: 20, font: 'custom', theme: 'waifu', textTheme: 'highcontrast',
            colorSchemeName: 'dark', returnCSSError: true,
        })
    })
    const before = await page.evaluate(() => ({
        html: document.documentElement.outerHTML, active: document.activeElement?.tagName, scroll: [scrollX, scrollY],
        messageScroll: document.querySelector('#message')!.scrollTop,
    }))

    const summary = await inspect(page, null, { select: '#card' })
    expect(summary.environment).toEqual({
        viewport: { width: 1280, height: 720 },
        devicePixelRatio: 1,
        colorScheme: { name: 'dark', type: 'dark' },
        theme: 'waifu',
        textTheme: 'highcontrast',
        rootFontSize: 16,
        settings: { font: 'custom', fontFamily: 'Georgia, serif', zoomSize: 120, lineHeight: 1.5, assetWidth: 20 },
        cssRewrite: { classPrefix: 'x-risu-', scope: '.chattext ' },
        returnCSSError: true,
    })
    expect(summary).toMatchObject({ omitted: 0, truncated: false, settled: true })
    const card = summary.elements[0]
    expect(card.startTag.startsWith('<div id="card" class="x-risu-card main" style="')).toBe(true)
    expect(card.scroll.width).toBeGreaterThan(120)
    const ref = expect.any(String)
    expect(card).toEqual({
        ref, tag: 'div', id: 'card', classes: ['x-risu-card', 'main'], startTag: card.startTag,
        text: 'A long line of text that cannot fit in the card', textLength: 47,
        rect: { x: 88, y: 40, width: 120, height: 40, targetX: 88, targetY: 40 },
        client: { width: 120, height: 40 },
        scroll: { width: card.scroll.width, height: 40, left: 0, top: 0 },
        display: 'block', position: 'static', zIndex: 'auto', boxSizing: 'content-box',
        overflowX: 'clipped', overflowY: 'fits',
        hitTest: 'self', overlapsCallerFrame: false,
        // A message body ends the ancestors.
        ancestors: [
            {
                ref, tag: 'div', classes: ['x-risu-row'], display: 'flex', position: 'relative', width: 400,
                overflowX: 'fits', overflowY: 'fits', flex: { direction: 'row', wrap: 'wrap', gap: '8px' }, stackingContext: ['zIndex'],
            },
            {
                ref, tag: 'div', classes: ['chattext'], display: 'block', position: 'absolute', width: 620,
                overflowX: 'fits', overflowY: 'fits', stackingContext: ['transform'], fixedContainingBlock: ['transform'],
                clips: true, scrollContainer: { left: 0, top: 0 },
            },
        ],
        children: { items: [], total: 0, textNodes: 1 },
        previous: { ref, tag: 'div', classes: ['x-risu-side'] },
        next: { ref, tag: 'div', classes: [] },
    })

    // Inside a narrower target the box is also given relative to it, and refs name the same elements.
    const row = (await inspect(page, '#message', { select: '#row', children: 2 })).elements[0]
    expect(row.ref).toBe(card.ancestors[0].ref)
    expect(row.children).toEqual({
        items: [
            {
                ref: card.previous.ref, tag: 'div', classes: ['x-risu-side'], rect: { x: 30, y: 40, width: 50, height: 20, targetX: 10, targetY: 10 },
                display: 'block', position: 'static', overflowX: 'fits', overflowY: 'fits',
            },
            {
                ref: card.ref, tag: 'div', classes: ['x-risu-card', 'main'], rect: { x: 88, y: 40, width: 120, height: 40, targetX: 68, targetY: 10 },
                display: 'block', position: 'static', overflowX: 'clipped', overflowY: 'fits',
            },
        ],
        total: 3,
        textNodes: 0,
    })
    expect((await inspect(page, null, { refs: [card.ref] })).elements[0]).toMatchObject({ ref: card.ref, id: 'card' })

    const flags = byId(await inspect(page, null, { select: '#flags [id]', limit: 20 }))
    expect(flags.spill).toMatchObject({ overflowX: 'spills', overflowY: 'fits' })
    expect(flags.spill.hidden).toBeUndefined()
    expect(flags.gone).toMatchObject({ hidden: 'display', text: '', textLength: 0 })
    expect((await inspect(page, null, { select: '#fixture > style' })).elements[0]).toMatchObject({ tag: 'style', text: '', textLength: 0 })
    expect(flags.faded.hidden).toBe('opacity')
    expect(flags.invisible.hidden).toBe('visibility')
    expect(flags.empty.hidden).toBe('zeroSize')
    expect(flags.far.hidden).toBe('outsideViewport')
    expect(flags['spinning-child'].animating).toBe(true)
    expect(flags['spinning-child'].ancestors.map((ancestor: any) => [ancestor.tag, ancestor.animating])).toEqual([
        ['div', true], ['div', undefined], ['main', undefined],
    ])
    expect(flags.plain.animating).toBeUndefined()
    expect(flags.contents.hidden).toBeUndefined()
    expect(flags['in-perspective'].ancestors[0]).toMatchObject({ stackingContext: ['perspective'], fixedContainingBlock: ['perspective'] })

    const styled = byId(await inspect(page, null, { select: '#card, #plain', detail: 'styles' }))
    expect(Object.keys(styled.card.styles)).toEqual(fixedStyleProperties)
    expect(styled.card.styles).toMatchObject({
        width: '120px', 'overflow-x': 'hidden', 'white-space': 'nowrap', color: 'rgb(1, 2, 3)', 'z-index': 'auto',
    })
    expect(Object.keys(styled.card.before.styles)).toEqual(fixedStyleProperties)
    expect(styled.card.before).toMatchObject({ content: '"*"', styles: { color: 'rgb(4, 5, 6)' } })
    expect(styled.card.after).toBeUndefined()
    expect(styled.card.fontLoaded).toBe(false)
    expect(styled.plain.fontLoaded).toBe(true)

    const named = (await inspect(page, null, { select: '#card', detail: 'styles', properties: ['--accent', 'color'] })).elements[0]
    expect(named.styles).toEqual({ '--accent': 'rgb(1, 2, 3)', color: 'rgb(1, 2, 3)' })
    expect(named.before.styles).toEqual({ '--accent': 'rgb(1, 2, 3)', color: 'rgb(4, 5, 6)' })

    expect(await page.evaluate(() => ({
        html: document.documentElement.outerHTML, active: document.activeElement?.tagName, scroll: [scrollX, scrollY],
        messageScroll: document.querySelector('#message')!.scrollTop,
    }))).toEqual(before)
})

test('an element whose styles exceed maxBytes comes back alone with its ref and box, marked partial', async ({ page }) => {
    await open(page, layoutFixture)
    const ref = (await inspect(page, null, { select: '#card' })).elements[0].ref
    const answer = await inspect(page, null, { select: '#card', detail: 'styles', maxBytes: 2048 })
    expect(new TextEncoder().encode(JSON.stringify(answer)).length).toBeLessThanOrEqual(2048)
    expect(answer).toMatchObject({ omitted: 0, truncated: true })
    expect(answer.elements).toEqual([{
        ref, tag: 'div', rect: { x: 88, y: 40, width: 120, height: 40, targetX: 88, targetY: 40 },
        display: 'block', position: 'static', overflowX: 'clipped', overflowY: 'fits', partial: true,
    }])
})

test('form controls come back without their values or choices, and an editable region with its text', async ({ page }) => {
    await open(page, `
        <div id="form">Name <input id="name" value="initial-secret"> Notes <textarea id="notes">default-secret</textarea><select id="pick"><option value="option-secret-value">option-secret-text</option><option selected label="label-secret">picked-secret</option></select> tail</div>
        <div id="editor" contenteditable="true">draft</div>
        <div id="mixed">
            <p>First paragraph</p>
            <p>Second paragraph</p>
            <div>Third <b>line</b></div>
            <textarea>default-secret</textarea>
            <select><option>choice-secret</option></select>
            <div>Fourth line</div>
            tail text<br>after break
        </div>
        <div id="plain">
            <p>First paragraph</p>
            <p>Second paragraph</p>
            <div>Third <b>line</b></div>
            <div>Fourth line</div>
            tail text<br>after break
        </div>`)
    await page.fill('#name', 'typed-secret')
    await page.fill('#notes', 'typed-notes-secret')
    await page.selectOption('#pick', 'option-secret-value')
    await page.fill('#editor', 'edited draft')
    const answer = await inspect(page, null, { select: '#form, #form *, #editor, #mixed', ancestors: 1 })
    expect(answer).toMatchObject({ omitted: 0, truncated: false })
    expect(JSON.stringify(answer)).not.toMatch(/secret/)
    const elements = byId(answer)
    expect(elements.form.text).toContain('Name')
    expect(elements.form.text).toContain('Notes')
    expect(elements.form.text).toContain('tail')
    expect(elements.name).toMatchObject({ tag: 'input', startTag: '<input id="name">', text: '', textLength: 0 })
    expect(elements.notes).toMatchObject({ tag: 'textarea', text: '', textLength: 0, children: { total: 0, textNodes: 0 } })
    expect(elements.pick.children.items.map((item: any) => item.tag)).toEqual(['option', 'option'])
    expect(elements.editor.text).toBe('edited draft')
    // Around form controls the text keeps the line breaks innerText gives the same element without them.
    expect(elements.mixed.text).toBe(await page.evaluate(() => document.querySelector<HTMLElement>('#plain')!.innerText))
})

const coveredFixture = `
<style>body { margin: 0 } button { position: absolute; width: 120px; height: 40px }</style>
<button id="covered" style="left:100px;top:100px">Send</button>
<button id="other-covered" style="left:400px;top:100px">Other</button>
<button id="open" style="left:700px;top:100px">Open</button>
<button id="under-cover" style="left:700px;top:200px">Hidden</button>
<div id="cover" class="x-risu-cover" style="position:absolute;left:690px;top:190px;width:160px;height:60px;z-index:5"></div>`

async function placeFrames(page: Page) {
    await page.evaluate(() => {
        const [caller, other] = document.querySelectorAll<HTMLIFrameElement>('iframe[data-risu-plugin-frame]')
        caller.setAttribute('srcdoc', '<p>frame-secret</p>')
        caller.style.cssText = 'display:block;position:fixed;left:80px;top:80px;width:200px;height:100px;z-index:10;border:0'
        other.style.cssText = 'display:block;position:fixed;left:380px;top:80px;width:200px;height:100px;z-index:10;border:0'
    })
}

test("the caller's own frame over a button is reported by hit testing and by a point query", async ({ page }) => {
    await open(page, coveredFixture)
    await placeFrames(page)
    const buttons = byId(await inspect(page, null, { select: 'button' }))
    expect(buttons.covered).toMatchObject({ hitTest: 'callerFrame', overlapsCallerFrame: true })
    expect(buttons['other-covered']).toMatchObject({ hitTest: 'pluginFrame', overlapsCallerFrame: false })
    expect(buttons.open).toMatchObject({ hitTest: 'self', overlapsCallerFrame: false })
    const cover = buttons['under-cover'].hitTest
    expect(cover).toEqual({ ref: expect.any(String), tag: 'div', classes: ['x-risu-cover'] })
    expect((await inspect(page, null, { refs: [cover.ref] })).elements[0]).toMatchObject({ ref: cover.ref, id: 'cover' })

    const atCovered = await inspect(page, null, { point: { x: 160, y: 120 } })
    expect(atCovered.elements[0]).toMatchObject({ tag: 'iframe', frame: 'caller' })
    expect(atCovered.elements[1]).toMatchObject({ id: 'covered', hitTest: 'callerFrame' })
    expect(JSON.stringify(atCovered)).not.toContain('frame-secret')
    const atOther = await inspect(page, null, { point: { x: 460, y: 120 } })
    expect(atOther.elements[0]).toMatchObject({ tag: 'iframe', frame: 'plugin' })
    // Only the target's own subtree is stacked, and the frames live outside this one.
    expect((await inspect(page, '#fixture', { point: { x: 160, y: 120 } })).elements[0]).toMatchObject({ id: 'covered' })
})

test("a floating window's drag region counts as the caller's own frame", async ({ page }) => {
    await open(page, `
        <style>body { margin: 0 } button { position: absolute; width: 100px; height: 20px }</style>
        <button id="under-handle" style="left:650px;top:310px">Handle</button>
        <button id="under-frame" style="left:650px;top:400px">Frame</button>`)
    await page.evaluate(async () => {
        await window.elementInspection.showFloating({ x: 600, y: 300, width: 300, height: 200 })
        await window.elementInspection.setDragRegion({ x: 0, y: 0, width: 300, height: 40 })
    })
    const buttons = byId(await inspect(page, null, { select: 'button' }))
    expect(buttons['under-handle']).toMatchObject({ hitTest: 'callerFrame', overlapsCallerFrame: true })
    expect(buttons['under-frame']).toMatchObject({ hitTest: 'callerFrame', overlapsCallerFrame: true })
    expect((await inspect(page, null, { point: { x: 700, y: 320 } })).elements[0]).toMatchObject({ tag: 'div', frame: 'caller' })
})

test('an image reports whether its source loaded, is loading or failed', async ({ page }) => {
    let held: Route | undefined
    await page.route('**/synthetic-held-image.png', route => { held = route })
    await open(page, `
        <img id="loaded" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==">
        <img id="failed" src="/synthetic-missing-image.png">
        <img id="loading" src="/synthetic-held-image.png">
        <img id="inlay" data-risu-inlay-id="synthetic-asset" loading="lazy">
        <img id="sourceless">`)
    await expect.poll(() => held !== undefined).toBe(true)
    await page.waitForFunction(() => document.querySelector<HTMLImageElement>('#loaded')!.complete
        && document.querySelector<HTMLImageElement>('#failed')!.complete)
    const images = byId(await inspect(page, null, { select: 'img' }))
    expect([images.loaded.image, images.failed.image, images.loading.image]).toEqual(['loaded', 'failed', 'loading'])
    // An inlay waits for the app to give it a source; another image without one has no state.
    expect([images.inlay.image, images.sourceless.image]).toEqual(['loading', undefined])
    await held!.abort()
})
