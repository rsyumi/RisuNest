import { test, expect } from './fixture'
import type { Locator, Page } from '@playwright/test'
import { languageEnglish } from '../../src/lang/en'

test.use({ hasTouch: true, isMobile: true, viewport: { width: 393, height: 852 } })

type Point = { x: number, y: number }

async function centre(target: Locator): Promise<Point> {
    const box = (await target.boundingBox())!
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
}

/** Puts a finger on the source and keeps it down until release. */
async function press(page: Page, hold: number, source: Locator | Point) {
    let at = 'boundingBox' in source ? await centre(source) : source
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [at] })
    await page.waitForTimeout(hold)
    return {
        async to(target: Locator | Point) {
            const from = at
            const end = 'boundingBox' in target ? await centre(target) : target
            for (let step = 1; step <= 3; step++) {
                at = { x: from.x + (end.x - from.x) * step / 3, y: from.y + (end.y - from.y) * step / 3 }
                await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [at] })
                await page.waitForTimeout(35)
            }
        },
        async release() {
            await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
            await cdp.detach()
        },
    }
}

async function move(page: Page, hold: number, source: string | Locator, target: string | Locator, rest = 0) {
    const locate = (spot: string | Locator) => typeof spot === 'string' ? page.getByRole('button', { name: spot, exact: true }) : spot
    const from = await centre(locate(source))
    const to = await centre(locate(target))
    const finger = await press(page, hold, from)
    await finger.to({ x: from.x, y: to.y })
    await page.waitForTimeout(rest)
    await finger.release()
}

test('tap, early swipe and held drag coexist with the iOS polyfill', { tag: '@cdp' }, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/sidebarTouch.html')
    await page.getByRole('button', { name: 'Bot 1', exact: true }).tap()
    await expect(page.getByText('sidebar-clicks:1', { exact: true })).toBeVisible()
    await page.getByRole('button', { name: 'Reset sidebar' }).tap()
    const list = page.locator('#touch-sidebar')
    await list.evaluate(list => list.addEventListener('scrollend', () => list.setAttribute('data-scroll-ended', ''), { once: true }))
    // The finger rests before it leaves, so the list stops with it. The headless browser never ends a list that is thrown.
    await move(page, 50, 'Bot 4', 'Bot 1', 150)
    await expect(page.getByText('sidebar-scrolled', { exact: true })).toBeVisible()
    await expect(page.getByText('sidebar-drops:0', { exact: true })).toBeVisible()
    await expect(page.getByText('sidebar-clicks:0', { exact: true })).toBeVisible()
    // A tap during inertial scrolling stops the fling instead of activating Reset.
    await expect(list).toHaveAttribute('data-scroll-ended')
    await page.getByRole('button', { name: 'Reset sidebar' }).tap()
    await expect(page.getByText('sidebar-top', { exact: true })).toBeVisible()
    await move(page, 600, 'Bot 3', 'Before Bot 1')
    await expect(page.getByText('sidebar-first:3', { exact: true })).toBeVisible()
    await expect(page.getByText('sidebar-drops:1', { exact: true })).toBeVisible()
    await expect(page.getByText('sidebar-clicks:0', { exact: true })).toBeVisible()
    await expect(page.locator('.risu-drag-card')).toHaveCount(0)
    expect(errors).toEqual([])
})

