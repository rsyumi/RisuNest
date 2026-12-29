import { test, expect } from './fixture'
import type { Page } from '@playwright/test'

const top = (page: Page, index: number) => page.locator(`[data-message="${index}"]`).evaluate(element => element.getBoundingClientRect().top)
const position = (page: Page) => page.evaluate(() => window.chatPlace.list.scrollTop)

/** WebKit goes on for some frames after a turn of the wheel. */
const wheelRest = (page: Page) => page.evaluate(() => new Promise<void>(resolve => {
    let last = NaN, still = 0
    const frame = () => {
        const now = window.chatPlace.list.scrollTop
        still = now === last ? still + 1 : 0
        last = now
        if (still < 10) requestAnimationFrame(frame)
        else resolve()
    }
    frame()
}))

/** Opens the chat and scrolls up, which ends the time in which the list stays at its end by itself. */
async function open(page: Page, query = '', last = 29) {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 800, height: 700 })
    await page.goto(`/chatPlace.html${query}`)
    await expect(page.locator(`[data-message="${last}"]`)).toHaveText(/^300/)
    // A height that changes while WebKit goes on after a turn of the wheel ends that turn.
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await page.mouse.move(400, 300)
    await page.mouse.wheel(0, -200)
    await expect.poll(() => position(page)).toBeLessThan(-100)
    await wheelRest(page)
    return errors
}
async function scrollToEnd(page: Page) {
    await page.mouse.wheel(0, 400)
    await expect.poll(() => position(page)).toBe(0)
}

