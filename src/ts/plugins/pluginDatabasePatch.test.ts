import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'

vi.mock('../parser/parser.svelte', async () => (await import('../parser/parser.testSupport')).parserStubModule())

import { beginGenerationOutputScript, getGenerationOutputScript, openGenerationOutputPhase } from '../process/generationOutputPhase'
import { selectedCharID } from '../stores.svelte'
import { getDatabase, normalizeDatabaseDefaults, restoreSelectedConversationPresetBinding, setDatabaseLite, setEffectivePresetOverride, type Chat, type Database } from '../storage/database.svelte'
import { IndexedDbPersistentDataStore } from '../storage/indexedDbPersistentDataStore'
import type { DataRevision, PluginStorageMutation, WorkingSetCommit } from '../storage/persistentDataStore'
import { createPersistentDataRuntime } from '../storage/persistentDataRuntime'
import { createProductionStateAdapter } from '../storage/persistentDataRuntime.svelte'
import { projectCompleteScalableWorkingSet } from '../storage/workingSetCatalog'
import { workingSetResidency } from '../storage/workingSetResidency'
import { safeStructuredClone } from '../safeStructuredClone'
import type { DbFieldFilter } from './apiV3/databaseFieldAccess'
import { createPluginDatabaseAccess } from './pluginDatabaseAccess'
import { repeatConversationPatch } from './pluginDatabasePatch'

const OWNER = 'patch-plugin'
const keys = ['characters', 'modules', 'personas', 'plugins', 'pluginCustomStorage', 'maxContext', 'seperateModels', 'customCSS', 'characterOrder', 'selectedPersona']
const rows = (chat: string, count = 3) => Array.from({ length: count }, (_, index) => (
    { role: index % 2 ? 'char' : 'user', data: `${chat} ${index}`, chatId: `${chat}-${index}` }))
const chat = (id: string) => ({ id, name: id, note: '', localLore: [], fmIndex: -1, message: rows(id) })
const character = (id: string, fields: object = {}) => ({
    type: 'character', chaId: id, name: id, desc: `${id} description`, chatPage: 0, chats: [chat(`${id}-1`), chat(`${id}-2`)], ...fields,
})

/** Adds the parts that the native store has and the browser one lacks: archived characters and plugin storage units. */
class NativeLikeStore extends IndexedDbPersistentDataStore {
    override async acquireRevision(revision: DataRevision) {
        const reader = await super.acquireRevision(revision)
        return { ...reader, queryCharacters: async (...input: Parameters<typeof reader.queryCharacters>) => {
            const page = await reader.queryCharacters(...input)
            return { ...page, items: page.items.map((item) => item.id === 'archived'
                ? { ...item, archived: { archivedAt: 1, conversationCount: item.conversationCount, messageCount: 0 } } : item) }
        } }
    }
    override commit({ unitMutations = [], ...input }: WorkingSetCommit) {
        const pluginStorage = unitMutations.flatMap((unit): PluginStorageMutation[] => {
            const [kind, owner, key] = JSON.parse(unit.key)
            if (kind !== 'plugin') return []
            return [unit.type === 'set' ? { type: 'set', owner, key, value: unit.value } : { type: 'delete', owner, key }]
        })
        return super.commit({ ...input, unitMutations: unitMutations.filter(({ key }) => JSON.parse(key)[0] !== 'plugin'), ...(pluginStorage.length ? { pluginStorage } : {}) })
    }
}

afterEach(() => {
    selectedCharID.set(-1)
    workingSetResidency.setEvictionAllowed(true)
    vi.restoreAllMocks()
})

/** An open character, an archived one and one that is not loaded, so indexes skip the second. */
async function openLibrary(windowed = false, Store = NativeLikeStore as typeof IndexedDbPersistentDataStore) {
    workingSetResidency.setEvictionAllowed(windowed)
    const initial = normalizeDatabaseDefaults({} as Database)
    initial.botPresets[0].id = 'preset'
    initial.personas[0].id = 'persona'
    initial.characters = [character('open'), character('archived'), character('closed')] as unknown as Database['characters']
    initial.modules = [{ id: 'module-a', name: 'A', description: '' }, { id: 'module-b', name: 'B', description: '' }]
    initial.pluginCustomStorage = {}
    const name = `plugin-database-patch-${crypto.randomUUID()}`, factory = new IDBFactory()
    const store = new Store(name, factory, IDBKeyRange)
    await store.open()
    const { revision } = await store.replaceFromDatabase(initial)
    setDatabaseLite(projectCompleteScalableWorkingSet(initial, 'open', revision, new Set(['open'])))
    selectedCharID.set(0)
    const runtime = createPersistentDataRuntime({ store, state: createProductionStateAdapter(), prepareDatabase: async (value) => value })
    await runtime.initializeActiveWorkingSet(getDatabase())
    await runtime.flushPendingDataLocally('open-library')
    expect(runtime.getSelectedConversationMode()).toBe(windowed ? 'windowed' : 'complete')
    const access = createPluginDatabaseAccess({
        owner: OWNER, store,
        getLiveRuntime: () => runtime,
        flushPendingData: (reason) => runtime.flushPendingDataLocally(reason),
        getCompatibilityDatabase: getDatabase,
        getSelectedCharacterId: () => 'open',
        captureSelectedConversationTarget: () => runtime.captureSelectedConversationTarget(),
        acquireCompleteConversation: (reason, target) => runtime.acquireCompleteConversation(reason, target),
        refreshSelectedConversationAfterReplacement: (target, session) => runtime.refreshSelectedConversationAfterReplacement(target, session),
        getPersistentRevision: () => runtime.revision,
        commitPersistentUnitIntent: (...input) => runtime.commitPersistentUnitIntent(...input),
        reportIdentityReplacementRejected: () => undefined,
        getNavigationGeneration: () => runtime.getNavigationGeneration(),
        readPluginStorageSnapshot: async () => ({ mine: await stored('mine') }),
        getStorageAuthorityEpoch: () => runtime.getStorageAuthorityEpoch(),
        assertPersistentMutationAllowed: (epoch) => runtime.assertPersistentMutationAllowed(epoch),
        snapshot: safeStructuredClone,
    })
    const stored = async (key: string, owner = OWNER) => (await store.readPluginStorage(owner as never, key))?.value
    const context = { pluginName: OWNER, signal: new AbortController().signal }
    return {
        store, runtime, access, context, stored,
        patch: (...operations: unknown[]) => access.patchDatabase(operations, { allowedKeys: keys, readOnlyPaths: [['plugins']] }, context),
        /** What a restarted app finds. */
        async saved(): Promise<Database> {
            await runtime.flushPendingDataLocally('reopen-library')
            const reopened = new IndexedDbPersistentDataStore(name, factory, IDBKeyRange)
            await reopened.open()
            return reopened.materializeDatabase(runtime.revision)
        },
    }
}

const test = (path: unknown[], value: unknown) => ({ op: 'test', path, value })
const replace = (path: unknown[], value: unknown) => ({ op: 'replace', path, value })
const characterOf = (database: Database, id: string) => database.characters.find((value) => value.chaId === id)!