test('real sidebar reorders bots and preserves folder creation, entry and exit', { tag: '@cdp' }, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.goto('/sidebarTouch.html?product')
    const bot = (id: number) => page.locator(`[data-sidebar-drag-id="bot-${id}"]`)
    const order = () => page.evaluate(() => (window as any).sidebarModel.db.characterOrder)
    const priority = () => page.evaluate(() => (window as any).sidebarImagePriority())
    // Rail rows whose avatar shows a drop mark. The marks follow the theme, so the test sets its own border colour.
    const marked = () => page.locator('.rs-sidebar [data-sidebar-drag-id]').evaluateAll(rows => rows
        .filter(row => Array.from(row.querySelectorAll('.sidebar-avatar')).some(avatar => getComputedStyle(avatar).outlineStyle !== 'none'))
        .map(row => (row as HTMLElement).dataset.sidebarDragId))
    const theme = 'rgb(1, 2, 3)'
    const firstGap = page.locator('[data-sidebar-drop]').first()
    await page.evaluate(colour => document.documentElement.style.setProperty('--risu-theme-borderc', colour), theme)
    await expect(bot(3)).toBeVisible()
    await expect.poll(async () => (await priority())?.visible.slice(0, 3)).toEqual(['assets/bot-1.png', 'assets/bot-2.png', 'assets/bot-3.png'])
    expect((await priority()).ordered).toEqual([])
    await move(page, 600, bot(3), firstGap)
    await expect.poll(async () => (await order()).slice(0, 3)).toEqual(['bot-3', 'bot-1', 'bot-2'])
    // A held bot marks the bot it would make a folder with, never itself, and one mark at a time with the gaps.
    let finger = await press(page, 600, bot(3))
    // Neither the held bot nor, once it moves, the dragged one gets a box around its row; the dragged one stays behind dimmed.
    await expect(bot(3)).toHaveCSS('outline-style', 'none')
    await finger.to(bot(1))
    await expect.poll(marked).toEqual(['bot-1'])
    await expect(bot(1).locator('.sidebar-avatar')).toHaveCSS('outline-color', theme)
    await expect(bot(3)).toHaveCSS('outline-style', 'none')
    await expect(bot(3)).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    expect(await bot(3).locator('.sidebar-avatar').evaluate(avatar => {
        let opacity = 1
        for (let element: Element | null = avatar; element; element = element.parentElement) opacity *= Number(getComputedStyle(element).opacity)
        return opacity
    })).toBeCloseTo(0.45, 2)
    await finger.to(bot(3))
    await expect.poll(marked).toEqual([])
    const gap = bot(1).locator('xpath=following-sibling::*[1]')
    await finger.to(gap)
    await expect(gap).toHaveCSS('background-color', theme)
    // The card under the finger keeps no box of its own and lets the gap show through.
    expect(await page.locator('.risu-drag-card').evaluate(card => {
        const style = getComputedStyle(card)
        return [Number(style.opacity) < 1, style.outlineStyle, style.backgroundColor]
    })).toEqual([true, 'none', 'rgba(0, 0, 0, 0)'])
    await finger.to(bot(1))
    await expect.poll(marked).toEqual(['bot-1'])
    await expect(gap).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await finger.to(page.locator('.setting-area'))
    await expect.poll(marked).toEqual([])
    await finger.to(bot(1))
    await expect.poll(marked).toEqual(['bot-1'])
    await finger.release()
    await expect.poll(async () => (await order())[0].data).toEqual(['bot-3', 'bot-1'])
    await expect.poll(marked).toEqual([])
    await page.evaluate(() => { (window as any).sidebarModel.db.characterOrder[0].imgFile = 'assets/folder.png' })
    await expect.poll(async () => (await priority()).ordered.slice(0, 2)).toEqual(['assets/folder.png', 'assets/bot-2.png'])
    expect((await priority()).ordered).not.toContain('assets/bot-3.png')
    const folder = page.locator('[data-sidebar-drag-id^="folder:"]')
    finger = await press(page, 600, bot(2))
    await finger.to(folder)
    await expect.poll(marked).toEqual([await folder.getAttribute('data-sidebar-drag-id')])
    await finger.release()
    await expect.poll(async () => (await order())[0].data).toEqual(['bot-3', 'bot-1', 'bot-2'])
    await folder.locator('.avatar').tap()
    await expect(bot(2)).toBeVisible()
    await expect.poll(async () => (await priority()).ordered.slice(0, 4)).toEqual(['assets/folder.png', 'assets/bot-3.png', 'assets/bot-1.png', 'assets/bot-2.png'])
    // A drop on a bot inside a folder does nothing, so nothing is marked there; the gaps of the folder are.
    const folderGap = bot(3).locator('xpath=preceding-sibling::*[1]')
    finger = await press(page, 600, bot(2))
    await finger.to(bot(1))
    expect(await marked()).toEqual([])
    await finger.to(gap)
    await expect(gap).toHaveCSS('background-color', theme)
    await finger.to(folderGap)
    await expect(folderGap).toHaveCSS('background-color', theme)
    await finger.to(firstGap)
    await finger.release()
    await expect.poll(async () => (await order())[0]).toBe('bot-2')
    await expect.poll(async () => (await order())[1].data).toEqual(['bot-3', 'bot-1'])
    // A folder dropped on a bot or into a folder does nothing either.
    finger = await press(page, 600, folder)
    await finger.to(firstGap)
    await expect(firstGap).toHaveCSS('background-color', theme)
    await finger.to(bot(2))
    await expect(firstGap).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    expect(await marked()).toEqual([])
    await finger.to(folderGap)
    await expect(folderGap).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await finger.to(gap)
    await expect(gap).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await finger.release()
    expect((await order())[0]).toBe('bot-2')
    expect((await order())[1].data).toEqual(['bot-3', 'bot-1'])
    await move(page, 600, folder, folder)
    await expect.poll(() => page.evaluate(() => (window as any).sidebarModel.menus)).toBe(1)
    expect(await page.evaluate(() => (window as any).sidebarModel.clicks)).toBe(0)
    expect(errors).toEqual([])
})