for (const removedFirst of [false, true]) test(`a longer last message keeps the reading place at the end of the chat (removed first: ${removedFirst})`, async ({ page }) => {
    const errors = await open(page)
    await scrollToEnd(page)
    const last = page.locator('[data-message="29"]'), place = await top(page, 28)
    if (removedFirst) {
        await page.evaluate(() => window.chatPlace.replaceLast('reply'))
        await expect(last).toHaveCount(0)
    }
    await page.evaluate(() => window.chatPlace.replaceLast('reply', 900))
    await expect(last).toHaveText('900')
    await expect.poll(async () => Math.abs(await top(page, 28) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a last message that is drawn again where it is keeps the reading place at the end of the chat', async ({ page }) => {
    const errors = await open(page, '?whole')
    await scrollToEnd(page)
    const last = page.locator('[data-message="29"]'), place = await top(page, 28)
    await page.evaluate(() => window.chatPlace.changeLast(900))
    await expect(last).toHaveText('900')
    await expect.poll(async () => Math.abs(await top(page, 28) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a last message that is drawn again where it is and grows later leaves a reader above it where they are', async ({ page }) => {
    const errors = await open(page, '?whole')
    await page.mouse.wheel(0, -700)
    await expect.poll(() => position(page)).toBeLessThan(-800)
    await wheelRest(page)
    const read = await page.evaluate(() => Number([...window.chatPlace.list.querySelectorAll<HTMLElement>('[data-message]')].find(row => row.getBoundingClientRect().bottom > 0)!.dataset.message))
    const place = await top(page, read)
    await page.evaluate(() => window.chatPlace.changeLast('60+800'))
    await expect(page.locator('[data-message="29"]')).toHaveText('60+800')
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await expect.poll(async () => Math.abs(await top(page, read) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

for (const reader of ['last message', 'message before the last one']) test(`a removed earlier message leaves the reader at the ${reader}`, async ({ page }) => {
    const errors = await open(page)
    await page.evaluate(() => window.chatPlace.replaceLast('reply', 1500))
    await expect(page.locator('[data-message="29"]')).toHaveText('1500')
    await page.evaluate(() => window.chatPlace.jump('latest message'))
    if (reader !== 'last message') {
        await page.mouse.wheel(0, -200)
        await expect.poll(() => top(page, 29)).toBeGreaterThan(100)
        await wheelRest(page)
    }
    const place = await top(page, 29)
    await page.evaluate(() => window.chatPlace.remove(20))
    await expect(page.locator('[data-message="29"]')).toHaveCount(0)
    await expect(page.locator('[data-message="28"]')).toHaveText('1500')
    await expect.poll(async () => Math.abs(await top(page, 28) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a removed earlier message leaves the reader at a message that is drawn after the ones below it', async ({ page }) => {
    const errors = await open(page, '?tall=26')
    await page.mouse.wheel(0, -400)
    await expect.poll(() => position(page)).toBeLessThan(-500)
    await wheelRest(page)
    await expect(page.locator('[data-message="26"]')).toHaveText('500')
    const place = await top(page, 26)
    expect(place).toBeLessThan(0)
    // The messages below it stay where they are meanwhile.
    const moved = await page.evaluate(async () => {
        const last = () => Math.max(...[...window.chatPlace.list.querySelectorAll('[data-chat-index]')].map(row => row.getBoundingClientRect().top))
        const start = last()
        let moved = 0
        window.chatPlace.remove(10)
        while (document.querySelector('[data-message="25"]')?.textContent !== '500') {
            await new Promise(resolve => requestAnimationFrame(() => setTimeout(resolve)))
            moved = Math.max(moved, Math.abs(last() - start))
        }
        return moved
    })
    expect(moved).toBeLessThan(1)
    await expect.poll(async () => Math.abs(await top(page, 25) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a removed earlier message leaves the reader above a message below the view that gets its height late', async ({ page }) => {
    const errors = await open(page, '?late=28')
    const height = (index: number) => page.locator(`[data-message="${index}"]`).evaluate(element => element.getBoundingClientRect().height)
    expect(await height(28)).toBe(700)
    await page.mouse.wheel(0, -900)
    await expect.poll(() => position(page)).toBeLessThan(-1000)
    await wheelRest(page)
    expect(await top(page, 28)).toBeGreaterThan(700)
    const place = await top(page, 27)
    await page.evaluate(() => window.chatPlace.remove(10))
    await expect(page.locator('[data-message="27"]')).toHaveText('300+400')
    await expect.poll(() => height(27)).toBe(700)
    await expect.poll(async () => Math.abs(await top(page, 26) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a chat that is opened again stays at its place when a message below it gets its height late', async ({ page }) => {
    await page.setViewportSize({ width: 800, height: 700 })
    await page.goto('/chatPlace.html?saved=20&late=21')
    await expect(page.locator('[data-message="21"]')).toHaveText('300+400')
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await expect.poll(() => top(page, 20)).toBe(50)
    await wheelRest(page)
    expect(await top(page, 20)).toBe(50)
})

const keyboard = { width: 800, height: 280 }

for (const { name, change } of [
    { name: 'the keyboard opens', change: (page: Page) => page.setViewportSize(keyboard) },
    { name: 'a message grows', change: (page: Page) => page.locator('[data-message="28"]').evaluate(element => { element.style.height = '1000px' }) },
    { name: 'the input grows before another commit', change: async (page: Page) => {
        await page.evaluate(() => {
            window.chatPlace.growInput(500)
            window.chatPlace.remove(3)
        })
        await expect(page.locator('[data-message="28"]')).toHaveCount(0)
    } },
]) test(`the end of the chat stays in view after its last message was removed when ${name}`, async ({ page }) => {
    const errors = await open(page)
    await scrollToEnd(page)
    await page.evaluate(() => window.chatPlace.replaceLast('reply'))
    await expect(page.locator('[data-message="29"]')).toHaveCount(0)
    const size = () => page.evaluate(() => window.chatPlace.list.scrollHeight - window.chatPlace.list.clientHeight)
    const before = await size()
    await change(page)
    await expect.poll(size).not.toBe(before)
    await wheelRest(page)
    expect(await position(page)).toBe(0)
    expect(errors).toEqual([])
})

const narrower = async (page: Page) => {
    await page.addStyleTag({ content: '@media (max-width: 600px) { [data-message] { height: 450px !important } }' })
    await page.setViewportSize({ width: 520, height: 700 })
}
const grown = (page: Page) => page.locator('[data-message="28"]').evaluate(element => { element.style.height = '600px' })
for (const { prior, up, name, change } of [
    { prior: 'opened again', up: 0, name: 'the list gets narrower', change: narrower },
    { prior: 'opened again', up: 0, name: 'a message grows', change: grown },
    { prior: 'opened again', up: 20, name: 'the list gets narrower', change: narrower },
    { prior: 'swiped', up: 0, name: 'the list gets narrower', change: narrower },
]) test(`the end of a chat that was ${prior} stays in view when ${name} (${up} px above the end)`, async ({ page }) => {
    const errors = await open(page)
    await scrollToEnd(page)
    if (up) {
        await page.mouse.wheel(0, -up)
        await expect.poll(() => position(page)).toBe(-up)
        await wheelRest(page)
    }
    if (prior === 'swiped') await page.evaluate(() => window.chatPlace.replaceLast('reply', 200))
    else await page.evaluate(() => window.chatPlace.reopen())
    await expect(page.locator('[data-message="29"]')).toHaveText(prior === 'swiped' ? '200' : '300')
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await wheelRest(page)
    const size = () => page.evaluate(() => window.chatPlace.list.scrollHeight)
    const before = await size()
    await change(page)
    await expect.poll(size).toBeGreaterThan(before)
    await wheelRest(page)
    expect(await position(page)).toBe(0)
    expect(errors).toEqual([])
})

for (const up of [600, 700, 800, 900]) test(`a reader above the end stays at the message when the list gets narrower and wide again (${up})`, async ({ page }) => {
    const errors = await open(page)
    await page.mouse.wheel(0, -up)
    await expect.poll(() => position(page)).toBeLessThan(-up - 100)
    await wheelRest(page)
    const read = await page.evaluate(() => {
        const start = (row: Element) => Math.abs(row.getBoundingClientRect().top)
        const rows = [...window.chatPlace.list.querySelectorAll('[data-message]')].filter(row => row.getBoundingClientRect().bottom > 0)
        return Number((rows.reduce((nearest, row) => start(row) < start(nearest) ? row : nearest) as HTMLElement).dataset.message)
    })
    const place = await top(page, read), height = () => page.locator('[data-message="29"]').evaluate(element => element.getBoundingClientRect().height)
    await narrower(page)
    await expect.poll(height).toBe(450)
    await expect.poll(async () => Math.abs(await top(page, read) - place)).toBeLessThan(1)
    await page.setViewportSize({ width: 800, height: 700 })
    await expect.poll(height).toBe(300)
    await expect.poll(async () => Math.abs(await top(page, read) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

test('a reader just above the end stays there when the input grows before another commit', async ({ page }) => {
    const errors = await open(page)
    await page.evaluate(() => window.chatPlace.growInput(60))
    await scrollToEnd(page)
    await page.mouse.wheel(0, -20)
    await expect.poll(() => position(page)).toBe(-20)
    await wheelRest(page)
    const end = await top(page, 29)
    await page.evaluate(() => window.chatPlace.growInput(260))
    await expect.poll(() => top(page, 29)).toBe(end - 200)
    await page.evaluate(() => window.chatPlace.remove(3))
    await expect(page.locator('[data-message="29"]')).toHaveCount(0)
    await wheelRest(page)
    expect(await position(page)).toBe(-20)
    expect(errors).toEqual([])
})

// Nobody has scrolled since the chat was opened.
for (const again of [false, true]) for (const change of ['swiped to', 'followed by']) test(`the last message of a chat that was opened${again ? ' again' : ''} is ${change} a long one`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 800, height: 700 })
    await page.goto('/chatPlace.html')
    const last = page.locator('[data-message="29"]')
    await expect(last).toHaveText('300')
    if (again) await page.evaluate(() => window.chatPlace.reopen())
    await expect(last).toHaveText('300')
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await wheelRest(page)
    const place = await top(page, 28)
    if (change === 'swiped to') await page.evaluate(() => window.chatPlace.replaceLast('reply', 1500))
    else await page.evaluate(() => window.chatPlace.append('reply', 1500))
    await expect(page.getByText('1500', { exact: true })).toHaveCount(1)
    await wheelRest(page)
    expect(Math.abs(await top(page, 28) - place)).toBeLessThan(1)
    expect(errors).toEqual([])
})

/** Leaves the chat for another one or another screen, and opens it again. */
const awayAndBack = async (page: Page, to: string, meanwhile?: () => Promise<void>) => {
    if (to === 'another chat') return await page.evaluate(() => window.chatPlace.reopen())
    await page.evaluate(() => window.chatPlace.leave())
    await meanwhile?.()
    await page.evaluate(() => window.chatPlace.comeBack())
}
const drawn = async (page: Page) => {
    await expect(page.locator('[data-chat-height-pending], [data-growing]')).toHaveCount(0)
    await wheelRest(page)
}

// The last message has a high picture and is drawn after the ones above it.
for (const to of ['another chat', 'another screen']) for (const comes of [false, true]) test(`a chat that was left at its end for ${to} opens at its end while its messages are drawn${comes ? ' and another one comes' : ''}`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 800, height: 700 })
    await page.goto('/chatPlace.html?slow=last&picture=29')
    const last = page.locator('[data-message="29"]')
    await expect(last).toHaveText('60+1500')
    await drawn(page)
    await page.mouse.move(400, 300)
    await page.mouse.wheel(0, -200)
    await expect.poll(() => position(page)).toBeLessThan(-100)
    await wheelRest(page)
    await page.mouse.wheel(0, 2000)
    await expect.poll(() => position(page)).toBe(0)
    await awayAndBack(page, to)
    await expect(page.locator('[data-message="28"]')).toHaveText('300')
    if (comes) await page.evaluate(() => window.chatPlace.append('reply', 200))
    await expect(last).toHaveText('60+1500')
    if (comes) await expect(page.locator('[data-message="30"]')).toHaveText('200')
    await drawn(page)
    // The other message can come after the last one was drawn, and is below it then.
    const end = await last.evaluate(element => element.getBoundingClientRect().bottom)
    expect(end).toBeLessThanOrEqual(701)
    expect(end).toBeGreaterThanOrEqual(comes ? 499 : 699)
    expect(errors).toEqual([])
})

// Nobody has read the message that it replaces.
for (const to of ['another chat', 'another screen']) test(`a chat that was left at its end for ${to} opens at its end when its last message is swiped to a long one before it is drawn`, async ({ page }) => {
    const errors = await open(page, '?slow=last')
    await scrollToEnd(page)
    await page.evaluate(() => window.chatPlace.holdLast())
    await awayAndBack(page, to)
    await expect(page.locator('[data-message="28"]')).toHaveText('300')
    await page.evaluate(() => window.chatPlace.replaceLast('reply', 900))
    await wheelRest(page)
    await page.evaluate(() => window.chatPlace.drawLast())
    await expect(page.locator('[data-message="29"]')).toHaveText('900')
    await drawn(page)
    expect(await position(page)).toBe(0)
    expect(errors).toEqual([])
})

for (const to of ['another chat', 'another screen']) for (const { read, up, comes } of [
    { read: 27, up: 1800, comes: '' }, { read: 27, up: 1800, comes: 'another one' }, { read: 27, up: 1800, comes: 'another last one' },
    { read: 29, up: 500, comes: '' }, { read: 29, up: 500, comes: 'another one' },
]) test(`a chat that was left above its end for ${to} opens at its place in message ${read} while its messages are drawn${comes && ` and ${comes} comes`}`, async ({ page }) => {
    const errors: string[] = []
    page.on('pageerror', error => errors.push(error.message))
    await page.setViewportSize({ width: 800, height: 700 })
    await page.goto('/chatPlace.html?slow=last&picture=29')
    await drawn(page)
    await page.mouse.move(400, 300)
    await page.mouse.wheel(0, -up)
    await expect.poll(() => position(page)).toBeLessThan(100 - up)
    await wheelRest(page)
    const place = await top(page, read)
    await awayAndBack(page, to)
    if (comes) await page.evaluate(comes => comes === 'another one' ? window.chatPlace.append('reply', 900) : window.chatPlace.replaceLast('reply', 900), comes)
    await expect(page.locator(`[data-message="${read}"]`)).toHaveCount(1)
    await drawn(page)
    expect(Math.abs(await top(page, read) - place)).toBeLessThanOrEqual(1)
    expect(errors).toEqual([])
})

for (const to of ['latest message', 'bottom'] as const) for (const order of ['last', 'first']) test(`a jump from far above to the ${to} ends at the end of the chat while the messages there are drawn, the last one ${order}, and grow`, async ({ page }) => {
    const errors = await open(page, `?many&slow=${order}`, 119)
    await page.evaluate(() => window.chatPlace.jump(5))
    await drawn(page)
    expect(await position(page)).toBeLessThan(-10_000)
    await page.evaluate(to => window.chatPlace.jump(to), to)
    await expect(page.locator('[data-message="119"]')).toHaveCount(1)
    await drawn(page)
    expect(await position(page)).toBe(0)
    expect(errors).toEqual([])
})

for (const order of ['last', 'first']) test(`a jump into the middle of a long chat shows its message where it was put while the messages around it are drawn, the last one ${order}, and grow`, async ({ page }) => {
    const errors = await open(page, `?many&slow=${order}`, 119)
    await page.evaluate(() => window.chatPlace.jump(50))
    const place = await top(page, 50)
    await drawn(page)
    expect(Math.abs(await top(page, 50) - place)).toBeLessThanOrEqual(1)
    expect(errors).toEqual([])
})

for (const up of [0, 12]) test(`a chat that was left ${up} px above its end for another screen opens at its end after a long message came`, async ({ page }) => {
    const errors = await open(page)
    await scrollToEnd(page)
    if (up) {
        await page.mouse.wheel(0, -up)
        await expect.poll(() => position(page)).toBe(-up)
        await wheelRest(page)
    }
    await awayAndBack(page, 'another screen', () => page.evaluate(() => window.chatPlace.append('reply', 1500)))
    await expect(page.locator('[data-message="30"]')).toHaveText('1500')
    await drawn(page)
    expect(await position(page)).toBe(0)
    expect(errors).toEqual([])
})

// A reply that is higher than the list when the keyboard opens would start above it.
for (const height of [150, 900]) test(`a new last message starts on the screen when the keyboard opened after one of ${height} px was removed`, async ({ page }) => {
    const errors = await open(page)
    const last = page.locator('[data-message="29"]')
    await page.evaluate(height => window.chatPlace.replaceLast('before', height), height)
    await expect(last).toHaveText(String(height))
    await page.mouse.wheel(0, height)
    await expect.poll(() => position(page)).toBe(0)
    await page.evaluate(() => window.chatPlace.replaceLast('reply'))
    await expect(last).toHaveCount(0)
    await page.setViewportSize(keyboard)
    await wheelRest(page)
    await page.evaluate(() => window.chatPlace.replaceLast('reply', 1500))
    await expect(last).toHaveText('1500')
    await expect.poll(async () => Math.abs(await top(page, 29) - Math.max(0, keyboard.height - height))).toBeLessThan(1)
    expect(errors).toEqual([])
})

// The second message is higher than the list, and the reader is at its end.
for (const { name, height, from } of [
    { name: 'where the one stood that the chat had jumped to', height: 300, from: 'start' },
    { name: 'at the top if the one before it started above', height: 3000, from: 'end' },
]) test(`a new last message starts ${name}`, async ({ page }) => {
    const errors = await open(page)
    const last = page.locator('[data-message="29"]')
    if (from === 'end') {
        await page.evaluate(height => window.chatPlace.replaceLast('before', height), height)
        await expect(last).toHaveText(String(height))
        await page.mouse.wheel(0, height)
        await expect.poll(() => position(page)).toBe(0)
    } else await page.evaluate(() => window.chatPlace.jump('latest message'))
    const start = Math.max(0, await top(page, 29))
    await page.evaluate(() => window.chatPlace.replaceLast('reply'))
    await expect(last).toHaveCount(0)
    await page.evaluate(() => window.chatPlace.replaceLast('reply', 1500))
    await expect(last).toHaveText('1500')
    await expect.poll(async () => Math.abs(await top(page, 29) - start)).toBeLessThan(1)
    expect(errors).toEqual([])
})
