import { describe, expect, it, vi } from 'vitest'

vi.mock('../saveCoordinatorHelpers', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../saveCoordinatorHelpers')>()
    return { ...actual, canonicalJson: vi.fn(actual.canonicalJson), canonicalClone: vi.fn(actual.canonicalClone) }
})

vi.mock('../../util', () => ({
    checkNullish: (value: unknown) => value === null || value === undefined,
    decryptBuffer: vi.fn(),
    encryptBuffer: vi.fn(),
    selectSingleFile: vi.fn(),
}))
vi.mock('../../alert', () => ({
    alertConfirm: vi.fn(async () => false),
    alertError: vi.fn(),
    alertMd: vi.fn(),
    alertNormal: vi.fn(),
    waitAlert: vi.fn(async () => undefined),
}))
vi.mock('../../process/memory/hypav3', () => ({
    createHypaV3Preset: (name: string, settings: unknown) => ({ name, settings }),
}))
vi.mock('../../gui/colorscheme', () => ({
    defaultColorScheme: {
        bgcolor: '#282a36',
        darkbg: '#21222c',
        borderc: '#44475a',
        selected: '#44475a',
        draculared: '#ff5555',
        textcolor: '#f8f8f2',
        textcolor2: '#6272a4',
        darkBorderc: '#282a36',
        darkbutton: '#282a36',
        type: 'dark',
    },
}))
vi.mock('../../translator/presets', () => ({
    normalizeTranslatorPresetState: vi.fn(),
}))
vi.mock('../../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { db: { characters: [] } },
        selectedCharID: writable(-1),
    }
})
vi.mock('../../model/modellist', () => ({
    LLMFlags: {},
    LLMFormat: {
        Ollama: 'ollama',
        OpenAICompatible: 'openai-compatible',
    },
    LLMTokenizer: {},
}))
import type { Database } from '../database.svelte'
import {
    checkCharOrder,
    prepareDatabaseForPersistence,
    prepareDatabaseForBootstrap,
    preparePersistentRootForWorkingSet,
} from '../databasePreparation'
import type { PersistentRoot } from '../persistentDataStore'
import { fixtureDatabase } from './persistentDataFixtures'
import { canonicalClone, canonicalJson } from '../saveCoordinatorHelpers'

function deterministicIds(...ids: string[]): () => string {
    let index = 0
    return () => ids[index++]
}

