import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import type { Database, botPreset } from 'src/ts/storage/database.svelte'
import { adoptEffectivePresetSelection, flushEffectivePresetEdits, observeEffectivePresetDerive, presetMirrorMap, setEffectivePresetBinding } from 'src/ts/storage/effectiveIdentityState'
import { flushPresetEditorEdits, syncPresetEditorTarget } from 'src/ts/storage/presetEditor.svelte'
import { DBState, settingsOpen } from 'src/ts/stores.svelte'
import ModelGridPicker from './ModelGridPicker.svelte'

vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    const DBState = $state({ db: {} as Database })
    return {
        DBState, settingsOpen: writable(false), MobileGUI: writable(false), MobileGUIStack: writable(0),
        MobileSideBar: writable(0), selectedCharID: writable(0),
    } satisfies Partial<typeof import('src/ts/stores.svelte')>
})
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => DBState.db }))
vi.mock('src/ts/globalApi.svelte', () => ({}))

function apply(db: Database, preset: botPreset): void {
    const fields = db as unknown as Record<string, unknown>
    const record = preset as unknown as Record<string, unknown>
    for (const [key, field] of Object.entries(presetMirrorMap)) {
        if (Object.hasOwn(record, field)) fields[key] = $state.snapshot(record[field])
    }
}

const model = (id: string, name: string) => ({ id, name, context_length: 1000, description: '', pricing: { prompt: '0', completion: '0' } })
const chosen = () => DBState.db.botPresets.map(preset => [preset.name, preset.openrouterRequestModel, preset.openrouterRequestModelName])
let instance: ReturnType<typeof mount> | undefined
let respond: (() => void) | undefined

beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise(resolve => {
        respond = () => resolve(new Response(JSON.stringify({ data: [model('maker/picked', 'Maker: Picked')] })))
    })))
    DBState.db = {
        botPresetsId: 0,
        botPresets: ['selected', 'other', 'applied'].map(name => ({
            id: name, name, openrouterRequestModel: `maker/${name}`, openrouterRequestModelName: `Name ${name}`,
        })),
        characters: [], openrouterKey: crypto.randomUUID(), openrouterInputMode: 'list',
    } as unknown as Database
    observeEffectivePresetDerive({
        beforeDerive: flushPresetEditorEdits,
        afterDerive: (db) => syncPresetEditorTarget(db, apply),
    })
    // The open chat uses its own preset while the settings edit the selected one.
    setEffectivePresetBinding(DBState.db, 'applied', apply)
    settingsOpen.set(true)
})

afterEach(async () => {
    if (instance) await unmount(instance)
    instance = undefined
    settingsOpen.set(false)
    observeEffectivePresetDerive(undefined)
    vi.unstubAllGlobals()
    document.body.replaceChildren()
})

function save() {
    flushPresetEditorEdits(DBState.db)
    flushEffectivePresetEdits(DBState.db)
}
const buttonWith = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent!.includes(text))

it('writes the picked model to the preset edited when it is picked, not to one edited while the list loaded', async () => {
    instance = mount(ModelGridPicker, { target: document.body, props: { source: 'openrouter' } })
    await vi.waitFor(() => expect(respond).toBeDefined())

    DBState.db.botPresetsId = 1
    adoptEffectivePresetSelection(DBState.db, apply)
    flushSync()
    respond!()
    await vi.waitFor(() => expect(buttonWith('Picked')).toBeDefined())
    expect(document.body.textContent).toContain('Name other')
    save()
    expect(chosen()).toEqual([
        ['selected', 'maker/selected', 'Name selected'], ['other', 'maker/other', 'Name other'], ['applied', 'maker/applied', 'Name applied'],
    ])

    buttonWith('Picked')!.click()
    await tick()
    save()
    expect(chosen()).toEqual([
        ['selected', 'maker/selected', 'Name selected'], ['other', 'maker/picked', 'Picked'], ['applied', 'maker/applied', 'Name applied'],
    ])
})

it('clears the name of the edited preset when a model is typed', async () => {
    instance = mount(ModelGridPicker, { target: document.body, props: { source: 'openrouter' } })
    await tick()
    buttonWith(language.modelGridManualInput)!.click()
    await tick()
    const input = document.querySelector('input')!
    expect(input.value).toBe('maker/selected')
    input.value = 'maker/typed'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await tick()
    save()
    expect(chosen()).toEqual([
        ['selected', 'maker/typed', ''], ['other', 'maker/other', 'Name other'], ['applied', 'maker/applied', 'Name applied'],
    ])
})
