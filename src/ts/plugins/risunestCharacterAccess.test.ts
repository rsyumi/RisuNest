import { afterEach, describe, expect, it, vi } from 'vitest'
import type { character } from '../storage/database.svelte'
import type { PersistentDataStore } from '../storage/persistentDataStore'
import { openProductionLibrary } from '../storage/tests/productionLibraryFixture'
import type { PluginDatabaseAccess } from './pluginDatabaseAccess'

const state = vi.hoisted(() => ({
    store: null as PersistentDataStore | null,
    readGranted: true,
    writeGranted: true,
    writeAsked: 0,
}))

vi.mock('../parser/parser.svelte', async () => (await import('../parser/parser.testSupport')).parserStubModule())
vi.mock('../gui/receivedDisplaySettings', () => ({ applyReceivedDisplaySettings: vi.fn(async () => undefined) }))
vi.mock('../storage/persistentDataStoreFactory', async (importOriginal) => ({
    ...await importOriginal<typeof import('../storage/persistentDataStoreFactory')>(),
    getPersistentDataStore: () => state.store,
    getRawPersistentDataStore: () => state.store,
}))

afterEach(() => {
    state.readGranted = true
    state.writeGranted = true
    state.writeAsked = 0
})

/// The fixture library with Beta and Alpha in the sidebar and Gamma in the trash, nothing open.
async function openLibrary(name: string) {
    const library = await openProductionLibrary(name, (store) => {
        state.store = store
    }, (initial) => {
        initial.characters.find((value) => value.chaId === 'char-c')!.trashTime = Date.now()
        initial.characterOrder = ['char-b', 'char-a']
    })
    const { get } = await import('svelte/store')
    const characters = await import('../characters')
    const { doingChat } = await import('../process/generationState')
    const { createCatalogCharacterStub } = await import('../storage/workingSetCatalog')
    const { flushPendingData } = await import('../storage/persistentDataRuntime.svelte')
    const { createRisunestCharacterAccess } = await import('./risunestCharacterAccess')
    const live = () => library.database.getDatabase()
    const context = {
        pluginName: 'synthetic-plugin',
        databaseAccess: {} as PluginDatabaseAccess,
        hasDatabasePermission: async () => state.readGranted,
        hasDatabaseWritePermission: async () => {
            state.writeAsked += 1
            return state.writeGranted
        },
        lifetimeSignal: new AbortController().signal,
    }
    const access = createRisunestCharacterAccess(context)
    const { createRisunestCharacterOrderAccess } = await import('./risunestCharacterOrderAccess')
    return {
        ...library,
        access,
        order: createRisunestCharacterOrderAccess(context),
        characters,
        doingChat,
        createCatalogCharacterStub,
        live,
        /** Opening a character leaves its activation edits unsaved. */
        async open(id: string) {
            expect(await characters.changeChar(live().characters.findIndex((value) => value.chaId === id))).toBe(true)
        },
        settle: () => flushPendingData('test-settle'),
        openId: () => live().characters[get(library.stores.selectedCharID)]?.chaId ?? null,
        resident: (id: string) => live().characters.find((value) => value.chaId === id),
        revision: async () => (await library.store.readRoot()).revision,
        storedOrder: async () => (await library.store.readRoot()).value.characterOrder,
    }
}

