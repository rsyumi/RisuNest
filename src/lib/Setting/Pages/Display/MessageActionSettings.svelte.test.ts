import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import type { MessageActionId, MessageActionPlace } from 'src/ts/messageActions'

vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('src/ts/stores.svelte', () => {
    const DBState = $state({ db: {} })
    return { DBState }
})
const confirm = vi.hoisted(() => vi.fn(async () => true))
vi.mock('src/ts/alert', () => ({ alertConfirm: confirm }))
const sortable = vi.hoisted(() => ({ options: new Map<HTMLElement, any>() }))
vi.mock('sortablejs', () => ({ default: { create: (element: HTMLElement, options: unknown) => {
    sortable.options.set(element, options)
    return { destroy() {} }
} } }))

import { DBState } from 'src/ts/stores.svelte'
import MessageActionSettings from './MessageActionSettings.svelte'

let instance: ReturnType<typeof mount>
const group = (place: MessageActionPlace) => document.querySelector<HTMLElement>(`[data-place="${place}"]`)!
const chip = (id: MessageActionId) => document.querySelector<HTMLButtonElement>(`[data-action="${id}"]`)!
const end = (place: MessageActionPlace) => group(place).querySelector<HTMLButtonElement>(':scope > button:not([data-action])')
const shown = () => Object.fromEntries((['always', 'wide', 'menu', 'hidden'] as const)
    .map(place => [place, [...group(place).querySelectorAll<HTMLElement>('[data-action]')].map(element => element.dataset.action)]))
const stored = () => $state.snapshot(DBState.db.messageActions)

async function press(button: HTMLButtonElement) {
    button.focus()
    button.click()
    await tick()
    await tick()
}

/** Drops a button before another one, as Sortable leaves the page when a drag ends with `type`. */
async function drag(id: MessageActionId, place: MessageActionPlace, before: MessageActionId | null, type: string) {
    const item = chip(id)
    const from = item.parentElement!
    const oldIndex = [...from.querySelectorAll('[data-action]')].indexOf(item)
    const options = sortable.options.get(from)
    options.onStart({ item, from })
    const to = group(place)
    to.insertBefore(item, before ? chip(before) : to.firstChild)
    const newIndex = [...to.querySelectorAll('[data-action]')].indexOf(item)
    options.onEnd({ item, from, to, oldIndex, newIndex, originalEvent: new Event(type) })
    await tick()
}

beforeEach(async () => {
    DBState.db = {} as typeof DBState.db
    instance = mount(MessageActionSettings, { target: document.body })
    document.querySelector('button')!.click()
    await tick()
})

afterEach(async () => {
    await unmount(instance)
    document.body.replaceChildren()
    sortable.options.clear()
    confirm.mockReset()
})

const defaults = {
    always: ['translate', 'edit'], wide: ['copy', 'tts', 'remove'], menu: ['bookmark', 'branch', 'disable', 'cut'], hidden: [],
}

it('moves a button with two presses and leaves the focus on it', async () => {
    expect(shown()).toEqual(defaults)
    expect(end('hidden')).toBeNull()

    await press(chip('copy'))
    expect(chip('copy').getAttribute('aria-pressed')).toBe('true')
    expect(document.body.textContent).toContain(language.messageActionsDrop)
    expect(stored()).toBeUndefined()

    await press(end('hidden')!)
    expect(shown()).toEqual({ ...defaults, wide: ['tts', 'remove'], hidden: ['copy'] })
    expect(document.activeElement).toBe(chip('copy'))
    expect(end('hidden')).toBeNull()

    await press(chip('cut'))
    await press(chip('edit'))
    expect(shown()).toEqual({ always: ['translate', 'cut', 'edit'], wide: ['tts', 'remove'], menu: ['bookmark', 'branch', 'disable'], hidden: ['copy'] })
    expect(document.activeElement).toBe(chip('cut'))
    expect(stored()).toEqual([
        { id: 'translate', place: 'always' }, { id: 'cut', place: 'always' }, { id: 'edit', place: 'always' },
        { id: 'tts', place: 'wide' }, { id: 'remove', place: 'wide' }, { id: 'bookmark', place: 'menu' },
        { id: 'branch', place: 'menu' }, { id: 'disable', place: 'menu' }, { id: 'copy', place: 'hidden' },
    ])
})

it('puts a picked button back down when it is pressed again', async () => {
    await press(chip('copy'))
    await press(chip('copy'))
    expect(chip('copy').getAttribute('aria-pressed')).toBe('false')
    expect(shown()).toEqual(defaults)
    expect(stored()).toBeUndefined()
})

it('stores the place a drag ends in and nothing for a drag that is called off', async () => {
    await drag('copy', 'menu', 'branch', 'pointercancel')
    expect(shown()).toEqual(defaults)
    expect(stored()).toBeUndefined()

    await drag('copy', 'menu', 'branch', 'pointerup')
    expect(shown()).toEqual({ ...defaults, wide: ['tts', 'remove'], menu: ['bookmark', 'copy', 'branch', 'disable', 'cut'] })
    await drag('cut', 'menu', 'bookmark', 'pointerup')
    expect(shown().menu).toEqual(['cut', 'bookmark', 'copy', 'branch', 'disable'])
})

it('goes back to the default layout only when that is confirmed', async () => {
    await press(chip('copy'))
    await press(end('hidden')!)
    const reset = [...document.querySelectorAll('button')].find(button => button.textContent!.trim() === language.messageActionsReset)!
    confirm.mockResolvedValueOnce(false)
    await press(reset)
    expect(shown().hidden).toEqual(['copy'])
    confirm.mockResolvedValueOnce(true)
    await press(reset)
    expect(shown()).toEqual(defaults)
    expect(stored()).toBeUndefined()
})