test('sidebar columns preserve order and use one boundary across a row wrap', async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 800 })
    await page.goto('/sidebarTouch.html?product')
    const bot = (n: number) => page.locator(`[data-sidebar-drag-id="bot-${n}"]`)
    const order = () => page.evaluate(() => (window as any).sidebarModel.db.characterOrder)
    const columns = (sidebarColumns: number) => page.evaluate(value => (window as any).updateDeviceSettings({ sidebarColumns: value }), sidebarColumns)
    await expect(bot(1)).toBeVisible()
    const original = await order()
    await columns(2)
    await expect.poll(async () => (await centre(bot(2))).y).toBe((await centre(bot(1))).y)
    expect((await centre(bot(3))).x).toBe((await centre(bot(1))).x)
    await columns(3)
    await expect.poll(async () => (await centre(bot(3))).y).toBe((await centre(bot(1))).y)
    expect((await centre(bot(4))).x).toBe((await centre(bot(1))).x)
    expect(await order()).toEqual(original)
    await bot(1).locator('.avatar').hover()
    const tip = page.getByRole('tooltip')
    await expect(tip).toBeVisible()
    expect((await tip.boundingBox())!.x).toBeGreaterThanOrEqual((await page.locator('.rs-sidebar').boundingBox())!.width)
    const drag = async (id: number, target: number, offset: number) => {
        const box = (await bot(target).boundingBox())!
        await bot(id).dragTo(bot(target), { targetPosition: { x: box.width / 2 + offset, y: box.height / 2 } })
    }
    await drag(6, 3, 24)
    expect((await order()).slice(0, 6)).toEqual(['bot-1','bot-2','bot-3','bot-6','bot-4','bot-5'])
    await drag(6, 5, 24)
    expect(await order()).toEqual(original)
    await drag(6, 4, -24)
    expect((await order()).slice(0, 6)).toEqual(['bot-1','bot-2','bot-3','bot-6','bot-4','bot-5'])
    await drag(2, 5, -24)
    expect((await order()).slice(0, 6)).toEqual(['bot-1','bot-3','bot-6','bot-4','bot-2','bot-5'])
    const moved = await order()
    await columns(1)
    await expect.poll(async () => (await centre(bot(3))).x).toBe((await centre(bot(1))).x)
    expect(await order()).toEqual(moved)
})

