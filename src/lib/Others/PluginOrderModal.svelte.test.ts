import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import type { PersistentDataRuntime } from 'src/ts/storage/persistentDataRuntime'

vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
const installed = vi.hoisted(() => ({ runtime: undefined as PersistentDataRuntime | undefined }))
// The window saves through the runtime of the store each test builds.
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async (importOriginal) => {
    const actual = await importOriginal<typeof import('src/ts/storage/persistentDataRuntime.svelte')>()
    return {
        ...actual,
        commitPreparedUnitIntent: (reason, prepare) => installed.runtime!.commitPreparedUnitIntent(reason, prepare),
    } satisfies typeof actual
})
const reload = vi.hoisted(() => vi.fn(async () => {}))
vi.mock('src/ts/plugins/plugins.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('src/ts/plugins/plugins.svelte')>(), loadPlugins: reload,
}))
const alertError = vi.hoisted(() => vi.fn())
vi.mock('src/ts/alert', async (importOriginal) => ({ ...await importOriginal<typeof import('src/ts/alert')>(), alertError }))
const sortable = vi.hoisted(() => ({ options: undefined as any }))
vi.mock('sortablejs', () => ({ default: { create: (_: HTMLElement, options: unknown) => {
    sortable.options = options
    return { destroy() {} }
} } }))

import { selectedCharID } from 'src/ts/stores.svelte'
import { getDatabase, normalizeDatabaseDefaults, setDatabase, type Database } from 'src/ts/storage/database.svelte'
import { createPersistentDataRuntime } from 'src/ts/storage/persistentDataRuntime'
import { createProductionStateAdapter } from 'src/ts/storage/persistentDataRuntime.svelte'
import { arrangePluginNames } from 'src/ts/plugins/pluginOrder'
import { createPersistentStoreHarness, type PersistentStoreHarness } from '../../../tests/support/persistentStoreHarness'
import PluginOrderModal from './PluginOrderModal.svelte'

const plugin = (name: string, extra: object = {}) => ({
    name, displayName: `Plugin ${name}`, script: `// ${name}`, version: '3.0', enabled: true,
    arguments: { limit: 'int' }, realArg: { limit: 1 }, customLink: [], argMeta: {}, ...extra,
}) as Database['plugins'][number]

let harness: PersistentStoreHarness
let instance: ReturnType<typeof mount> | undefined
let closed: ReturnType<typeof vi.fn<() => void>>
const loaded: string[][] = []

beforeEach(async () => {
    const initial = normalizeDatabaseDefaults({} as Database)
    initial.botPresets[0].id = 'preset'
    initial.personas[0].id = 'persona'
    initial.plugins = [plugin('a'), plugin('old', { version: '2.1' }), plugin('b', { enabled: false }), plugin('c')]
    harness = await createPersistentStoreHarness(initial)
    setDatabase(structuredClone(initial))
    selectedCharID.set(-1)
    installed.runtime = createPersistentDataRuntime({ store: harness.store, state: createProductionStateAdapter(), prepareDatabase: async (value) => value })
    await installed.runtime.initializeActiveWorkingSet(getDatabase())
    loaded.length = 0
    reload.mockImplementation(async () => { loaded.push(live()) })
    closed = vi.fn<() => void>()
    instance = mount(PluginOrderModal, { target: document.body, props: { onclose: closed } })
    await tick()
})

afterEach(async () => {
    if (instance) await unmount(instance)
    instance = undefined
    document.body.replaceChildren()
    vi.clearAllMocks()
})

const live = () => getDatabase().plugins.map(value => value.name)
const stored = async () => (await harness.store.readRoot()).value.plugins!.map(value => value.name)
const list = () => document.querySelector<HTMLElement>('.plugin-order-list')!
const shown = () => [...list().children].map(row => row.querySelector('.truncate')!.textContent)
const button = (label: string) => [...document.querySelectorAll('button')]
    .find(value => value.getAttribute('aria-label') === label || value.textContent!.trim() === label)!