describe('patchDatabase on the persistent store', () => {
    it.each([false, true])('writes single fields of open and unloaded characters and leaves the rest (windowed=%s)', async (windowed) => {
        const { patch, saved } = await openLibrary(windowed)
        const before = await saved()
        await patch(
            test(['characters', 0, 'chaId'], 'open'),
            replace(['characters', 0, 'chats', 0, 'message', 1, 'data'], 'edited open row'),
            replace(['characters', 0, 'chats', 0, 'note'], 'edited note'),
            // The archived character has no index.
            test(['characters', 1, 'chaId'], 'closed'),
            test(['characters', 1, 'chats', 1, 'message', 2], rows('closed-2')[2]),
            replace(['characters', 1, 'desc'], 'edited description'),
            replace(['characters', 1, 'chats', 1, 'message', 0, 'data'], 'edited closed row'),
            replace(['characters', 1, 'chats', 1, 'message', 2, '__own'], { kept: true }),
        )

        const expected = structuredClone(before)
        characterOf(expected, 'open').chats[0].message[1].data = 'edited open row'
        characterOf(expected, 'open').chats[0].note = 'edited note'
        const closed = characterOf(expected, 'closed')
        closed.desc = 'edited description'
        closed.chats[1].message[0].data = 'edited closed row'
        Object.assign(closed.chats[1].message[2], { __own: { kept: true } })
        expect((await saved()).characters).toEqual(expected.characters)
        const shown = characterOf(getDatabase(), 'open').chats[0]
        expect(shown.note).toBe('edited note')
        if (!windowed) expect(shown.message[1].data).toBe('edited open row')
    })

    it('stores none of the writes when one test fails', async () => {
        const { patch, saved, stored } = await openLibrary()
        const before = await saved()
        await expect(patch(
            replace(['customCSS'], 'edited'),
            replace(['pluginCustomStorage', 'mine'], 'edited'),
            replace(['characters', 1, 'desc'], 'edited'),
            test(['characters', 1, 'chats', 0, 'message', 0, 'data'], 'something else'),
        )).rejects.toThrow('patchDatabase test failed at "characters.1.chats.0.message.0.data"')
        expect(await saved()).toEqual(before)
        expect(await stored('mine')).toBeUndefined()
        expect(getDatabase().customCSS).toBe(before.customCSS)
    })

    it('tests against an edit the page has not saved and against the patch called before it', async () => {
        const { patch, runtime, saved } = await openLibrary()
        const character = getDatabase().characters[0], description = ['characters', 0, 'desc']
        character.desc = 'typed'
        runtime.markPersistentDataDirty(1)
        getDatabase().maxContext = 1234
        await Promise.all([
            patch(test(description, 'typed'), test(['maxContext'], 1234), replace(description, 'first')),
            patch(test(description, 'first'), replace(description, 'second'), replace(['maxContext'], 4321)),
        ])
        expect(characterOf(await saved(), 'open').desc).toBe('second')
        expect(getDatabase().characters[0].desc).toBe('second')
        expect(getDatabase().maxContext).toBe(4321)
        // The selected preset holds this setting.
        expect((await saved()).botPresets[0].maxContext).toBe(4321)
    })

    it.each([false, true])('tests and writes settings as another writer stored them (while the patch is saved=%s)', async (whileSaved) => {
        const { access, patch, runtime, saved, store } = await openLibrary()
        const { customCSS } = getDatabase()
        // A preset does not change these models, so they are stored apart from it.
        getDatabase().doNotChangeSeperateModels = true
        runtime.markPersistentDataDirty(1)
        await runtime.flushPendingDataLocally('protect-models')
        const unit = (key: string[], value: unknown) => ({ key: JSON.stringify(key), type: 'set' as const, value })
        const commit = store.commit.bind(store)
        const saveElsewhere = () => commit({ expectedRevision: runtime.revision, unitMutations: [
            unit(['root', 'customCSS'], 'theirs'),
            unit(['record', 'modules', 'module-a'], { id: 'module-a', name: 'A', description: 'theirs' }),
            unit(['preset', 'preset', 'maxContext'], 777), unit(['preset-protected', 'seperateModels'], { memory: 'theirs' }),
            unit(['order', 'characters'], ['closed', 'open', 'archived']),
            unit(['exists', 'persona', 'second'], true), unit(['persona', 'second', 'name'], 'Second'),
            unit(['order', 'personas'], ['persona', 'second']), unit(['root', 'selectedPersona'], 'second'),
        ] })
        if (whileSaved) vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            await saveElsewhere()
            return commit(input)
        })
        else await saveElsewhere()

        await expect(patch(test(['customCSS'], customCSS), replace(['customCSS'], 'mine'))).rejects.toThrow('patchDatabase test failed at "customCSS"')
        await patch(
            test(['customCSS'], 'theirs'), test(['maxContext'], 777), test(['seperateModels', 'memory'], 'theirs'),
            test(['selectedPersona'], 1), test(['personas', 1, 'name'], 'Second'),
            replace(['modules', 0, 'name'], 'mine'),
        )
        const { characters } = await access.getDatabaseSnapshot(['characters'], keys)
        await patch(replace(['characters'], [...characters as unknown[], character('new')]))
        const after = await saved()
        expect(after.characterOrder).toEqual(['closed', 'open', 'archived', 'new'])
        expect(after.customCSS).toBe('theirs')
        expect(after.modules[0]).toEqual({ id: 'module-a', name: 'mine', description: 'theirs' })
    })

    it.each([false, true])('follows the preset and the personas another writer selected and moved (windowed=%s)', async (windowed) => {
        const { patch, runtime, saved, store } = await openLibrary(windowed)
        const unit = (key: string[], value: unknown) => ({ key: JSON.stringify(key), type: 'set' as const, value })
        const commit = store.commit.bind(store)
        /** Stores the units once the next patch has made its tests. */
        const saveDuringNext = (...unitMutations: ReturnType<typeof unit>[]) => vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            await commit({ expectedRevision: runtime.revision, unitMutations })
            return commit(input)
        })
        await patch(replace(['maxContext'], 1111), replace(['personas'], [...getDatabase().personas, { id: 'second', name: 'Second' }]))
        await runtime.commitPersistentUnitIntent('add-preset', [
            unit(['exists', 'preset', 'other'], true), unit(['preset', 'other', 'name'], 'Other'), unit(['preset', 'other', 'maxContext'], 2222),
            unit(['exists', 'appearance-preset', 'ap-a'], true), unit(['appearance-preset', 'ap-a', 'name'], 'Alpha'), unit(['appearance-preset', 'ap-a', 'customCSS'], '.a {}'),
            unit(['exists', 'appearance-preset', 'ap-b'], true), unit(['appearance-preset', 'ap-b', 'name'], 'Beta'), unit(['appearance-preset', 'ap-b', 'customCSS'], '.b {}'),
            unit(['order', 'appearancePresets'], ['ap-a', 'ap-b']), unit(['root', 'appearancePresetId'], 'ap-a'),
        ])
        await patch(replace(['customCSS'], '.a-local {}'))

        saveDuringNext(unit(['root', 'botPresetsId'], 'other'), unit(['order', 'personas'], ['second', 'persona']),
            unit(['order', 'appearancePresets'], ['ap-b', 'ap-a']), unit(['root', 'appearancePresetId'], 'ap-b'),
            unit(['root', 'doNotChangeSeperateModels'], true), unit(['preset-protected', 'seperateModels'], { memory: 'apart' }))
        await expect(patch(test(['maxContext'], 1111), replace(['maxContext'], 3333))).rejects.toThrow('test failed at "maxContext"')
        await expect(patch(test(['selectedPersona'], 0), replace(['selectedPersona'], 1))).rejects.toThrow('test failed at "selectedPersona"')
        await expect(patch(test(['customCSS'], '.a-local {}'), replace(['customCSS'], '.stale {}'))).rejects.toThrow('test failed at "customCSS"')
        const contexts = async () => (await saved()).botPresets.map(({ id, maxContext }) => [id, maxContext])
        expect(await contexts()).toEqual([['preset', 1111], ['other', 2222]])

        await patch(
            test(['maxContext'], 2222), replace(['maxContext'], 3333), test(['selectedPersona'], 1), replace(['selectedPersona'], 0),
            test(['customCSS'], '.b {}'), replace(['customCSS'], '.b-mine {}'),
            test(['seperateModels', 'memory'], 'apart'), replace(['seperateModels', 'memory'], 'mine'),
        )
        expect(await contexts()).toEqual([['preset', 1111], ['other', 3333]])
        const { personas, selectedPersona, appearancePresets, appearancePresetId, customCSS, protectedPresetValues } = await saved()
        expect(personas[selectedPersona].id).toBe('second')
        expect(appearancePresetId).toBe(0)
        expect(customCSS).toBe('.b-mine {}')
        expect(appearancePresets.map(({ id, customCSS: css }) => ({ id, customCSS: css }))).toEqual([
            { id: 'ap-b', customCSS: '.b-mine {}' },
            { id: 'ap-a', customCSS: '.a-local {}' },
        ])
        expect(protectedPresetValues).toEqual({ seperateModels: { memory: 'mine' } })
    })

    it.each([
        ['the preset of the conversation', () => {
            getDatabase().characters[0].chats[0].promptPresetId = 'preset'
            restoreSelectedConversationPresetBinding(getDatabase())
        }],
        ['a temporary preset', () => setEffectivePresetOverride('preset')],
    ])('writes to %s when another writer selects a preset', async (_name, use) => {
        const { patch, runtime, saved, store } = await openLibrary()
        await patch(replace(['maxContext'], 1111))
        use()
        await store.commit({ expectedRevision: runtime.revision, unitMutations: [
            { key: '["exists","preset","other"]', type: 'set', value: true }, { key: '["preset","other","maxContext"]', type: 'set', value: 2222 },
            { key: '["root","botPresetsId"]', type: 'set', value: 'other' },
        ] })
        await patch(test(['maxContext'], 1111), replace(['maxContext'], 3333))
        expect((await saved()).botPresets.map(({ id, maxContext }) => [id, maxContext])).toEqual([['preset', 3333], ['other', 2222]])
    })

    it('replaces a whole message list, chat list and conversation', async () => {
        const { patch, saved } = await openLibrary()
        await patch(
            replace(['characters', 0, 'chats', 0, 'message'], rows('new', 5)),
            replace(['characters', 1, 'chats', 0], { ...chat('closed-1'), id: undefined, name: 'replaced', message: rows('other', 1) }),
        )
        const after = await saved()
        expect(characterOf(after, 'open').chats[0].message).toEqual(rows('new', 5))
        // A conversation written without its ID stays the conversation in that place.
        expect(characterOf(after, 'closed').chats.map(({ id, name, message }) => [id, name, message.length])).toEqual([['closed-1', 'replaced', 1], ['closed-2', 'closed-2', 3]])

        const kept = characterOf(after, 'closed').chats[1]
        await patch(replace(['characters', 1, 'chats'], [{ name: 'added', message: rows('added', 2) }, kept]))
        const [added, second, ...others] = characterOf(await saved(), 'closed').chats
        expect(added).toMatchObject({ id: expect.stringMatching(/.+/), name: 'added', message: rows('added', 2) })
        // It is not the conversation that had that place.
        expect(added.id).not.toBe('closed-1')
        expect(second).toMatchObject({ id: 'closed-2', message: rows('closed-2') })
        expect(others).toEqual([])
    })

    it.each([
        ['a conversation without messages', ['characters', 1, 'chats', 0], { name: 'broken' }, 'cannot write "characters.1.chats.0": messages must be an array of objects'],
        ['a message list that is not one', ['characters', 1, 'chats', 0, 'message'], 'broken', 'messages must be an array of objects'],
        ['a message that is not an object', ['characters', 1, 'chats', 0, 'message', 0], null, 'messages must be an array of objects'],
        ['two conversations with one ID', ['characters', 1, 'chats'], [chat('same'), chat('same')], 'cannot write "characters.1.chats": two entries have the ID same'],
        ['a character without conversations', ['characters', 1], { type: 'character', name: 'broken' }, 'Plugin database character closed is not fully hydrated'],
        ['a list that is not one', ['modules'], {}, 'cannot write "modules": it needs an array of objects'],
        ['a character of another type', ['characters', 0, 'type'], 'group', 'cannot write "characters.0.type": a character cannot be of the type group'],
    ])('refuses %s, which the store could not hold', async (_name, path, value, message) => {
        const { patch, saved } = await openLibrary()
        const before = await saved()
        await expect(patch(replace(['customCSS'], 'edited'), replace(path, value))).rejects.toThrow(message)
        expect(await saved()).toEqual(before)
    })

    it('writes settings and the entries of their lists', async () => {
        const { patch, saved } = await openLibrary()
        await patch(
            test(['modules', 1, 'name'], 'B'),
            replace(['modules', 1, 'name'], 'edited'),
            replace(['modules', 0], { name: 'whole', description: 'replaced' }),
            replace(['personas'], [{ name: 'added', personaPrompt: '', icon: '' }, ...safeStructuredClone(getDatabase().personas)]),
            replace(['customCSS'], 'edited'),
        )
        const after = await saved()
        expect(after.modules).toEqual([{ id: 'module-a', name: 'whole', description: 'replaced' }, { id: 'module-b', name: 'edited', description: '' }])
        expect(after.personas).toMatchObject([{ id: expect.stringMatching(/.+/), name: 'added' }, { id: 'persona' }])
        expect(after.customCSS).toBe('edited')
        expect(getDatabase().modules).toEqual(after.modules)
    })

    it.each([
        ['added at the end', (added: object, own: object[]) => [...own, added], 1],
        ['added before the others, at the index selected before', (added: object, own: object[]) => [added, ...own], 0],
    ])('selects a persona that the same patch %s', async (_name, order, index) => {
        const { patch, saved } = await openLibrary()
        const personas = order({ id: 'added', name: 'added', personaPrompt: '', icon: '' }, safeStructuredClone(getDatabase().personas))
        await patch(replace(['personas'], personas), replace(['selectedPersona'], index))
        const after = await saved()
        expect(after.personas[after.selectedPersona].id).toBe('added')
        expect(getDatabase().personas[getDatabase().selectedPersona].id).toBe('added')
    })

    it.each(['setDatabase', 'setDatabaseLite', 'patchDatabase'] as const)('stores the persona shown after %s deletes the selected one', async (method) => {
        const { access, patch, saved } = await openLibrary()
        const persona = (id: string) => ({ id, name: id, personaPrompt: '', icon: '' })
        await patch(replace(['personas'], [...safeStructuredClone(getDatabase().personas), persona('second'), persona('third')]), replace(['selectedPersona'], 1))
        const write = async (change: (personas: Database['personas']) => unknown[]) => {
            const { personas } = await access.getDatabaseSnapshot(['personas'], keys)
            const next = change(personas as Database['personas'])
            if (method === 'patchDatabase') await patch(replace(['personas'], next))
            else await access[method]({ personas: next }, keys)
        }
        const selected = async () => {
            const { personas, selectedPersona } = await saved()
            return [personas[selectedPersona].id, getDatabase().personas[getDatabase().selectedPersona].id]
        }
        await write((personas) => personas.filter(({ id }) => id !== 'second'))
        expect(await selected()).toEqual(['persona', 'persona'])
        await write((personas) => personas.toReversed())
        expect(await selected()).toEqual(['persona', 'persona'])
        await write((personas) => [persona('second'), ...personas])
        expect(await selected()).toEqual(['persona', 'persona'])
        await write((personas) => [persona('new'), ...personas.filter(({ id }) => id !== 'persona')])
        expect(await selected()).toEqual(['new', 'new'])
    })

    it('selects a persona that is still stored when the plugin read one that is gone', async () => {
        const { access, patch, runtime, saved } = await openLibrary()
        const persona = (id: string) => ({ id, name: id, personaPrompt: '', icon: '' })
        await patch(replace(['personas'], [persona('gone'), persona('selected'), persona('kept')]), replace(['selectedPersona'], 1))
        const read = await access.getDatabaseSnapshot(['personas'], keys)
        await runtime.commitPersistentUnitIntent('delete-persona', [{ key: '["exists","persona","gone"]', type: 'delete' }])
        await access.setDatabase({ personas: (read.personas as Database['personas']).filter(({ id }) => id !== 'selected') }, keys)
        const { personas, selectedPersona } = await saved()
        expect(personas.map(({ id }) => id)).toEqual(['kept'])
        expect(selectedPersona).toBe(0)
        await patch(replace(['personas'], [persona('gone'), ...personas]))
        const after = await saved()
        expect(after.personas[after.selectedPersona].id).toBe('kept')
    })

    it('stores another selection when a patch deletes the persona that another writer selected', async () => {
        const { patch, runtime, saved, store } = await openLibrary()
        await store.commit({ expectedRevision: runtime.revision, unitMutations: [
            { key: '["exists","persona","second"]', type: 'set', value: true }, { key: '["persona","second","name"]', type: 'set', value: 'Second' },
            { key: '["order","personas"]', type: 'set', value: ['persona', 'second'] }, { key: '["root","selectedPersona"]', type: 'set', value: 'second' },
        ] })
        const [persona, second] = (await store.readRoot()).value.personas
        await patch(replace(['personas'], [persona]))
        await patch(replace(['personas'], [second, persona]))
        const after = await saved()
        expect(after.personas[after.selectedPersona].id).toBe('persona')
    })

    it('writes customCSS to the surviving appearance preset or root when another writer deletes presets', async () => {
        const { patch, runtime, saved, store } = await openLibrary()
        const set = (key: string[], value: unknown) => ({ key: JSON.stringify(key), type: 'set' as const, value })
        const del = (key: string[]) => ({ key: JSON.stringify(key), type: 'delete' as const })
        await runtime.commitPersistentUnitIntent('seed-appearance-presets', [
            set(['exists', 'appearance-preset', 'ap-a'], true), set(['appearance-preset', 'ap-a', 'name'], 'Alpha'), set(['appearance-preset', 'ap-a', 'customCSS'], '.a {}'),
            set(['exists', 'appearance-preset', 'ap-b'], true), set(['appearance-preset', 'ap-b', 'name'], 'Beta'), set(['appearance-preset', 'ap-b', 'customCSS'], '.b {}'),
            set(['order', 'appearancePresets'], ['ap-a', 'ap-b']), set(['root', 'appearancePresetId'], 'ap-a'),
        ])

        // Another writer only reorders the list (moving selected ap-a off index 0) without changing root.appearancePresetId.
        await store.commit({
            expectedRevision: runtime.revision,
            unitMutations: [set(['order', 'appearancePresets'], ['ap-b', 'ap-a'])],
        })
        await patch(test(['customCSS'], '.a {}'), replace(['customCSS'], '.a-after-reorder {}'))
        expect((await saved()).appearancePresets.map(({ id, customCSS }) => ({ id, customCSS }))).toEqual([
            { id: 'ap-b', customCSS: '.b {}' },
            { id: 'ap-a', customCSS: '.a-after-reorder {}' },
        ])

        // Another writer deletes the selected preset (ap-a) while root.appearancePresetId still names ap-a.
        await store.commit({
            expectedRevision: runtime.revision,
            unitMutations: [del(['exists', 'appearance-preset', 'ap-a']), set(['order', 'appearancePresets'], ['ap-b'])],
        })
        await patch(test(['customCSS'], '.b {}'), replace(['customCSS'], '.b-after-delete {}'))
        expect((await saved()).appearancePresets.map(({ id, customCSS }) => ({ id, customCSS }))).toEqual([
            { id: 'ap-b', customCSS: '.b-after-delete {}' },
        ])

        // Another writer points root.appearancePresetId to a deleted ID while ap-b still survives.
        await store.commit({
            expectedRevision: runtime.revision,
            unitMutations: [set(['root', 'appearancePresetId'], 'ap-gone')],
        })
        await patch(test(['customCSS'], '.b-after-delete {}'), replace(['customCSS'], '.b-after-dangling-id {}'))
        expect((await saved()).appearancePresets.map(({ id, customCSS }) => ({ id, customCSS }))).toEqual([
            { id: 'ap-b', customCSS: '.b-after-dangling-id {}' },
        ])

        // Another writer empties the appearance preset list completely.
        await store.commit({
            expectedRevision: runtime.revision,
            unitMutations: [del(['exists', 'appearance-preset', 'ap-b']), set(['order', 'appearancePresets'], [])],
        })
        await patch(replace(['customCSS'], '.root-after-empty {}'))
        const afterEmpty = await saved()
        expect(afterEmpty.appearancePresets).toEqual([])
        expect(afterEmpty.customCSS).toBe('.root-after-empty {}')
    })

    it.each((['setDatabase', 'setDatabaseLite', 'patchDatabase'] as const).flatMap((method) => [
        { method, by: 'the page', from: 'first', to: 'third', stored: 'third' },
        { method, by: 'the page', from: 'third', to: 'first', stored: 'second' },
        { method, by: 'another writer', from: 'first', to: 'third', stored: 'third' },
        { method, by: 'another writer', from: 'third', to: 'first', stored: 'second' },
        // An ID that no persona has selects the first one.
        { method, by: 'another writer', from: 'third', to: 'missing', stored: 'second' },
    ]))('stores the selection of $stored when $method deletes the first persona while $by selects $to instead of $from', async ({ method, by, from, to, stored }) => {
        const { access, patch, runtime, saved, store } = await openLibrary()
        const personas = ['first', 'second', 'third'].map((id) => ({ id, name: id, personaPrompt: '', icon: '' }))
        const indexOf = (id: string) => personas.findIndex((persona) => persona.id === id)
        await patch(replace(['personas'], personas), replace(['selectedPersona'], indexOf(from)))
        await runtime.flushPendingDataLocally('select-persona')
        const commit = store.commit.bind(store)
        if (by === 'another writer') vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            await commit({ expectedRevision: runtime.revision, unitMutations: [{ key: '["root","selectedPersona"]', type: 'set', value: to }] })
            return commit(input)
        })
        const kept = personas.slice(1)
        const queued = vi.spyOn(runtime, method === 'patchDatabase' ? 'commitPreparedUnitIntent' : 'commitPersistentUnitIntent')
        // The write waits behind this save, so the page still changes before it is stored.
        const earlier = runtime.withPausedPersistentWrites('earlier-save', async () => {
            await vi.waitFor(() => expect(queued).toHaveBeenCalled())
            if (by === 'the page') {
                getDatabase().selectedPersona = indexOf(to)
                runtime.markPersistentDataDirty(1)
            }
        })
        await Promise.all([earlier, method === 'patchDatabase' ? patch(replace(['personas'], kept)) : access[method]({ personas: kept }, keys)])
        expect((await store.readRoot()).value.selectedPersona).toBe(stored)
        const after = await saved()
        expect(after.personas[after.selectedPersona].id).toBe(stored)
        // The page does not take over a selection that another writer stored.
        if (by === 'the page') expect(getDatabase().personas[getDatabase().selectedPersona].id).toBe(stored)
    })

    it('keeps the index a patch writes when the same patch deletes the selected persona', async () => {
        const { patch, saved } = await openLibrary()
        const persona = (id: string) => ({ id, name: id, personaPrompt: '', icon: '' })
        await patch(replace(['personas'], [persona('first'), persona('selected'), persona('next')]), replace(['selectedPersona'], 1))
        expect(getDatabase().personas[getDatabase().selectedPersona].id).toBe('selected')
        await patch(replace(['personas'], [persona('first'), persona('next')]), replace(['selectedPersona'], 1))
        const after = await saved()
        expect(after.personas[after.selectedPersona].id).toBe('next')
        expect(getDatabase().personas[getDatabase().selectedPersona].id).toBe('next')
    })

    it('empties the personas together with the selection, which leaves the new one the app adds', async () => {
        const { patch, saved } = await openLibrary()
        await patch(replace(['personas'], [...getDatabase().personas, { id: 'second', name: 'Second' }]), replace(['selectedPersona'], 1))
        await patch(replace(['personas'], []), replace(['selectedPersona'], 0))
        expect(await saved()).toMatchObject({ personas: [{ id: expect.not.stringMatching(/^persona$/), name: 'New Persona' }], selectedPersona: 0 })
    })

    it('keeps the messages of conversations that take the ID of each other', async () => {
        const { patch, saved } = await openLibrary()
        const chats = ['characters', 1, 'chats']
        await patch(
            replace([...chats, 0, 'id'], 'closed-2'), replace([...chats, 1, 'id'], 'closed-1'),
            replace([...chats, 0, 'message', 0, 'data'], 'edited'),
        )
        expect(characterOf(await saved(), 'closed').chats.map(({ id, name, message }) => [id, name, message.map(({ data }) => data)])).toEqual([
            ['closed-2', 'closed-1', ['edited', 'closed-1 1', 'closed-1 2']], ['closed-1', 'closed-2', rows('closed-2').map(({ data }) => data)],
        ])
    })

    it('tests a setting that holds an undefined field like a read without it', async () => {
        const { patch, saved } = await openLibrary()
        Object.assign(getDatabase().modules[0], { lorebook: undefined })
        for (const lorebook of [{}, { lorebook: undefined }]) await patch(test(['modules', 0], { id: 'module-a', name: 'A', description: '', ...lorebook }))
        await patch(test(['modules', 0, 'name'], 'A'), replace(['modules', 0, 'name'], 'edited'))
        expect((await saved()).modules[0].name).toBe('edited')
    })

    it('adds a character without a type and a sidebar folder without a list', async () => {
        const { patch, saved } = await openLibrary()
        const { characters } = await saved()
        const added = character('new', { type: undefined })
        await patch(replace(['characters'], [...characters.filter(({ chaId }) => chaId !== 'archived'), added]), replace(['characterOrder'], [{ id: 'empty', name: 'Empty' }, 'open']))
        const after = await saved()
        expect(characterOf(after, 'new')).toMatchObject({ type: 'character', name: 'new' })
        expect(after.characterOrder).toEqual([{ id: 'empty', name: 'Empty', data: [] }, 'open', 'new'])
    })

    it('reaches only the storage of the calling plugin', async () => {
        const { patch, stored, runtime } = await openLibrary()
        const unit = (owner: string, key: string, value: unknown) => ({ key: JSON.stringify(['plugin', owner, key]), type: 'set' as const, value })
        await runtime.commitPersistentUnitIntent('plugin-storage', [unit(OWNER, 'mine', { count: 1, kept: true }), unit('other', 'mine', 'theirs'), unit('other', 'hidden', 'theirs')])
        await patch(
            test(['pluginCustomStorage', 'mine', 'count'], 1),
            test(['pluginCustomStorage', 'hidden'], undefined),
            replace(['pluginCustomStorage', 'mine', 'count'], 2),
            replace(['pluginCustomStorage', 'added'], 'new'),
        )
        expect(await stored('mine')).toEqual({ count: 2, kept: true })
        expect(await stored('added')).toBe('new')
        expect(await stored('mine', 'other')).toBe('theirs')
        await expect(patch(test(['pluginCustomStorage'], { added: 'new', mine: { count: 2, kept: true } }))).resolves.toBeUndefined()
    })

    it.each(['setDatabase', 'patchDatabase'])('refuses the storage of a plugin in %s on the web and stores nothing', async (method) => {
        const { access, patch, saved } = await openLibrary(false, IndexedDbPersistentDataStore)
        const before = await saved()
        await expect(method === 'setDatabase'
            ? access.setDatabase({ customCSS: 'edited', pluginCustomStorage: { mine: 1 } }, keys)
            : patch(replace(['customCSS'], 'edited'), replace(['pluginCustomStorage', 'mine'], 1)),
        ).rejects.toThrow('The web version cannot write pluginCustomStorage')
        expect(await saved()).toEqual(before)
        await patch(replace(['customCSS'], 'edited'))
        expect((await saved()).customCSS).toBe('edited')
    })

    it.each(['setDatabase', 'patchDatabase'])('keeps the folders of the sidebar when %s adds or removes a character', async (method) => {
        const { access, patch, saved } = await openLibrary()
        const folder = { id: 'folder', name: 'Folder', color: '', data: ['closed'] }
        await patch(replace(['characterOrder'], ['open', folder]))
        const write = async (change: (characters: unknown[]) => unknown[], order?: unknown) => {
            const { characters } = await access.getDatabaseSnapshot(['characters'], keys)
            const next = change(characters as unknown[])
            if (method === 'setDatabase') await access.setDatabase({ characters: next, ...(order ? { characterOrder: order } : {}) }, keys)
            else await patch(replace(['characters'], next), ...(order ? [replace(['characterOrder'], order)] : []))
            return (await saved()).characterOrder
        }
        expect(await write((characters) => [character('new'), ...characters])).toEqual(['open', folder, 'new'])
        expect(getDatabase().characterOrder).toEqual(['open', folder, 'new'])
        expect(await write((characters) => characters.toReversed())).toEqual(['open', folder, 'new'])
        const placed = { ...folder, data: ['closed', 'placed'] }
        expect(await write((characters) => [...characters, character('placed'), character('loose')], [placed, 'open', 'new'])).toEqual([placed, 'open', 'new', 'loose'])
        expect(await write((characters) => (characters as { chaId: string }[]).filter(({ chaId }) => chaId !== 'closed'))).toEqual([{ ...folder, data: ['placed'] }, 'open', 'new', 'loose'])
    })

    it('runs after the save that was called before it', async () => {
        const { access, patch, saved } = await openLibrary()
        await Promise.all([
            access.setDatabase({ customCSS: 'saved first' }, keys),
            patch(test(['customCSS'], 'saved first'), replace(['customCSS'], 'patched')),
        ])
        expect((await saved()).customCSS).toBe('patched')
    })

    it.each([0, 1])('keeps its place among the saves of character %i and its chats', async (index) => {
        const { access, context, patch, saved } = await openLibrary()
        const id = ['open', 'closed'][index]
        const at = (row: number) => ['characters', index, 'chats', 0, 'message', row, 'data']
        const edited = chat(`${id}-1`)
        edited.message[0].data = 'by the chat setter'
        const last = { ...chat(`${id}-1`), message: rows('by the last setter') }
        const whole = (await access.getCharacterFromIndex(index, context))!
        whole.name = 'by the character setter'
        await Promise.all([
            access.setChatToIndex(index, 0, edited as never, context),
            patch(test(at(0), 'by the chat setter'), replace(at(1), 'by the patch')),
            access.setCharacterToIndex(index, whole, context),
            patch(test(['characters', index, 'name'], 'by the character setter'), replace(at(2), 'by the last patch')),
        ])
        const after = characterOf(await saved(), id)
        expect(after.name).toBe('by the character setter')
        expect(after.chats[0].message.map(({ data }) => data)).toEqual(['by the chat setter', 'by the patch', 'by the last patch'])
        await Promise.all([
            access.setChatToIndex(index, 1, { ...chat(`${id}-2`), name: 'saved first' } as never, context),
            patch(replace(at(0), 'overwritten')),
            access.setChatToIndex(index, 0, last as never, context),
        ])
        expect(characterOf(await saved(), id).chats[0].message).toEqual(last.message)
    })

    it('sends only the messages it changes to the store', async () => {
        const { patch, store } = await openLibrary()
        const commit = vi.spyOn(store, 'commit')
        await patch(replace(['characters', 1, 'chats', 0, 'message', 1, 'data'], 'edited'))
        const sent = commit.mock.calls.flatMap(([input]) => input.conversations ?? []).flatMap((mutation) => mutation.type === 'replace-range' ? mutation.messages : [])
        expect(sent.map(({ data }) => data)).toEqual(['edited'])
    })

    it('reads no messages to test the IDs of a character and a chat', async () => {
        const { patch, store, saved } = await openLibrary()
        const acquire = store.acquireRevision.bind(store), read: string[] = []
        vi.spyOn(store, 'acquireRevision').mockImplementation(async (revision) => {
            const reader = await acquire(revision)
            return {
                ...reader,
                readConversation: (characterId, conversationId) => { read.push(conversationId); return reader.readConversation(characterId, conversationId) },
                readConversationWindow: (query) => { read.push(query.conversationId); return reader.readConversationWindow(query) },
            }
        })
        const at = ['characters', 1]
        await patch(test([...at, 'chaId'], 'closed'), test([...at, 'chats', 0, 'id'], 'closed-1'), replace([...at, 'desc'], 'edited'))
        expect(read).toEqual([])
        expect(characterOf(await saved(), 'closed').desc).toBe('edited')
        await expect(patch(test([...at, 'chaId'], 'open'))).rejects.toThrow('test failed at "characters.1.chaId"')
        await expect(patch(test([...at, 'chats', 0, 'id'], 'closed-2'))).rejects.toThrow('test failed at "characters.1.chats.0.id"')
    })

    it('commits nothing for a patch that only tests or that changes nothing', async () => {
        const { patch, store } = await openLibrary()
        const commit = vi.spyOn(store, 'commit')
        await patch(test(['characters', 0, 'name'], 'open'))
        await patch(replace(['characters', 0, 'name'], 'open'), replace(['characters', 1, 'chats', 0, 'message', 0, 'data'], 'closed-1 0'))
        await patch()
        expect(commit).not.toHaveBeenCalled()
    })
})