describe('plugin character access', { timeout: 30_000 }, () => {
    it('creates a blank character with the given fields last in the sidebar without opening it', async () => {
        const library = await openLibrary('risunest-character-create')
        await library.open('char-b')

        const result = await library.access.createCharacter({
            fields: { name: 'Synthetic', desc: 'Synthetic description', firstMessage: 'Synthetic greeting', lowLevelAccess: true },
        })

        expect(result).toEqual({ status: 'applied', id: expect.any(String), at: { index: 2 } })
        const id = (result as { id: string }).id
        const blank: Partial<character> = library.characters.createBlankChar()
        delete blank.chaId
        delete blank.chats
        expect((await library.store.readCharacter(id))?.value).toMatchObject({
            ...blank,
            name: 'Synthetic',
            desc: 'Synthetic description',
            firstMessage: 'Synthetic greeting',
            lowLevelAccess: true,
        })
        const conversations = await library.store.queryConversations({ characterId: id, order: 'configured', limit: 10 })
        expect(conversations.items).toHaveLength(1)
        expect(await library.storedOrder()).toEqual(['char-b', 'char-a', id])
        expect(library.live().characterOrder).toEqual(['char-b', 'char-a', id])
        expect(library.openId()).toBe('char-b')
    })

    it('rejects a bad argument, a host-owned field or a field the validator refuses before asking, and stores nothing', async () => {
        const library = await openLibrary('risunest-character-create-rejected')
        const revision = await library.revision()

        for (const input of [undefined, { name: 'Synthetic' }, { fields: ['Synthetic'] }]) {
            await expect(library.access.createCharacter(input)).rejects.toThrow(TypeError)
        }
        await expect(library.access.trashCharacter({ id: '' })).rejects.toThrow(TypeError)
        await expect(library.access.restoreCharacter('char-c')).rejects.toThrow(TypeError)
        for (const [key, value] of [['type', 'group'], ['chaId', 'group'], ['trashTime', 1]] as const) {
            expect(await library.access.createCharacter({ fields: { name: 'Synthetic', [key]: value } }))
                .toEqual({ status: 'rejected', reason: `${key} cannot be set` })
        }
        expect(await library.access.createCharacter({
            fields: { chats: [{ id: 'same', message: [] }, { id: 'same', message: [] }] },
        })).toEqual({ status: 'rejected', reason: 'Plugin character contains duplicate conversation ID same' })

        expect(state.writeAsked).toBe(0)
        expect(await library.revision()).toBe(revision)
        expect(library.live().characters.map((value) => value.chaId)).toEqual(['char-b', 'char-a', 'char-c'])
    })

    it('answers denied and stores nothing when the write permission is declined', async () => {
        const library = await openLibrary('risunest-character-denied')
        const revision = await library.revision()
        state.writeGranted = false

        expect(await library.access.createCharacter({ fields: { name: 'Synthetic' } })).toEqual({ status: 'denied' })
        expect(await library.access.trashCharacter({ id: 'char-a' })).toEqual({ status: 'denied' })
        expect(await library.access.restoreCharacter({ id: 'char-c' })).toEqual({ status: 'denied' })

        expect(await library.revision()).toBe(revision)
        expect(library.live().characters.map((value) => value.chaId)).toEqual(['char-b', 'char-a', 'char-c'])
        expect(library.live().characterOrder).toEqual(['char-b', 'char-a'])
    })

    it('closes the open character it moves to the trash, then restores it last in the sidebar with its chats', async () => {
        const library = await openLibrary('risunest-character-trash-open')
        await library.open('char-b')

        expect(await library.access.trashCharacter({ id: 'char-b' })).toEqual({ status: 'applied', from: { index: 0 } })

        expect(library.openId()).toBeNull()
        expect(library.live().characterOrder).toEqual(['char-a'])
        expect(await library.storedOrder()).toEqual(['char-a'])
        const trashTime = (await library.store.readCharacter('char-b'))!.value.trashTime
        expect(trashTime).toEqual(expect.any(Number))
        // The trash list shows the characters whose working copy carries a trash time.
        expect(library.resident('char-b')!.trashTime).toBe(trashTime)

        expect(await library.access.restoreCharacter({ id: 'char-b' })).toEqual({ status: 'applied', at: { index: 1 } })

        expect(library.live().characterOrder).toEqual(['char-a', 'char-b'])
        expect(await library.storedOrder()).toEqual(['char-a', 'char-b'])
        expect(library.resident('char-b')).not.toHaveProperty('trashTime')
        expect((await library.store.readCharacter('char-b'))!.value).not.toHaveProperty('trashTime')
        expect((await library.store.readConversation('char-b', 'conv-beta'))!.value.message).toHaveLength(3)
    })

    it('applies a trash and a restore called back to back in the order they were called', async () => {
        const library = await openLibrary('risunest-character-trash-restore-order')
        await library.open('char-b')

        const trashed = library.access.trashCharacter({ id: 'char-b' })
        const restored = library.access.restoreCharacter({ id: 'char-b' })
        expect(await trashed).toEqual({ status: 'applied', from: { index: 0 } })
        expect(await restored).toEqual({ status: 'applied', at: { index: 1 } })

        expect(library.resident('char-b')).not.toHaveProperty('trashTime')
        expect((await library.store.readCharacter('char-b'))!.value).not.toHaveProperty('trashTime')
        expect(await library.storedOrder()).toEqual(['char-a', 'char-b'])
    })

    it('moves a character that is not open to the trash without closing the open one, and finds no unknown ID', async () => {
        const library = await openLibrary('risunest-character-trash-other')
        await library.open('char-b')

        expect(await library.access.trashCharacter({ id: 'char-a' })).toEqual({ status: 'applied', from: { index: 1 } })

        expect(library.openId()).toBe('char-b')
        expect(library.live().characterOrder).toEqual(['char-b'])
        expect(await library.storedOrder()).toEqual(['char-b'])
        expect(library.resident('char-a')!.trashTime).toEqual(expect.any(Number))
        expect((await library.store.readCharacter('char-a'))!.value.trashTime).toBe(library.resident('char-a')!.trashTime)

        const revision = await library.revision()
        expect(await library.access.trashCharacter({ id: 'missing' })).toEqual({ status: 'not-found' })
        expect(await library.access.restoreCharacter({ id: 'missing' })).toEqual({ status: 'not-found' })
        expect(await library.revision()).toBe(revision)
    })

    it('changes nothing when trashing a trashed character or restoring one that is not in the trash', async () => {
        const library = await openLibrary('risunest-character-noop')
        // The trash list opens a trashed character, which stays open.
        await library.open('char-c')
        await library.settle()
        const trashTime = library.resident('char-c')!.trashTime
        const revision = await library.revision()

        expect(await library.access.trashCharacter({ id: 'char-c' })).toEqual({ status: 'not-found' })
        expect(await library.access.restoreCharacter({ id: 'char-a' }, { to: { index: 0 } })).toEqual({ status: 'not-found' })

        expect(await library.revision()).toBe(revision)
        expect(library.openId()).toBe('char-c')
        expect(library.resident('char-c')!.trashTime).toBe(trashTime)
        expect(library.live().characterOrder).toEqual(['char-b', 'char-a'])
    })

    it('keeps the open character and stores nothing while a response is generated', async () => {
        const library = await openLibrary('risunest-character-trash-busy')
        await library.open('char-b')
        const revision = await library.revision()
        library.doingChat.set(true)
        try {
            expect(await library.access.trashCharacter({ id: 'char-b' })).toEqual({ status: 'rejected', reason: 'busy' })
        } finally {
            library.doingChat.set(false)
        }

        expect(library.openId()).toBe('char-b')
        expect(await library.revision()).toBe(revision)
        expect(library.live().characterOrder).toEqual(['char-b', 'char-a'])
    })

    it('neither moves an archived character to the trash nor takes it out', async () => {
        const library = await openLibrary('risunest-character-archived')
        // Only the native store archives, so the working copy holds what it lists for an archived character.
        const characters = library.live().characters
        const archive = (trashTime?: number) => {
            characters[characters.findIndex((value) => value.chaId === 'char-a')] = library.createCatalogCharacterStub({
                id: 'char-a', name: 'Alpha', configuredIndex: 1, recentAt: 300, trashed: trashTime !== undefined, trashTime, conversationCount: 0,
                type: 'character', archived: { archivedAt: 1, conversationCount: 2, messageCount: 132 },
            })
        }
        archive()
        const revision = await library.revision()

        expect(await library.access.trashCharacter({ id: 'char-a' })).toEqual({ status: 'rejected', reason: 'archived' })
        expect(await library.access.restoreCharacter({ id: 'char-a' }, { to: { index: 0 } })).toEqual({ status: 'applied', at: { index: 1 } })

        // Another device moved it to the trash.
        archive(5)
        expect(await library.access.restoreCharacter({ id: 'char-a' })).toEqual({ status: 'rejected', reason: 'archived' })

        expect(await library.revision()).toBe(revision)
        expect(library.live().characterOrder).toEqual(['char-b', 'char-a'])
    })
})