test('a stationary mouse at the edge scrolls the list and a concurrent reorder cancels the drag', async ({ page }) => {
    await page.setViewportSize({ width: 1200, height: 640 })
    await page.goto('/sidebarTouch.html?product')
    const first = page.locator('[data-sidebar-drag-id="bot-1"]')
    await expect(first).toBeVisible()
    await page.evaluate(() => (window as any).updateDeviceSettings({ sidebarColumns: 2 }))
    const list = page.getByRole('list', { name: languageEnglish.risuNest.ui.characterList })
    const bounds = (await list.boundingBox())!
    const from = await centre(first)
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x, bounds.y + bounds.height - 8, { steps: 10 })
    await expect.poll(() => list.evaluate(el => el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1)).toBe(true)
    const end = await centre(page.locator('[data-sidebar-drag-id="bot-20"]'))
    await page.mouse.move(end.x + 24, end.y, { steps: 4 })
    await page.mouse.up()
    await expect.poll(() => page.evaluate(() => (window as any).sidebarModel.db.characterOrder.at(-1))).toBe('bot-1')
    const start = await centre(first)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(start.x - 55, start.y, { steps: 5 })
    const updated = await page.evaluate(() => (window as any).sidebarModel.db.characterOrder.reverse())
    const target = await centre(page.locator('[data-sidebar-drag-id="bot-10"]'))
    await page.mouse.move(target.x + 24, target.y, { steps: 5 })
    await page.mouse.up()
    expect(await page.evaluate(() => (window as any).sidebarModel.db.characterOrder)).toEqual(updated)
})

test('touch uses the indicated gap or armed folder, including a partial last row', { tag: '@cdp' }, async ({ page }) => {
    await page.goto('/sidebarTouch.html?product&drawer')
    const bot = (n: number) => page.locator(`[data-sidebar-drag-id="bot-${n}"]`)
    const order = () => page.evaluate(() => (window as any).sidebarModel.db.characterOrder)
    await expect(bot(1)).toBeVisible()
    await page.evaluate(() => {
        const fixture = (window as any).sidebarModel.db
        fixture.characters.pop()
        fixture.characterOrder.pop()
        ;(window as any).updateDeviceSettings({ sidebarColumns: 3 })
    })
    const original = await order()
    const where = await centre(bot(4))
    let finger = await press(page, 600, bot(6))
    const previous = await centre(bot(5))
    await finger.to({ ...previous, x: previous.x + 24 })
    expect(await bot(5).evaluate(el => getComputedStyle(el, '::after').content)).toBe('none')
    await finger.to(where)
    await finger.release()
    expect(await order()).toEqual(original)

    finger = await press(page, 600, bot(6))
    await finger.to(where)
    await expect(bot(4).locator('.sidebar-avatar')).toHaveCSS('outline-style', 'solid')
    await finger.release()
    expect((await order())[3].data).toEqual(['bot-6','bot-4'])
    const folder = page.locator('[data-sidebar-drag-id^="folder:"]')
    await folder.locator('.avatar').tap()
    expect((await centre(bot(5))).y).toBe((await centre(folder)).y)
    expect((await centre(bot(4))).y).toBeGreaterThan((await centre(folder)).y)
    expect((await centre(bot(4))).x).toBeGreaterThan((await centre(bot(6))).x)
    finger = await press(page, 600, bot(2))
    const child = await centre(bot(4))
    await finger.to({ ...child, x: child.x - 6 })
    await finger.release()
    expect((await order())[2].data).toEqual(['bot-6','bot-2','bot-4'])
    finger = await press(page, 600, bot(2))
    await finger.to(page.locator('.sidebar-empty'))
    await finger.release()
    expect((await order()).at(-1)).toBe('bot-2')
    expect((await order())[2].data).toEqual(['bot-6','bot-4'])
    expect(await page.evaluate(() => (window as any).sidebarModel.clicks)).toBe(0)
})