describe('patchDatabase while a reply is written', () => {
    const message = (row: number, field = 'data') => ['characters', 0, 'chats', 0, 'message', row, field]

    /** A generation that writes the last row of the open chat. */
    async function openReply(windowed = false) {
        const library = await openLibrary(windowed)
        const { runtime } = library, session = runtime.getActiveConversationSession()!, observer = vi.fn() as never
        const reply = { messageId: 'open-1-2', absoluteIndex: 2, isOwned: () => true, snapshot: () => getDatabase().characters[0].chats[0].message[2] }
        const open = () => {
            const opened = openGenerationOutputPhase({ characterId: 'open', conversationId: 'open-1' }, 'streaming',
                () => reply as never, () => true, observer)
            onTestFinished(() => opened.close())
            return opened
        }
        const phase = open()
        const live = () => getDatabase().characters[0].chats[0].message.map(({ data }) => data)
        const write = (row: number, data: string) => session.edit(session.locate(row), { ...getDatabase().characters[0].chats[0].message[row], data })
        const runScript = async () => {
            onTestFinished(beginGenerationOutputScript(observer)!)
            await phase.endStream()
            return getGenerationOutputScript(observer)!
        }
        /** Another writer of the library, such as a sync, moves it on around the first pass over the next patch. */
        const saveElsewhere = (when: 'before' | 'after') => {
            const commitPrepared = runtime.commitPreparedUnitIntent
            const save = () => library.store.commit({
                expectedRevision: runtime.revision, unitMutations: [{ key: JSON.stringify(['root', 'maxContext']), type: 'set', value: 4321 }],
            })
            let passes = 0
            vi.spyOn(runtime, 'commitPreparedUnitIntent').mockImplementationOnce((reason, prepare, ...rest) => commitPrepared(reason, async (reader) => {
                const first = !passes++
                if (first && when === 'before') await save()
                const result = await prepare(reader)
                if (first && when === 'after') await save()
                return result
            }, ...rest))
        }
        return { ...library, session, reply, open, phase, runScript, live, write, saveElsewhere }
    }

    it('is not tested against its own write when another writer moves the library on', async () => {
        const { patch, saved, saveElsewhere } = await openReply(true)
        saveElsewhere('after')
        await patch(test(message(0), 'open-1 0'), replace(message(0), 'patched'))
        expect(await saved()).toMatchObject({ maxContext: 4321, characters: [{ chats: [{ message: [{ data: 'patched' }, {}, {}] }, {}] }, {}, {}] })
    })

    it('leaves no unhandled error of the conversation it does not write to', async () => {
        const { patch, saved, saveElsewhere } = await openReply(true)
        const unhandled = vi.fn()
        process.on('unhandledRejection', unhandled)
        onTestFinished(() => { process.off('unhandledRejection', unhandled) })
        saveElsewhere('before')
        await patch(replace(['characters', 1, 'desc'], 'patched'))
        await new Promise((resolve) => setTimeout(resolve))
        expect(unhandled).not.toHaveBeenCalled()
        expect(characterOf(await saved(), 'closed').desc).toBe('patched')
    })

    it('keeps the reply that was finished before a new message list is stored', async () => {
        const { patch, phase, write, saved, store } = await openReply()
        const commit = store.commit.bind(store)
        vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            const result = await commit(input)
            write(2, 'complete reply')
            phase.loseOutput()
            return result
        })
        const list = [{ role: 'user', data: 'patched', chatId: 'new' }, rows('open-1')[2]]
        await patch(replace(['characters', 0, 'chats', 0, 'message'], list), replace(['characters', 0, 'desc'], 'patched'))
        expect(characterOf(await saved(), 'open').chats[0].message).toEqual([list[0], { ...list[1], data: 'complete reply' }])
    })

    describe.each(['before the patch reaches the save queue', 'after the other writes', 'after the patch'] as const)('when the reply ends %s', (end) => {
        it.each([
            ['leaves the reply out', false, null, 'complete reply'],
            ['has a part of its text', false, 'open', 'complete reply'],
            ['has the text it had while a script changed it', true, 'open-1 2', 'complete reply'],
            ['is newer than its last text', true, 'edited reply', 'edited reply'],
        ] as const)('keeps the reply, or takes its edit, from a message list that %s', async (_, complete, listed, expected) => {
            const { patch, phase, runtime, write, saved, store, live } = await openReply()
            if (complete) {
                await phase.endStream()
                if (expected !== 'complete reply') write(2, 'last text')
                await runtime.flushPendingDataLocally('last-text')
            }
            const finish = () => {
                if (expected === 'complete reply') write(2, 'complete reply')
                if (!end.includes('after the patch')) phase.loseOutput()
            }
            const commit = store.commit.bind(store)
            if (end.includes('other writes')) vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
                const result = await commit(input)
                finish()
                return result
            })
            // The list drops the second message, edits the first and adds one.
            const [first, , reply] = rows('open-1'), added = { role: 'user', data: 'added', chatId: 'added' }
            const list = [{ ...first, data: 'edited' }, ...(listed === null ? [] : [{ ...reply, data: listed }]), added]
            const patched = patch(replace(['characters', 0, 'chats', 0, 'message'], list),
                ...(end.includes('other writes') ? [replace(['characters', 0, 'desc'], 'patched')] : []))
            if (!end.includes('other writes')) finish()
            await patched
            expect(live()).toEqual(listed === null ? ['edited', 'added', expected] : ['edited', expected, 'added'])
            expect(characterOf(await saved(), 'open').chats[0].message.map(({ data }) => data)).toEqual(live())
        })
    })

    it('keeps a reply that started after the call and ended after the other writes', async () => {
        const { patch, open, phase, live, store } = await openReply()
        phase.loseOutput()
        const patched = patch(replace(['characters', 0, 'chats', 0, 'message'], rows('open-1', 1)), replace(['characters', 0, 'desc'], 'patched'))
        const next = open(), commit = store.commit.bind(store)
        vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            const result = await commit(input)
            next.loseOutput()
            return result
        })
        await patched
        expect(live()).toEqual(['open-1 0', 'open-1 2'])
    })

    it.each([false, true])('takes the text of a finished reply from a message list only when the plugin wrote it (%s)', async (edits) => {
        const { access, context, patch, phase, write, live } = await openReply()
        const { message: list } = (await access.getChatFromIndex(0, 0, context))!
        write(2, 'complete reply')
        await phase.endStream()
        if (edits) list[2].data = 'by the plugin'
        await patch(replace(['characters', 0, 'chats', 0, 'message'], [{ ...list[0], data: 'edited' }, list[1], list[2]]))
        expect(live()).toEqual(['edited', 'open-1 1', edits ? 'by the plugin' : 'complete reply'])
    })

    it.each([false, true])('keeps the continued reply that got another ID from a message list (reply ends first: %s)', async (ends) => {
        const { patch, phase, session, reply, live } = await openReply()
        await phase.endStream()
        const patched = patch(replace(['characters', 0, 'chats', 0, 'message'], [{ ...rows('open-1')[0], data: 'edited' }, rows('open-1')[2]]))
        session.edit(session.locate(2), { role: 'char', data: 'open-1 2 continued', chatId: 'continued' })
        reply.messageId = 'continued'
        if (ends) phase.loseOutput()
        await patched
        expect(live()).toEqual(['edited', 'open-1 2 continued'])
    })

    it.each<[string, string, string, number | null]>([
        ['a message before it was removed', 'abc', 'bc', 0],
        ['a message was added before it', 'abc', 'xabc', 2],
        ['the messages were reordered', 'abc', 'cab', 2],
        ['it was edited in its place', 'abc', 'axc', 1],
        ['it was removed', 'abc', 'ac', null],
        ['it was removed and one other is left', 'ab', 'a', null],
        ['an equal message is in its place', 'bbc', 'bbc', 1],
        ['it cannot be told from an equal one', 'bba', 'xabb', null],
    ])('writes only into its own message without a unique ID when %s', (_, before, after, expected) => {
        for (const chatId of [undefined, 'same']) {
            const chatOf = (messages: string) => ({ message: [...messages].map((data) => ({ role: 'user', data, ...(chatId ? { chatId } : {}) })) }) as Chat
            const { rows } = repeatConversationPatch([replace(message(1, 'name'), 'Named')], [0, 0], chatOf(before), chatOf(after), structuredClone)
            expect([...rows!]).toEqual(expected === null ? [] : [[expected, { ...chatOf(after).message[expected], name: 'Named' }]])
        }
    })

    it('stores its other writes with those to the open conversation, or none of them', async () => {
        const { patch, live, saved, store } = await openReply()
        const others = [replace(['characters', 0, 'desc'], 'patched'), replace(['characters', 1, 'chats', 0, 'message', 0, 'data'], 'patched')]
        const before = await saved()
        const commit = vi.spyOn(store, 'commit').mockRejectedValueOnce(new Error('disk full'))
        await expect(patch(replace(message(0), 'patched'), replace(['characters', 0, 'chats', 0, 'note'], 'patched'), ...others)).rejects.toThrow('disk full')
        commit.mockRestore()
        expect(live()).toEqual(rows('open-1').map(({ data }) => data))
        expect(await saved()).toEqual(before)

        await patch(replace(message(0), 'patched'), replace(['characters', 0, 'chats', 0, 'note'], 'patched'), ...others)
        expect(live()).toEqual(['patched', 'open-1 1', 'open-1 2'])
        const after = await saved()
        expect(characterOf(after, 'open')).toMatchObject({ desc: 'patched', chats: [{ note: 'patched', message: [{ data: 'patched' }, {}, {}] }, {}] })
        expect(characterOf(after, 'closed').chats[0].message[0].data).toBe('patched')
    })

    it.each(['grows', 'ends', 'ends in a script that waits for the patch, as it writes', 'is followed by another one after the chat was opened again'])(
        'writes the rest into what the conversation holds when the reply %s after the other writes', async (event) => {
            const { patch, open, phase, runScript, runtime, write, saved, store } = await openReply()
            const inScript = event.includes('script'), followed = event.includes('another')
            const script = inScript || followed ? await runScript() : undefined
            if (inScript) script!.openInterval()
            const commit = store.commit.bind(store), writeLive = runtime.withLiveConversationWrite, commitPrepared = runtime.commitPreparedUnitIntent
            vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
                const result = await commit(input)
                write(0, 'edited meanwhile')
                write(2, 'complete reply')
                getDatabase().characters[0].chats[0].scriptstate = { $other: 'set meanwhile' }
                if (event !== 'grows' && !inScript) phase.loseOutput()
                if (followed) vi.spyOn(runtime, 'commitPreparedUnitIntent').mockImplementationOnce((...input) => {
                    open()
                    const target = runtime.captureSelectedConversationTarget()!
                    vi.spyOn(runtime, 'captureSelectedConversationTarget').mockReturnValue({ ...target, navigationGeneration: target.navigationGeneration + 1 })
                    return commitPrepared(...input)
                })
                return result
            })
            if (inScript) vi.spyOn(runtime, 'withLiveConversationWrite').mockImplementationOnce((...input) => {
                phase.loseOutput()
                return writeLive(...input)
            })
            await patch(
                replace(message(0, 'name'), 'Named'), replace(message(2, 'name'), 'Named'),
                replace(['characters', 0, 'chats', 0, 'note'], 'patched'), replace(['characters', 0, 'desc'], 'patched'),
            )
            const after = characterOf(await saved(), 'open')
            expect(after).toMatchObject({ desc: 'patched', chats: [{ note: 'patched', scriptstate: { $other: 'set meanwhile' } }, {}] })
            expect(after.chats[0].message).toEqual([
                { ...rows('open-1')[0], data: 'edited meanwhile', name: 'Named' }, rows('open-1')[1], { ...rows('open-1')[2], data: 'complete reply', name: 'Named' },
            ])
        },
    )

    it('writes into the message it was called for when another one was removed after the other writes', async () => {
        const { patch, session, live, store } = await openReply()
        const commit = store.commit.bind(store)
        vi.spyOn(store, 'commit').mockImplementationOnce(async (input) => {
            const result = await commit(input)
            session.delete(session.locate(0))
            return result
        })
        await patch(replace(message(0), 'gone'), replace(message(1), 'patched'), replace(['characters', 0, 'desc'], 'patched'))
        expect(live()).toEqual(['patched', 'open-1 2'])
    })

    it('keeps its rows apart from the chat that takes the ID of the one with the reply', async () => {
        const { patch, saved } = await openReply()
        const id = (index: number) => ['characters', 0, 'chats', index, 'id']
        await patch(replace(id(0), 'open-2'), replace(id(1), 'open-1'), replace(message(0), 'patched'))
        const { chats } = characterOf(await saved(), 'open')
        const dataOf = (conversation: string) => chats.find(({ id }) => id === conversation)!.message[0].data
        expect([dataOf('open-1'), dataOf('open-2')]).toEqual(['open-2 0', 'patched'])
    })

    it('is tested again outside the conversation after a script held the reply', async () => {
        const { patch, runScript, live, store } = await openReply()
        const release = (await runScript()).holdStructuralEdit()
        const patched = patch(test(['customCSS'], getDatabase().customCSS), replace(message(0), 'patched')).catch((error: Error) => error.message)
        const reads = vi.spyOn(store, 'acquireRevision')
        const pause = () => Promise.race([patched, new Promise((resolve) => setTimeout(resolve, 30, 'waiting'))])
        await pause()
        reads.mockClear()
        expect(await pause()).toBe('waiting')
        expect(reads, 'the library is not read over and over meanwhile').not.toHaveBeenCalled()
        getDatabase().customCSS = 'changed meanwhile'
        release()
        expect(await patched).toBe('patchDatabase test failed at "customCSS"')
        expect(live()[0]).toBe('open-1 0')
    })

    it('writes into the next reply when the one it was called in ended while it waited', async () => {
        const { access, patch, open, phase, runScript, live } = await openReply()
        await runScript()
        const saves = [access.setDatabase({ customCSS: 'saved first' }, keys), patch(replace(message(0), 'patched'))]
        phase.loseOutput()
        open()
        await Promise.all(saves)
        expect(live()[0]).toBe('patched')
    })

    it.each([[true, undefined], [true, 'another'], [false, undefined]])('replaces a message in its place (reply runs: %s, new ID: %s)', async (runs, chatId) => {
        const { patch, phase, live, store, runtime } = await openReply()
        if (!runs) phase.loseOutput()
        await patch(replace(message(2).slice(0, -1), { role: 'char', data: 'rewritten', ...(chatId ? { chatId } : {}) }))
        expect(live()).toEqual(['open-1 0', 'open-1 1', 'rewritten'])
        // Already stored when the call returns.
        expect(characterOf(await store.materializeDatabase(runtime.revision), 'open').chats[0].message[2]).toEqual({ role: 'char', data: 'rewritten', chatId: 'open-1-2' })
    })

    it.each([[true, false], [true, true], [false, false], [false, true]])(
        'is tested again after a script changed the reply (tests it: %s, writes elsewhere too: %s)', async (tests, elsewhere) => {
            const { patch, runScript, live, write, saved } = await openReply()
            const release = (await runScript()).holdStructuralEdit()
            const patched = patch(
                ...(tests ? [test(message(2), 'open-1 2'), replace(message(2), 'overwritten')] : [replace(message(2, 'name'), 'Named')]),
                ...(elsewhere ? [replace(['characters', 0, 'desc'], 'patched')] : []),
            ).catch((error: Error) => error.message)
            await expect(Promise.race([patched, new Promise((resolve) => setTimeout(resolve, 30, 'waiting'))])).resolves.toBe('waiting')
            write(2, 'by the script')
            release()
            expect(await patched).toBe(tests ? 'patchDatabase test failed at "characters.0.chats.0.message.2.data"' : undefined)
            expect(live()[2]).toBe('by the script')
            const after = characterOf(await saved(), 'open')
            expect(after.chats[0].message[2]).toEqual({ ...rows('open-1')[2], data: 'by the script', ...(tests ? {} : { name: 'Named' }) })
            expect(after.desc).toBe(elsewhere && !tests ? 'patched' : 'open description')
        },
    )

    it('writes beside a reply that has grown by the time it writes, however often that happens', async () => {
        const { patch, live, write, store } = await openReply()
        const acquire = store.acquireRevision.bind(store)
        vi.spyOn(store, 'acquireRevision').mockImplementation(async (revision) => {
            const reader = await acquire(revision)
            // Between the tests, which read the character, and the write.
            return { ...reader, queryConversations: (...input: Parameters<typeof reader.queryConversations>) => {
                write(2, `${live()[2]} grown`)
                return reader.queryConversations(...input)
            } }
        })
        await patch(test(message(1), 'open-1 1'), replace(message(0), 'patched'), replace(message(2, 'name'), 'Named'))
        expect(live()).toEqual(['patched', 'open-1 1', expect.stringMatching(/ grown$/)])
        expect(getDatabase().characters[0].chats[0].message[2].name).toBe('Named')
        await expect(patch(test(message(2), live()[2]), replace(message(0), 'patched again'))).rejects.toThrow('patchDatabase test failed')
        expect(live()[0]).toBe('patched')
    })
})