describe('plugin sidebar writes in the production store', { timeout: 30_000 }, () => {
    it('applies a batch over a pending sidebar drag and publishes the same order to the live app and reader', async () => {
        const library = await openLibrary('plugin-sidebar-drag')
        await library.access.restoreCharacter({ id: 'char-c' })
        const { language } = await import('../../lang')
        library.live().characterOrder = ['char-c', 'char-b', 'char-a']
        const result = await library.order.edit([{ type: 'createFolder', characters: ['char-b'], index: 1 }])
        if (result.status !== 'applied') throw Error(result.status)
        const [folder] = result.createdFolders
        expect(state.writeAsked).toBe(2)
        const revision = await library.revision()
        expect(await library.order.edit([
            { type: 'move', id: 'char-a', to: { folder, index: 0 } },
            { type: 'updateFolder', id: folder, color: { type: 'gradient', colors: ['#0F0', '#123'] } },
        ])).toEqual({ status: 'applied', createdFolders: [], removedFolders: [] })
        expect(state.writeAsked).toBe(3)
        expect(await library.revision()).toBe(revision + 1)
        const stored = await library.storedOrder()
        expect(stored).toMatchObject(['char-c', { id: folder, data: ['char-a', 'char-b'], colorStops: ['#00ff00', '#112233'], colorAngle: 135 }])
        expect(library.live().characterOrder).toEqual(stored)
        expect(await library.order.read()).toEqual({ total: 2, items: [
            { type: 'character', id: 'char-c', name: 'Gamma' },
            { type: 'folder', id: folder, name: language.risuNest.folderManager.defaultName,
                icon: { type: 'text', text: '' }, color: { type: 'gradient', colors: ['#00ff00', '#112233'], angle: 135 }, textColor: null,
                characters: [{ type: 'character', id: 'char-a', name: 'Alpha' }, { type: 'character', id: 'char-b', name: 'Beta' }] },
        ] })
    })

    it('checks malformed inputs and refused appearance before permission and rolls back an invalid batch', async () => {
        const library = await openLibrary('plugin-sidebar-rejected')
        const revision = await library.revision()
        for (const input of [null, { type: 'unknown' }, { type: 'move', id: 'a', to: { index: -1 } },
            { type: 'createFolder', characters: [] }, { type: 'createFolder', characters: ['a', 'a'] },
            { type: 'updateFolder', id: 'a', icon: { type: 'glyph', asset: 'extra' } }]) {
            await expect(library.order.edit([input])).rejects.toThrow(TypeError)
        }
        await expect(library.access.createCharacter({ to: { index: 1.5 } })).rejects.toThrow(TypeError)
        await expect(library.access.restoreCharacter({ id: 'char-c' }, { to: { id: 'wrong' } })).rejects.toThrow(TypeError)
        for (const [field, value] of [
            ['color', { type: 'solid', color: 'red' }], ['color', { type: 'preset', preset: 'orange' }],
            ['color', { type: 'gradient', colors: ['#abc', '#def'], angle: 1 }], ['textColor', 'red'],
            ['icon', { type: 'image', asset: '../not-an-asset' }], ['name', ' '],
        ]) {
            expect(await library.order.edit([{ type: 'updateFolder', id: 'f', [field as string]: value }]))
                .toEqual({ status: 'rejected', reason: 'value', field, operation: 0 })
        }
        expect(state.writeAsked).toBe(0)
        state.readGranted = false
        await expect(library.order.read()).rejects.toThrow('db permission')
        state.writeGranted = false
        expect(await library.order.edit([{ type: 'move', id: 'char-a', to: {} }])).toEqual({ status: 'denied' })
        state.writeGranted = true
        expect(await library.order.edit([
            { type: 'createFolder', characters: ['char-a'] }, { type: 'move', id: 'char-b', to: { index: 0 } },
            { type: 'move', id: 'char-c', to: {} },
        ])).toEqual({ status: 'not-found', operation: 2 })
        expect(await library.revision()).toBe(revision)
        expect(await library.storedOrder()).toEqual(['char-b', 'char-a'])
    })

    it('creates in a folder, restores a trash slot, and falls back to the end when its folder is gone', async () => {
        const library = await openLibrary('plugin-character-slot')
        const result = await library.order.edit([{ type: 'createFolder', characters: ['char-a'] }])
        if (result.status !== 'applied') throw Error(result.status)
        const [folder] = result.createdFolders
        const revision = await library.revision()
        const created = await library.access.createCharacter({ fields: { name: 'First' }, to: { folder, index: 0 } })
        if (created.status !== 'applied') throw Error(created.status)
        expect(created.at).toEqual({ folder, index: 0 })
        expect(await library.revision()).toBe(revision + 1)
        expect(await library.storedOrder()).toMatchObject(['char-b', { id: folder, data: [created.id, 'char-a'] }])
        const beforeTrash = await library.revision()
        const trash = await library.access.trashCharacter({ id: 'char-a' })
        if (trash.status !== 'applied') throw Error(trash.status)
        expect(trash.from).toEqual({ folder, index: 1 })
        expect(await library.access.restoreCharacter({ id: 'char-a' }, { to: trash.from })).toEqual({ status: 'applied', at: trash.from })
        expect(await library.revision()).toBe(beforeTrash + 2)
        expect(await library.storedOrder()).toMatchObject(['char-b', { id: folder, data: [created.id, 'char-a'] }])
        expect(await library.order.edit([{ type: 'deleteFolder', id: folder }])).toEqual({ status: 'applied', createdFolders: [], removedFolders: [folder] })
        await library.open('char-a')
        expect(await library.access.trashCharacter({ id: 'char-a' })).toEqual({ status: 'applied', from: { index: 2 } })
        expect(library.openId()).toBeNull()
        expect(await library.access.restoreCharacter({ id: 'char-a' }, { to: { folder, index: 0 } })).toEqual({ status: 'applied', at: { index: 2 } })
        expect(await library.storedOrder()).toEqual(['char-b', created.id, 'char-a'])
        expect(library.live().characterOrder).toEqual(await library.storedOrder())
    })
})