test('expanded folders keep independent drops when the source folder disappears', async ({ page }) => {
    await page.goto('/sidebarTouch.html?product')
    const bot = (n: number) => page.locator(`[data-sidebar-drag-id="bot-${n}"]`)
    const folder = (id: string) => page.locator(`[data-sidebar-drag-id="folder:${id}"]`)
    const order = () => page.evaluate(() => (window as any).sidebarModel.db.characterOrder)
    await expect(bot(1)).toBeVisible()
    await page.evaluate(() => {
        const db = (window as any).sidebarModel.db
        db.characterOrder.splice(0, 4,
            { id: 'first', name: 'F', color: 'blue', data: ['bot-1'] },
            'bot-2',
            { id: 'last', name: 'G', color: 'green', data: ['bot-3','bot-4'] })
        ;(window as any).updateDeviceSettings({ sidebarColumns: 3 })
    })
    await folder('first').locator('.avatar').click()
    await folder('last').locator('.avatar').click()
    await expect(page.locator('.folder-grid').filter({ has: bot(1) })).toContainText('F')
    await expect(page.locator('.folder-grid').filter({ has: bot(4) })).toContainText('G')
    expect((await centre(bot(1))).y).toBeLessThan((await centre(bot(3))).y)
    const original = await order()
    const before = { targetPosition: { x: 8, y: 28 } }
    await folder('first').dragTo(bot(4), before)
    expect(await order()).toEqual(original)
    await bot(1).dragTo(folder('last'), before)
    expect((await order()).slice(0,3)).toEqual(['bot-2','bot-1',original[2]])
    await bot(1).dragTo(bot(4), before)
    const withChild = { ...original[2], data: ['bot-3','bot-1','bot-4'] }
    expect((await order()).slice(0,2)).toEqual(['bot-2',withChild])
    await folder('last').dragTo(bot(2), { targetPosition: { x: 32, y: 28 } })
    expect((await order()).slice(0,2)).toEqual([withChild,'bot-2'])
    await expect(bot(1)).toBeVisible()
})

test('a narrow drawer opens detail on selection, and returns to the same grid', async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 })
    await page.goto('/sidebarTouch.html?product&drawer')
    const strip = page.locator('.rs-sidebar')
    const detail = page.locator('.setting-area')
    const back = page.getByRole('button', { name: languageEnglish.risuNest.ui.characterList })
    const bot = page.locator('[data-sidebar-drag-id="bot-3"] .avatar')
    await expect(bot).toBeVisible()
    await page.evaluate(() => (window as any).updateDeviceSettings({ sidebarColumns: 3 }))
    await expect(detail).toBeHidden()
    expect(await strip.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await bot.tap()
    await expect(back).toBeVisible()
    await expect(strip).toBeHidden()
    await back.tap()
    await expect(bot).toBeVisible()
    await bot.tap()
    await expect(back).toBeVisible()
    await page.goBack()
    await expect(bot).toBeVisible()
    await page.setViewportSize({ width: 800, height: 640 })
    await expect(strip).toBeVisible()
    await expect(detail).toBeVisible()
    await expect(back).toBeHidden()
    await page.reload()
    await expect(bot).toBeVisible()
    expect((await centre(bot)).y).toBe((await centre(page.locator('[data-sidebar-drag-id="bot-1"]'))).y)
})