describe('getDatabase with a field filter', () => {
    /** Builds the object the plugin gets, as its side of the stream does. */
    async function readStream(access: Awaited<ReturnType<typeof openLibrary>>['access'], filter: DbFieldFilter, include: string[] | 'all' = 'all') {
        const result: Record<string, any> = {}
        const reader = (await access.getDatabaseSnapshotStream(include, keys, filter)).getReader()
        for (let next = await reader.read(); !next.done; next = await reader.read()) {
            for (const chunk of (next.value.type === 'batch' ? next.value.chunks : [next.value]) as any[]) {
                if (chunk.type === 'set') result[chunk.key] = chunk.value
                else if (chunk.type === 'arrayStart') result[chunk.key] = []
                else if (chunk.type === 'arrayPush') result[chunk.key].push(chunk.value)
                else if (chunk.type === 'characterStart') result.characters.push({ ...chunk.value, chats: [] })
                else if (chunk.type === 'conversationStart') result.characters.at(-1).chats.push({ ...chunk.value, message: [] })
                else if (chunk.type === 'message') result.characters.at(-1).chats.at(-1).message.push(chunk.value)
                else if (chunk.type === 'recordStart') result[chunk.key] = {}
                else if (chunk.type === 'recordSet') result[chunk.key][chunk.entryKey] = chunk.value
            }
        }
        return result
    }

    it('gives the same partial database as a stream and as a value, without reading chats it leaves out', async () => {
        const { access, store } = await openLibrary()
        const filter = { include: { characters: ['name'], modules: ['name', 'missing'] }, exclude: { personas: ['icon'] } }
        const acquire = store.acquireRevision.bind(store), readConversations = vi.fn(async () => { throw new Error('read a chat') })
        vi.spyOn(store, 'acquireRevision').mockImplementation(async (revision) => ({ ...await acquire(revision), queryConversations: readConversations }))
        const streamed = await readStream(access, filter, ['characters', 'modules', 'personas', 'customCSS'])
        expect(streamed.characters).toEqual([{ name: 'open', chaId: 'open' }, { name: 'closed', chaId: 'closed' }])
        expect(streamed.modules).toEqual([{ name: 'A', id: 'module-a' }, { name: 'B', id: 'module-b' }])
        expect(streamed.personas[0]).not.toHaveProperty('icon')
        expect(streamed.__partialKeys).toEqual(['characters', 'modules', 'personas'])
        expect(Object.keys(streamed).at(-1)).toBe('__partialKeys')
        expect(await access.getDatabaseSnapshot(['characters', 'modules', 'personas', 'customCSS'], keys, filter)).toEqual(streamed)
    })

    it('lists no key that lost nothing and keeps the chats of a character that lost another field', async () => {
        const { access } = await openLibrary()
        const streamed = await readStream(access, { exclude: { characters: ['desc'], modules: ['missing'] } }, ['characters', 'modules'])
        expect(streamed.__partialKeys).toEqual(['characters'])
        expect(streamed.characters[1]).toMatchObject({ chaId: 'closed', chats: [{ id: 'closed-1', message: rows('closed-1') }, { id: 'closed-2' }] })
        expect(streamed.characters[1]).not.toHaveProperty('desc')
        expect(await readStream(access, { exclude: { characters: ['missing'] } }, ['characters'])).not.toHaveProperty('__partialKeys')
    })

    it.each(['stream', 'value'])('saves a complete key of a partial read, and compares later saves only with complete reads (%s)', async (kind) => {
        const { access, saved } = await openLibrary()
        const filter = { include: { characters: ['name'] } }, include = ['characters', 'customCSS']
        const partial = kind === 'stream' ? await readStream(access, filter, include) : await access.getDatabaseSnapshot(include, keys, filter)
        const { characters: _characters, __partialKeys: _tag, ...rest } = partial
        await access.setDatabase({ ...rest, customCSS: 'edited' }, keys)
        const after = await saved()
        expect(after.customCSS).toBe('edited')
        expect(after.characters.map((value) => value.chaId).sort()).toEqual(['archived', 'closed', 'open'])

        // What the plugin holds from elsewhere is compared with the library, not with the partial read.
        const complete = structuredClone(after.characters.filter((value) => value.chaId !== 'archived'))
        characterOf({ characters: complete } as Database, 'closed').desc = 'edited'
        await access.setDatabase({ characters: complete }, keys)
        expect(characterOf(await saved(), 'closed')).toMatchObject({ desc: 'edited', name: 'closed', chats: [{ message: rows('closed-1') }, { message: rows('closed-2') }] })
    })

    it('refuses a filter for a key that plugins cannot read', async () => {
        const { access } = await openLibrary()
        await expect(access.getDatabaseSnapshot('all', keys, { include: { aiModel: ['name'] } })).rejects.toThrow('getDatabase cannot filter "aiModel"')
        await expect(access.getDatabaseSnapshotStream('all', keys, { fields: {} } as never)).rejects.toThrow('getDatabase does not support the "fields" option')
    })
})