describe('prepareDatabaseForPersistence', () => {
    it('detaches nested replacement input synchronously without an encoded copy', async () => {
        const options = { now: 1_700_000_000_000 }
        const input = await prepareDatabaseForPersistence(fixtureDatabase, options)
        const expected = structuredClone(input)
        vi.mocked(canonicalJson).mockClear()
        const preparing = prepareDatabaseForPersistence(input, options)
        input.username = 'Changed after preparation started'
        input.characters[0].name = 'Changed nested input'
        const prepared = await preparing

        expect(prepared).toEqual(expected)
        expect(canonicalJson).not.toHaveBeenCalled()
        expect(prepared).not.toBe(input)
        expect(prepared.characters[0]).not.toBe(input.characters[0])
    })

    it('prepares a database handed over at startup in place, as a kept one is prepared', async () => {
        const input = await prepareDatabaseForPersistence(fixtureDatabase, {
            now: 1_700_000_000_000,
        })
        input.formatversion = 4
        input.loreBookToken = 400
        input.characters[0].chaId = ''
        const options = {
            now: 1_700_000_000_000,
            createId: () => 'synthetic-prepared-id',
        }

        const expected = await prepareDatabaseForPersistence(input, options)
        vi.mocked(canonicalJson).mockClear()
        vi.mocked(canonicalClone).mockClear()
        const prepared = await prepareDatabaseForBootstrap(input, options)
        expect(canonicalJson).not.toHaveBeenCalled()
        expect(canonicalClone).not.toHaveBeenCalled()
        expect(prepared).toBe(input)
        expect(prepared).toEqual(expected)
    })

    it('normalizes root data without treating the catalog order as missing characters', async () => {
        const database = structuredClone(fixtureDatabase)
        database.formatversion = 4
        database.loreBookToken = 400
        database.characterOrder = [
            {
                name: 'Favorites',
                id: 'folder-favorites',
                color: '#ffffff',
                data: ['char-a', 'missing-character'],
            },
            'char-b',
        ]
        const { characters: _characters, botPresets: _botPresets, ...root } = database
        root.pluginStorageMeta = {
            synthetic: { plugin: 'synthetic-plugin', updatedAt: 1 },
        }
        delete (root as Partial<PersistentRoot>).language
        const original = structuredClone(root)
        vi.mocked(canonicalJson).mockClear()
        vi.mocked(canonicalClone).mockClear()

        const prepared = await preparePersistentRootForWorkingSet(root, {
            now: 1_700_000_000_000,
        })

        expect(canonicalJson).not.toHaveBeenCalled()
        expect(canonicalClone).not.toHaveBeenCalled()
        expect(prepared).not.toHaveProperty('characters')
        expect(prepared).not.toHaveProperty('botPresets')
        expect(prepared).not.toHaveProperty('pluginStorageMeta')
        expect(prepared.formatversion).toBe(5)
        expect(prepared.loreBookToken).toBe(8000)
        expect(prepared.language).toBe('en')
        expect(prepared.characterOrder).toEqual(original.characterOrder)
    })

    it('does not mark character migrations complete while preparing only the root', async () => {
        const database = structuredClone(fixtureDatabase)
        const { characters: _characters, botPresets: _botPresets, ...root } = database
        delete (root as Partial<PersistentRoot>).formatversion
        root.loreBookToken = 400

        const prepared = await preparePersistentRootForWorkingSet(root, {
            now: 1_700_000_000_000,
        })

        expect(prepared.formatversion).toBeUndefined()
        expect(prepared.loreBookToken).toBe(8000)
    })

    it('keeps format version 2 pending until character migration can run', async () => {
        const database = structuredClone(fixtureDatabase)
        const { characters: _characters, botPresets: _botPresets, ...root } = database
        root.formatversion = 2

        const prepared = await preparePersistentRootForWorkingSet(root, {
            now: 1_700_000_000_000,
        })

        expect(prepared.formatversion).toBe(2)
    })

    it('normalizes a detached database without changing the input', async () => {
        const input = structuredClone(fixtureDatabase)
        input.formatversion = 0
        input.loreBookToken = 400
        input.customBackground = 'C:\\legacy\\assets\\root-bg.png'
        input.appearancePresets = [
            { id: 'ap-legacy', name: 'Legacy', customBackground: 'C:\\legacy\\assets\\preset-bg.png' } as Database['appearancePresets'][number],
        ]
        delete (input as Partial<Database>).language
        const original = structuredClone(input)

        const prepared = await prepareDatabaseForPersistence(input, { now: 1_700_000_000_000 })

        expect(input).toEqual(original)
        expect(prepared).not.toBe(input)
        expect(prepared.formatversion).toBe(5)
        expect(prepared.loreBookToken).toBe(8000)
        expect(prepared.language).toBe('en')
        expect(prepared.customBackground).toBe('assets/root-bg.png')
        expect(prepared.appearancePresets[0].customBackground).toBe('assets/preset-bg.png')
    })

    it('assigns unique character and chat IDs from one deterministic namespace', async () => {
        const input = structuredClone(fixtureDatabase)
        input.characters[0].chaId = ''
        input.characters[0].chats[0].id = 'shared-id'
        input.characters[1].chaId = 'shared-id'
        input.characters[1].chats[0].id = 'shared-id'
        input.characters[1].chats[1].id = ''

        const prepared = await prepareDatabaseForPersistence(input, {
            createId: deterministicIds(
                'new-character',
                'new-character-2',
                'new-chat',
                'new-chat-2',
            ),
            now: 0,
        })

        const ids = prepared.characters.flatMap((character) => [
            character.chaId,
            ...character.chats.map((chat) => chat.id),
        ])
        expect(ids).toEqual([
            'new-character',
            'shared-id',
            'new-character-2',
            'new-chat',
            'new-chat-2',
            'char-c',
            'conv-trash',
        ])
        expect(new Set(ids).size).toBe(ids.length)
    })

    it('repairs character order after final IDs while retaining valid folders', async () => {
        const input = structuredClone(fixtureDatabase)
        input.characters[0].chaId = ''
        input.characterOrder = [
            {
                name: 'Favorites',
                id: 'folder-favorites',
                color: '#ffffff',
                data: ['char-a', 'missing-character'],
            },
            'missing-character',
            'char-c',
        ]

        const prepared = await prepareDatabaseForPersistence(input, {
            createId: deterministicIds('char-beta'),
            now: 1_700_000_000_000,
        })

        expect(prepared.characterOrder).toEqual([
            { name: 'Favorites', id: 'folder-favorites', color: '#ffffff', data: ['char-a'] },
            'char-beta',
        ])
        expect(input.characterOrder).toEqual([
            {
                name: 'Favorites',
                id: 'folder-favorites',
                color: '#ffffff',
                data: ['char-a', 'missing-character'],
            },
            'missing-character',
            'char-c',
        ])
    })

    it('leaves the input unchanged when preparation fails', async () => {
        const input = structuredClone(fixtureDatabase)
        input.characters[0].chaId = ''
        const original = structuredClone(input)

        await expect(
            prepareDatabaseForPersistence(input, {
                createId: () => {
                    throw new Error('ID allocation failed')
                },
                now: 0,
            }),
        ).rejects.toThrow('ID allocation failed')
        expect(input).toEqual(original)
    })

    it('repairs character order in place, leaves out the playground character and preserves retained folder identity', () => {
        const database = structuredClone(fixtureDatabase)
        database.characters.push({ ...structuredClone(database.characters[0]), chaId: '§playground' })
        const folder = {
            name: 'Favorites',
            id: 'folder-favorites',
            color: '#ffffff',
            data: ['char-a', 'missing-character', '§playground'],
        }
        database.characterOrder = [folder, 'missing-character', '§playground']
        const order = database.characterOrder

        checkCharOrder(database)

        expect(database.characterOrder).toBe(order)
        expect(database.characterOrder[0]).toBe(folder)
        expect(folder.data).toEqual(['char-a'])
        expect(database.characterOrder).not.toContain('§playground')
    })

    it('keeps the first place of a repeated character and both folders of a repeated folder ID, in a database and in a stored root', async () => {
        const database = structuredClone(fixtureDatabase)
        database.characters = ['a', 'b', 'c', 'd'].map((chaId) => ({ ...structuredClone(database.characters[0]), chaId, chats: [] }))
        const folder = (id: string, name: string, ...data: string[]) => ({ id, name, color: '', data })
        const repeated = () => ['a', folder('f', 'First', 'b', 'a', 'b'), folder('f', 'Second', 'c'), folder('g', 'Third', 'c'), 'a', 'd']
        const repaired = ['a', folder('f', 'First', 'b'), folder('f-2', 'Second', 'c'), 'd']

        database.characterOrder = repeated()
        checkCharOrder(database)
        expect(database.characterOrder).toEqual(repaired)

        const { characters: _characters, botPresets: _botPresets, ...root } = structuredClone(fixtureDatabase)
        const prepareOrder = async (characterOrder: unknown) =>
            (await preparePersistentRootForWorkingSet({ ...root, characterOrder } as PersistentRoot, { now: 0 })).characterOrder
        expect(await prepareOrder(repeated())).toEqual(repaired)
        // A damaged folder must not keep the app from starting.
        expect(await prepareOrder(['a', { id: 'f', name: 'No list', color: '' }])).toEqual(['a', folder('f', 'No list')])
    })

    it('retains a folder emptied by invalid-ID repair until the next call', () => {
        const database = structuredClone(fixtureDatabase)
        const folder = {
            name: 'Missing',
            id: 'folder-missing',
            color: '#ffffff',
            data: ['missing-character'],
        }
        database.characterOrder = [folder]

        checkCharOrder(database)

        expect(database.characterOrder[0]).toBe(folder)
        expect(folder.data).toEqual([])

        checkCharOrder(database)
        expect(database.characterOrder).not.toContain(folder)
    })
})