test('an expanded chat list takes the place of the strip in a drawer, and the character list row brings the strip back', async ({ page }) => {
    await page.goto('/sidebarTouch.html?product&drawer')
    await expect(page.locator('[data-sidebar-drag-id="bot-1"]')).toBeVisible()
    const strip = page.locator('.rs-sidebar')
    const panel = page.locator('.setting-area')
    const back = page.getByRole('button', { name: languageEnglish.risuNest.ui.characterList })
    const setExpanded = (expanded: boolean) => page.evaluate(value => { (window as any).chatListExpansion.expanded = value }, expanded)
    const expanded = () => page.evaluate(() => (window as any).chatListExpansion.expanded as boolean)
    // The panel and strip open with a width animation, and a resize reaches the sidebar a moment later;
    // measure once nothing animates and two readings agree.
    const width = async (target: Locator) => {
        let last = -1
        await expect.poll(async () => {
            const next = await target.evaluate(node => node.getAnimations().length ? -1 : node.getBoundingClientRect().width)
            const settled = next > 0 && next === last
            last = next
            return settled
        }).toBe(true)
        return last
    }
    // A phone, where the strip squeezes the panel, then a portrait tablet with two columns and with the menu strip.
    for (const [viewport, sidebarColumns, menuSideBar] of [[375, 1, false], [800, 2, false], [800, 2, true]] as const) {
        await page.setViewportSize({ width: viewport, height: 812 })
        await page.evaluate(([columns, menu]) => {
            (window as any).updateDeviceSettings({ sidebarColumns: columns })
            ;(window as any).sidebarModel.db.menuSideBar = menu
        }, [sidebarColumns, menuSideBar] as const)
        await expect(strip).toBeVisible()
        const collapsed = await width(panel)
        const stripWidth = await width(strip)
        await setExpanded(true)
        await expect(strip).toBeHidden()
        expect(await width(panel)).toBeCloseTo(collapsed + stripWidth, 0)
        await back.tap()
        await expect(strip).toBeVisible()
        expect(await expanded()).toBe(false)
        expect(await width(panel)).toBeCloseTo(collapsed, 0)
    }
    // Closing the drawer starts from the expanded width, and collapses the list.
    await page.evaluate(() => { (window as any).sidebarModel.db.menuSideBar = false })
    await setExpanded(true)
    await expect(strip).toBeHidden()
    const wide = await width(panel)
    // A slow animation speed keeps the close animation running while it is read.
    await page.evaluate(() => document.documentElement.style.setProperty('--risu-animation-speed', '60s'))
    await page.getByRole('button', { name: languageEnglish.close, exact: true }).click()
    const closingFrom = await panel.evaluate(async node => {
        const closing = () => node.getAnimations().find(animation => (animation as CSSAnimation).animationName.endsWith('sidebar-transition-close'))
        while (!closing()) await new Promise(resolve => setTimeout(resolve))
        closing()!.pause()
        closing()!.currentTime = 0
        return node.getBoundingClientRect().width
    })
    expect(closingFrom).toBeCloseTo(wide, 0)
    await page.evaluate(() => document.documentElement.style.setProperty('--risu-animation-speed', '0.2s'))
    await panel.evaluate(node => node.getAnimations().forEach(animation => animation.finish()))
    // The drawer closes once its animation ends.
    await expect.poll(() => page.evaluate(() => {
        let open: boolean | undefined
        ;(window as any).sideBarStore.subscribe((value: boolean) => { open = value })()
        return open
    })).toBe(false)
    await page.evaluate(() => (window as any).sideBarStore.set(true))
    await expect(strip).toBeVisible()
    expect(await expanded()).toBe(false)
})

test('an expanded chat list beside a wide screen keeps the strip', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 812 })
    await page.goto('/sidebarTouch.html?product')
    await expect(page.locator('[data-sidebar-drag-id="bot-1"]')).toBeVisible()
    const panel = page.locator('.setting-area')
    await panel.evaluate(node => Promise.all(node.getAnimations().map(animation => animation.finished)))
    const collapsed = (await panel.boundingBox())!.width
    await page.evaluate(() => { (window as any).chatListExpansion.expanded = true })
    await expect(page.getByRole('button', { name: languageEnglish.risuNest.ui.characterList })).toBeHidden()
    await expect(page.locator('.rs-sidebar')).toBeVisible()
    expect((await panel.boundingBox())!.width).toBe(collapsed)
})

