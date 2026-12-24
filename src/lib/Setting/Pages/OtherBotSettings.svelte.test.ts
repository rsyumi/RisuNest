import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'

// Startup store effects normally run after a database has loaded.
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())

import { mount, tick, unmount } from 'svelte'
import { language } from 'src/lang'
import { alertStore, selectedCharID } from 'src/ts/stores.svelte'
import { getDatabase, setDatabaseLite, type Database } from 'src/ts/storage/database.svelte'
import OtherBotSettings from './OtherBotSettings.svelte'

const edit = { model_id: 'a/edit', name: 'Zoom', base_price: 0.1, type: 'image-to-image', loras: true }
const draw = { model_id: 'z/draw', name: 'Draw', base_price: 0.02, type: 'text-to-image', loras: false }
const unpriced = { model_id: 'm/unpriced', name: 'Mist', type: 'text-to-image', loras: false }
const saved = [1, 2, 3, 4].map((i) => ({ path: `owner/lora-${i}`, scale: i / 10 }))

function button(label: string) {
    return [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === label)!
}

function option(id: string) {
    return document.querySelector<HTMLOptionElement>(`option[value="${id}"]`)
}

async function openSettings(model: string) {
    const db = getDatabase()
    db.wavespeedImage = {
        key: 'synthetic-key',
        model,
        loras: structuredClone(saved),
        reference_mode: 'character',
        reference_image: 'assets/synthetic.png',
        reference_base64image: 'AP8=',
    }
    const settings = mount(OtherBotSettings, { target: document.body })
    onTestFinished(() => unmount(settings))
    await tick()
    return db.wavespeedImage
}

async function loadModels() {
    button(language.imageGeneration).click()
    await tick()
    button('Refresh Models').click()
    await vi.waitFor(() => expect(option(draw.model_id)).not.toBeNull())
}

async function selectModel(id: string) {
    const selector = option(edit.model_id)!.closest('select')!
    // Happy DOM implements :checked for inputs only. Svelte queries it on select elements.
    const querySelector = selector.querySelector.bind(selector)
    vi.spyOn(selector, 'querySelector').mockImplementation((query: string) => query === ':checked'
        ? [...selector.options].find((candidate) => candidate.selected) ?? null
        : querySelector(query))
    selector.value = id
    selector.dispatchEvent(new Event('change', { bubbles: true }))
    await tick()
}

beforeEach(() => {
    setDatabaseLite({
        supaModelType: 'none',
        sdProvider: 'wavespeed',
        usePlainFetch: true,
    } as Database)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({
        code: 200,
        data: [edit, unpriced, draw].map(({ loras, ...model }) => ({
            ...model,
            api_schema: { api_schemas: [{ request_schema: { properties: loras ? { loras: {} } : {} } }] },
        })),
    }))
})

afterEach(() => {
    alertStore.set({ type: 'none', msg: '' })
    vi.restoreAllMocks()
})

describe('WaveSpeed settings', () => {
    it('keeps saved LoRAs when the page opens and while one is edited', async () => {
        const config = await openSettings(edit.model_id)
        expect(config.loras).toEqual(saved)

        await loadModels()
        const input = [...document.querySelectorAll('input')].find((field) => field.value === saved[0].path)!
        input.value = 'owner/updated'
        input.dispatchEvent(new Event('input', { bubbles: true }))
        await tick()
        expect(config.loras).toEqual([{ ...saved[0], path: 'owner/updated' }, ...saved.slice(1)])

        await selectModel('')
        expect(config.loras).toHaveLength(saved.length)
        await selectModel(draw.model_id)
        expect(config.loras).toBeUndefined()
    })

    it('lists models by name and shows a price only when there is one', async () => {
        await openSettings('')
        await loadModels()

        const labels = [draw, unpriced, edit].map((model) => option(model.model_id)!)
        expect([...labels[0].closest('select')!.options].slice(-3)).toEqual(labels)
        expect(labels[0].textContent).toContain(`${language.modelSettings.price}: 0.02`)
        expect(labels[1].textContent).not.toContain(language.modelSettings.price)
        expect(labels[1].textContent).not.toContain('undefined')
    })

    it('drops the reference image only for a model that takes no image', async () => {
        const reference = {
            reference_mode: 'character', reference_image: 'assets/synthetic.png', reference_base64image: 'AP8=',
        }
        const config = await openSettings('')
        await loadModels()

        await selectModel(edit.model_id)
        expect(config).toMatchObject(reference)
        await selectModel(draw.model_id)
        expect(config).toMatchObject({
            reference_mode: '', reference_image: undefined, reference_base64image: undefined,
        })
    })
})

describe('the largest HypaV3 memory ratio', () => {
    const { hypaV3Settings } = language
    const ratio = () => [...document.querySelectorAll('span')]
        .find((node) => node.textContent.trim() === hypaV3Settings.maxMemoryTokensRatioLabel)
        ?.parentElement!.querySelector<HTMLInputElement>('input[disabled]')!.value
    const settled = (value: string) => vi.waitFor(() => expect(ratio()).toBe(value), { timeout: 10_000 })

    function openMemorySettings(selected: number) {
        const owner = (chaId: string, messages: string[]) => ({
            type: 'character', chaId, name: chaId, desc: '', firstMessage: '', emotionImages: [], chatPage: 0,
            chats: [{ id: `${chaId}-chat`, fmIndex: -1, message: messages.map((data) => ({ role: 'user', data })) }],
        })
        setDatabaseLite({
            hypaV3: true,
            hypaV3PresetId: 0,
            hypaV3Presets: [4, 1].map((queryChatCount) => ({ name: `Keeps ${queryChatCount}`, settings: { queryChatCount } })),
            characters: [owner('short', []), owner('long', ['a', 'b', 'c', 'd'])],
            aiModel: 'reverse_proxy',
            customTokenizer: 'o200k_base',
            maxContext: 1000,
            maxResponse: 100,
            loreBookToken: 0,
            promptTemplate: [{ type: 'description' }],
            promptSettings: { trimStartNewChat: true },
        } as unknown as Database)
        selectedCharID.set(selected)
        const settings = mount(OtherBotSettings, { target: document.body })
        onTestFinished(async () => {
            await unmount(settings)
            selectedCharID.set(-1)
        })
        return getDatabase()
    }

    it('shows the ratio with what the rest of the context holds', async () => {
        const db = openMemorySettings(0)
        // 50 spare tokens, 3 for each empty message and a response for each of the 3 missing ones.
        await settled('0.64')
        button(hypaV3Settings.overheadBreakdownLabel).click()
        await tick()
        const shown = document.body.textContent
        expect(shown).toContain(`${hypaV3Settings.overheadItems.recentChats} 303 (30.3%)`)
        expect(shown).toContain(`${hypaV3Settings.overheadTotalLabel} 356 (35.6%)`)
        expect(shown).not.toContain(hypaV3Settings.overheadItems.lorebook)

        db.maxResponse = 200
        await tick()
        expect(ratio()).toBe('0.64')
        await settled('0.34')
    })

    it('shows no ratio of the character or preset that was open before', async () => {
        const db = openMemorySettings(0)
        await settled('0.64')
        selectedCharID.set(1)
        await tick()
        expect(ratio()).toBe('')
        await settled('0.93')

        db.hypaV3PresetId = 1
        await tick()
        expect(ratio()).toBe('')
        await settled('0.94')
    })

    it('asks for a character when none is open', async () => {
        openMemorySettings(-1)
        await tick()
        expect(document.body.textContent).toContain(hypaV3Settings.maxMemoryTokensRatioNoCharacter)
        expect(ratio()).toBeUndefined()
    })
})