async function press(label: string) {
    button(label).click()
    await tick()
}

/** Drops the row at `from` where the row at `to` is, as Sortable leaves it when a drag ends with `type`. */
async function drag(from: number, to: number, type: string) {
    const rows = [...list().children]
    sortable.options.onStart({ item: rows[from], from: list() })
    list().insertBefore(rows[from], to > from ? rows[to].nextSibling : rows[to])
    sortable.options.onEnd({ item: rows[from], from: list(), oldIndex: from, newIndex: to, originalEvent: new Event(type) })
    await tick()
}

it('stores the order set with the buttons and by dragging, then loads the plugins in it', async () => {
    expect(shown()).toEqual(['Plugin a', 'Plugin b', 'Plugin c'])
    expect(button(language.apply).disabled).toBe(true)
    await press(`${language.movePresetUp} Plugin b`)
    expect(shown()).toEqual(['Plugin b', 'Plugin a', 'Plugin c'])
    await drag(2, 0, 'pointerup')
    expect(shown()).toEqual(['Plugin c', 'Plugin b', 'Plugin a'])
    expect(live()).toEqual(['a', 'old', 'b', 'c'])

    await press(language.apply)
    await vi.waitFor(() => expect(closed).toHaveBeenCalled())
    expect(await stored()).toEqual(['c', 'old', 'b', 'a'])
    expect(loaded).toEqual([['c', 'old', 'b', 'a']])
    expect(getDatabase().plugins.find(value => value.name === 'b')!.enabled).toBe(false)
})

it('keeps what changed in the plugin list while the window was open', async () => {
    await press(`${language.movePresetDown} Plugin a`)
    getDatabase().plugins.splice(2, 1)
    getDatabase().plugins.push(plugin('added'))
    getDatabase().plugins[0].realArg.limit = 5
    await press(language.apply)
    await vi.waitFor(() => expect(closed).toHaveBeenCalled())
    expect(await stored()).toEqual(['a', 'old', 'c', 'added'])

    await unmount(instance!)
    instance = mount(PluginOrderModal, { target: document.body, props: { onclose: closed } })
    await tick()
    await press(`${language.movePresetUp} Plugin c`)
    getDatabase().plugins.push(plugin('later'))
    await press(language.apply)
    await vi.waitFor(() => expect(loaded).toHaveLength(2))
    expect(await stored()).toEqual(['c', 'old', 'a', 'added', 'later'])
    expect(live()).toEqual(await stored())
    expect((await harness.store.readRoot()).value.plugins!.find(value => value.name === 'a')!.realArg.limit).toBe(5)
})

it('changes nothing for an abandoned drag, and nothing when it is closed', async () => {
    await drag(0, 2, 'pointercancel')
    expect(shown()).toEqual(['Plugin a', 'Plugin b', 'Plugin c'])
    expect(button(language.apply).disabled).toBe(true)
    await press(`${language.movePresetDown} Plugin a`)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(closed).toHaveBeenCalledOnce()
    expect(live()).toEqual(['a', 'old', 'b', 'c'])
    expect(loaded).toEqual([])
})

it('stays open with the chosen order when the save fails', async () => {
    await press(`${language.movePresetDown} Plugin a`)
    harness.failNext('commit', new Error('synthetic save failure'))
    await press(language.apply)
    await vi.waitFor(() => expect(alertError).toHaveBeenCalled())
    await tick()
    expect(closed).not.toHaveBeenCalled()
    expect(loaded).toEqual([])
    expect(shown()).toEqual(['Plugin b', 'Plugin a', 'Plugin c'])
    expect(button(language.apply).disabled).toBe(false)
    expect(await stored()).toEqual(['a', 'old', 'b', 'c'])
})

it('returns every installed name once per record when names repeat', () => {
    expect(arrangePluginNames(['a', 'b', 'a', 'c'], ['c', 'c', 'a', 'gone', 'b'])).toEqual(['c', 'a', 'a', 'b'])
})