test('a narrow drawer can show the current Playground and restore open quick settings', async ({ page }) => {
    await page.goto('/sidebarTouch.html?product&drawer')
    await expect(page.locator('[data-sidebar-drag-id="bot-1"]')).toBeVisible()
    await page.evaluate(() => {
        const app = window as any
        app.updateDeviceSettings({ sidebarColumns: 2 })
        app.selectedCharID.set(app.sidebarModel.db.characters.push({ chaId: '§playground', chats: [] }) - 1)
    })
    const back = page.getByRole('button', { name: languageEnglish.risuNest.ui.characterList })
    await page.getByRole('button', { name: languageEnglish.chatList }).tap()
    await expect(back).toBeVisible()
    await back.tap()
    await page.evaluate(() => {
        const app = window as any
        app.selectedCharID.set(1)
        app.QuickSettings.open = true
    })
    await expect(back).toBeVisible()
    await page.evaluate(() => (window as any).sideBarStore.set(false))
    await expect(back).toBeHidden()
    await page.evaluate(() => (window as any).sideBarStore.set(true))
    await expect(back).toBeVisible()
    await back.tap()
    await expect(back).toBeHidden()
    await page.getByRole('button', { name: languageEnglish.hotkeyDesc.quickSettings }).tap()
    await expect(back).toBeVisible()
})

test('real sidebar menus keep every item reachable on a short screen', async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 568, height: 320 })
    await page.goto('/sidebarTouch.html?product')
    await expect(page.locator('[data-sidebar-drag-id="bot-1"]')).toBeVisible()
    await page.evaluate(() => {
        document.body.style.height = '100%'
        const menu = (name: string) => ({ name, icon: '', iconType: 'none', callback() {} })
        ;(window as any).sidebarMenus.push(menu('Plugin A'), menu('Plugin B'))
    })
    const sidebar = page.locator('.rs-sidebar')
    // Script can scroll an overflow: hidden box that a finger cannot, so each item may come into view only
    // through boxes the user can scroll, and must then take the press itself.
    const reachable = async (items: Locator, count: number) => {
        await expect(items).toHaveCount(count)
        expect(await items.evaluateAll(buttons => buttons.flatMap((button, index) => {
            button.scrollIntoView({ block: 'nearest' })
            for (let box = button.parentElement; box; box = box.parentElement) {
                if (box.scrollTop !== 0 && !/auto|scroll/.test(getComputedStyle(box).overflowY)) return [index]
            }
            const { left, top, width, height } = button.getBoundingClientRect()
            const hit = document.elementFromPoint(left + width / 2, top + height / 2)
            return top >= 0 && top + height <= innerHeight && hit && button.contains(hit) ? [] : [index]
        }))).toEqual([])
    }
    const dropdown = sidebar.locator('.absolute.w-20.z-20')
    const toggle = sidebar.getByRole('button', { name: languageEnglish.menu, exact: true })
    await toggle.click()
    await expect(dropdown.getByRole('button', { name: 'Exit', exact: true })).toBeAttached()
    await reachable(dropdown.locator('button'), 8)
    await toggle.click()
    await page.evaluate(() => { (window as any).sidebarModel.db.hamburgerButtonBottom = true })
    await toggle.click()
    await expect(dropdown.getByRole('button', { name: 'Exit', exact: true })).toBeAttached()
    await reachable(dropdown.locator('button'), 8)
    await page.evaluate(() => {
        const app = window as any
        app.updateDeviceSettings({ sidebarColumns: 3 })
        app.sidebarModel.db.characterOrder[0] = { id: 'first', name: 'F', data: ['bot-1'] }
    })
    await sidebar.locator('[data-sidebar-drag-id="folder:first"] .avatar').tap()
    await expect(dropdown).toBeHidden()
    await expect(sidebar.locator('[data-sidebar-drag-id="bot-1"]')).toBeVisible()
    await page.evaluate(() => { (window as any).sidebarModel.db.menuSideBar = true })
    await expect(sidebar.getByRole('button', { name: 'Exit', exact: true })).toBeAttached()
    await reachable(sidebar.locator('button'), 6)
    expect(errors).toEqual([])
})
