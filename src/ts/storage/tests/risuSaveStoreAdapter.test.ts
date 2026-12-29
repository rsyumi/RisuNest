import { presetMirrorMap } from '../effectiveIdentityState'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import localforage from 'localforage'
import { describe, expect, it, vi } from 'vitest'
import { IndexedDbPersistentDataStore } from '../indexedDbPersistentDataStore'
import { nativePersistentRevisionLease } from '../nativePersistentExport'
import {
    RevisionConflictError,
    SnapshotReleasedError,
    type PersistentRoot,
} from '../persistentDataStore'
import { createLeaseStub, createStoreStub } from '../persistentDataStore.testSupport'
import { noRestoreLosses } from '../restoreLosses'
import { decodeRisuSave, encodeRisuSaveBlock, magicRisuSaveHeader, RisuSaveType } from '../risuSave'
import { blockRisuSave } from '../risuSave.testSupport'
import {
    streamRisuSaveFromLease,
    streamRisuSaveFromStore,
    withFlushedRisuSaveExport,
} from '../risuSaveStoreAdapter'
import { iteratePinnedCharacters } from '../persistentRecordIterator'
import { risuSaveFixtureDatabase as upstreamFixtureDatabase, risuSaveFixtures } from './risuSaveFixtures'

function nativeIdentityFixture<T extends typeof upstreamFixtureDatabase>(database: T): T {
    database.botPresets.forEach((preset, index) => preset['id'] = 'fixture-preset-' + index)
    const selected = database.botPresets[database.botPresetsId ?? 0] as unknown as Record<string, unknown>
    const root = database as unknown as Record<string, unknown>
    for (const [key, field] of Object.entries(presetMirrorMap)) if (Object.hasOwn(root, key)) selected[field] = structuredClone(root[key])
    return database
}
const risuSaveFixtureDatabase = nativeIdentityFixture(structuredClone(upstreamFixtureDatabase))

vi.mock('../database.svelte', () => ({
    getDatabase: () => {
        throw new Error('No live database in storage adapter tests')
    },
    presetTemplate: {},
}))
const remoteFiles = vi.hoisted(() => new Map<string, Uint8Array>())
vi.mock('../../globalApi.svelte', () => ({ forageStorage: { getItem: async (key: string) => remoteFiles.get(key) ?? null } }))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))

async function concatenate(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
    const values: Uint8Array[] = []
    let length = 0
    for await (const chunk of chunks) {
        values.push(chunk)
        length += chunk.length
    }
    const result = new Uint8Array(length)
    let offset = 0
    for (const value of values) {
        result.set(value, offset)
        offset += value.length
    }
    return result
}

async function snapshotLeases(indexedDB: IDBFactory, databaseName: string): Promise<string[]> {
    const request = indexedDB.open(databaseName)
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction('meta', 'readonly')
    const records = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const values = transaction.objectStore('meta').getAllKeys(
            IDBKeyRange.bound('snapshotLease:', 'snapshotLease:\uffff'),
        )
        values.onsuccess = () => resolve(values.result)
        values.onerror = () => reject(values.error)
    })
    database.close()
    return records.map(String)
}

async function deleteSnapshotLeases(indexedDB: IDBFactory, databaseName: string): Promise<void> {
    const keys = await snapshotLeases(indexedDB, databaseName)
    const request = indexedDB.open(databaseName)
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
    const transaction = database.transaction('meta', 'readwrite')
    const meta = transaction.objectStore('meta')
    for (const key of keys) meta.delete(key)
    await new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error)
        transaction.onerror = () => reject(transaction.error)
    })
    database.close()
}

describe('RisuSave persistent store adapter', () => {
    it('exports current selected record mirrors instead of stale root projections', async () => {
        const database = structuredClone(risuSaveFixtureDatabase)
        Object.assign(database, { temperature: 999, username: 'stale', personaPrompt: 'stale', selectedPersona: 0,
            personas: [{id:'persona',name:'Current persona',personaPrompt:'Current prompt',icon:'current.png',note:'Current note'}],
            customCSS: '.stale-root {}',
            appearancePresetId: 1,
            appearancePresets: [
                { id: 'ap-first', name: 'First', customCSS: '.first {}' },
                { id: 'ap-second', name: 'Second', customCSS: '.second-active {}' },
            ],
            explicitGlobalChatVariables: {explicit:'saved'}, globalChatVariables:{bound:'runtime'},
            protectedPresetValues:{seperateModels:['protected']}, doNotChangeSeperateModels:true,
        })
        Object.assign(database.botPresets[0], {temperature:42,NAISettings:{current:true},regex:[{current:true}],reasonEffort:'high',seperateModels:['record']})
        const store = new IndexedDbPersistentDataStore('coherent-export', new IDBFactory(), IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(database)
        const decoded = await decodeRisuSave(await concatenate(streamRisuSaveFromStore(store, imported.revision)))
        expect(decoded).toMatchObject({temperature:42,username:'Current persona',personaPrompt:'Current prompt',
            appearancePresetId:1,customCSS:'.second-active {}',
            NAIsettings:{current:true},presetRegex:[{current:true}],reasoningEffort:'high',seperateModels:['protected'],globalChatVariables:{explicit:'saved'}})
        expect(decoded.globalChatVariables).not.toHaveProperty('bound')
        expect((await store.readRoot()).value).toMatchObject({temperature:999,username:'stale',customCSS:'.stale-root {}',appearancePresetId:'ap-second'})
    })

    it('exports a selection of a missing preset as no preset without another preset\'s mirrors', async () => {
        const database = structuredClone(risuSaveFixtureDatabase)
        const store = new IndexedDbPersistentDataStore('dangling-preset-export', new IDBFactory(), IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(database)
        const root = await store.readRoot()
        const committed = await store.commit({ expectedRevision: imported.revision,
            root: { ...root.value, botPresetsId: 'missing-preset', mainPrompt: 'stored root' } })
        const decoded = await decodeRisuSave(await concatenate(streamRisuSaveFromStore(store, committed.revision)))
        expect(decoded.botPresetsId).toBe(-1)
        expect(decoded.mainPrompt).toBe('stored root')
        expect(decoded.botPresets.map((preset: { id: string }) => preset.id)).toEqual(database.botPresets.map((preset) => preset['id']))
    })

    it('preserves the existing raw block framing bytes', async () => {
        await expect(
            encodeRisuSaveBlock({
                compression: false,
                data: '{}',
                type: RisuSaveType.ROOT,
                name: 'root',
            }),
        ).resolves.toEqual(
            Uint8Array.from([1, 0, 4, 114, 111, 111, 116, 2, 0, 0, 0, 123, 125]),
        )
    })

    it.each([false, true])('ignores upstream SaveKV type 12 blocks while preserving named plugin metadata (kv first=%s)', async (first) => {
        const meta = { version: 1, owners: { synthetic: { enabled: true } } }
        const blocks: Parameters<typeof blockRisuSave> = [
            [RisuSaveType.PLUGIN_STORAGE_META, 'pluginStorageMeta', meta],
            [RisuSaveType.PLUGIN_STORAGE_META, 'kv:synthetic', { unexpected: 'SaveKV' }],
        ]
        if (first) blocks.reverse()
        const decoded = await decodeRisuSave(await blockRisuSave(...blocks))
        expect(decoded.pluginStorageMeta).toEqual(meta)
        expect(JSON.stringify(decoded)).not.toContain('SaveKV')
    })

    it.each(risuSaveFixtures)(
        'imports a %s save and exports a self-contained block save',
        async (format, fixture) => {
        const store = new IndexedDbPersistentDataStore(
            `risu-save-${format}-round-trip`,
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()

        const imported = await store.replaceFromDatabase(
            nativeIdentityFixture((await decodeRisuSave(fixture)) as typeof risuSaveFixtureDatabase),
        )
        await localforage.dropInstance({ name: 'risuSaveCache' })
        const exported = await concatenate(streamRisuSaveFromStore(store, imported.revision))

        await expect(decodeRisuSave(exported)).resolves.toEqual(risuSaveFixtureDatabase)
        },
    )

    it('pins one revision while a later commit completes during streaming', async () => {
        const indexedDB = new IDBFactory()
        const store = new IndexedDbPersistentDataStore('risu-save-pinned-revision', indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const materialize = vi.spyOn(store, 'materializeDatabase').mockRejectedValue(
            new Error('streaming export must not materialize the database'),
        )
        const reports: unknown[] = []
        const iterator = streamRisuSaveFromStore(store, imported.revision, { onExclusions: report => reports.push(report) })[Symbol.asyncIterator]()

        const header = await iterator.next()
        expect(new TextDecoder().decode(header.value)).toBe('RISUSAVE\0')
        const root = (await store.readRoot()).value
        await store.commit({
            expectedRevision: imported.revision,
            root: { ...root, username: 'Later User' },
            pluginStorage: [
                { type: 'set', owner: 'test-plugin', key: 'fixture', value: { value: 'later' } },
                { type: 'set', owner: 'second-plugin', key: 'fixture', value: { value: 'collision' } },
            ],
        })
        const remaining = await concatenate({
            [Symbol.asyncIterator]: () => iterator,
        })
        const exported = new Uint8Array(header.value.length + remaining.length)
        exported.set(header.value)
        exported.set(remaining, header.value.length)

        const decoded = await decodeRisuSave(exported)
        expect(decoded.username).toBe('Snapshot User')
        expect(decoded.pluginCustomStorage).toEqual({ fixture: { value: 'stored' } })
        expect((await store.readRoot()).value.username).toBe('Later User')
        expect((await store.readPluginStorage('test-plugin', 'fixture'))?.value).toEqual({ value: 'later' })
        expect(materialize).not.toHaveBeenCalled()
        expect(reports).toEqual([{ archivedCharacters: 0, collidingPluginValues: 0 }])
        const nextReports: unknown[] = []
        const latest = (await store.readRoot()).revision
        const nextExport = await concatenate(streamRisuSaveFromStore(store, latest, { onExclusions: report => nextReports.push(report) }))
        expect(nextReports).toEqual([{ archivedCharacters: 0, collidingPluginValues: 1 }])
        expect((await decodeRisuSave(nextExport)).pluginCustomStorage).not.toHaveProperty('fixture')

    })

    it('exports plugin storage in legacy Object.keys order from the pinned catalog', async () => {
        const database = structuredClone(risuSaveFixtureDatabase)
        const storage = JSON.parse(
            '{"zeta":"first string","10":"ten","2":0,"01":"non-index",' +
            '"4294967294":true,"4294967295":false,"__proto__":{"safe":true},' +
            '"\\uffffx":"unicode"}',
        ) as Record<string, unknown>
        database.pluginCustomStorage = storage
        const store = new IndexedDbPersistentDataStore(
            'risu-save-plugin-order',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(database)

        const decoded = await decodeRisuSave(
            await concatenate(streamRisuSaveFromStore(store, imported.revision)),
        )

        expect(Object.keys(decoded.pluginCustomStorage)).toEqual(Object.keys(storage))
        expect(Object.hasOwn(decoded.pluginCustomStorage, '__proto__')).toBe(true)
        expect(decoded.pluginCustomStorage.__proto__).toEqual({ safe: true })
        expect(Object.getPrototypeOf(decoded.pluginCustomStorage)).toBe(Object.prototype)
        expect(decoded.pluginCustomStorage['2']).toBe(0)
        expect(decoded.pluginCustomStorage['\uffffx']).toBe('unicode')
    })

    it('streams a supplied lease without releasing it or materializing a database', async () => {
        const store = new IndexedDbPersistentDataStore(
            'risu-save-injected-lease',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const lease = await store.acquireRevision(imported.revision)
        const release = vi.spyOn(lease, 'release')
        const materialize = vi.spyOn(store, 'materializeDatabase')

        const exported = await concatenate(streamRisuSaveFromLease(lease))

        await expect(decodeRisuSave(exported)).resolves.toEqual(risuSaveFixtureDatabase)
        expect(release).not.toHaveBeenCalled()
        expect(materialize).not.toHaveBeenCalled()
        await lease.release()
    })

    it('rejects materialization and export through an externally expired lease', async () => {
        const indexedDB = new IDBFactory()
        const databaseName = 'risu-save-externally-expired-lease'
        const store = new IndexedDbPersistentDataStore(databaseName, indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const lease = await store.acquireRevision(imported.revision)
        await deleteSnapshotLeases(indexedDB, databaseName)
        const root = (await store.readRoot()).value
        await store.commit({
            expectedRevision: imported.revision,
            root: { ...root, username: 'Committed after external lease expiry' },
        })

        const expiredLeaseStore = createStoreStub({
            acquireRevision: async () => lease,
        })
        await withFlushedRisuSaveExport(
            {
                store: expiredLeaseStore,
                capturePersistentMutationToken: async () => ({
                    revision: imported.revision,
                    mutationGeneration: 0,
                }),
            },
            'external lease expiry regression',
            async (pinned) => {
                await expect(pinned.materializeDatabase()).rejects.toBeInstanceOf(
                    SnapshotReleasedError,
                )
                await expect(pinned.collectBytes()).rejects.toBeInstanceOf(
                    SnapshotReleasedError,
                )
            },
        )
        expect((await store.readRoot()).value.username).toBe(
            'Committed after external lease expiry',
        )
    })

    it('projects root and character resources while streaming from a lease', async () => {
        const database = structuredClone(risuSaveFixtureDatabase) as any
        database.pluginCustomStorage = JSON.parse(
            '{"projection":{' +
            '"direct":"assets/plugin.bin",' +
            '"nested":["assets/plugin-chain.bin","prefix assets/plugin.bin"],' +
            '"legacyNested":"assets/folder/plugin-legacy.bin",' +
            '"assets/plugin.bin":"object-key",' +
            '"__proto__":"assets/plugin-proto.bin"}}',
        )
        database.customBackground = 'assets/background.png'
        database.userIcon = 'assets/user.png'
        database.modules = [{
            id: 'first', name: 'Synthetic module', folderId: 'group',
            assets: [['module', 'assets/module.png', 'png']],
            icon: 'assets/module-icon.png',
        }]
        database.personas = [{
            icon: 'assets/persona.png',
            embeddedModule: {
                assets: [['embedded', 'assets/embedded.png', 'png']],
                icon: 'assets/embedded-icon.png',
            },
        }]
        database.moduleFolders = [{ id: 'group', name: 'Group', imgFile: 'assets/group.png' }]
        database.moduleDisplayOrder = ['first']
        database.characterOrder = [{ name: 'Folder', imgFile: 'assets/folder.png' }]
        Object.assign(database.characters[0], {
            image: 'assets/character.png',
            emotionImages: [['happy', 'assets/emotion.png']],
            additionalAssets: [['prop', 'assets/prop.png', 'png']],
            vits: { files: { model: 'assets/model.onnx' } },
            ccAssets: [{ type: 'icon', uri: 'assets/card.png', name: 'card', ext: 'png' }],
        })
        const resources = [
            'assets/background.png',
            'assets/user.png',
            'assets/module.png',
            'assets/module-icon.png',
            'assets/persona.png',
            'assets/embedded.png',
            'assets/embedded-icon.png',
            'assets/group.png',
            'assets/folder.png',
            'assets/character.png',
            'assets/emotion.png',
            'assets/prop.png',
            'assets/model.onnx',
            'assets/card.png',
        ]
        const replacements = Object.fromEntries(
            resources.map((resource) => [resource, `remote/${resource}`]),
        )
        Object.assign(replacements, {
            'assets/plugin.bin': 'remote/assets/plugin.bin',
            'assets/plugin-chain.bin': 'assets/plugin-chain-step.bin',
            'assets/plugin-chain-step.bin': 'remote/assets/plugin-chain-final.bin',
            'assets/folder/plugin-legacy.bin': 'remote/assets/folder/plugin-legacy.bin',
            'assets/plugin-proto.bin': 'remote/assets/plugin-proto.bin',
        })
        const store = new IndexedDbPersistentDataStore(
            'risu-save-resource-projection',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(database)
        const lease = await store.acquireRevision(imported.revision)
        const release = vi.spyOn(lease, 'release')

        const exported = await concatenate(streamRisuSaveFromLease(lease, {
            replaceResources: replacements,
        }))
        const projected = await decodeRisuSave(exported) as any

        expect(projected.customBackground).toBe('remote/assets/background.png')
        expect(projected.userIcon).toBe('remote/assets/user.png')
        expect(projected.modules[0].assets[0][1]).toBe('remote/assets/module.png')
        expect(projected.modules[0].icon).toBe('remote/assets/module-icon.png')
        expect(projected.modules[0]).toMatchObject({ id: 'first', folderId: 'group' })
        expect(projected.personas[0].icon).toBe('remote/assets/persona.png')
        expect(projected.personas[0].embeddedModule.assets[0][1]).toBe('remote/assets/embedded.png')
        expect(projected.personas[0].embeddedModule.icon).toBe('remote/assets/embedded-icon.png')
        expect(projected.moduleFolders[0]).toEqual({ id: 'group', name: 'Group', imgFile: 'remote/assets/group.png' })
        expect(projected.moduleDisplayOrder).toEqual(['first'])
        expect(projected.characterOrder[0].imgFile).toBe('remote/assets/folder.png')
        expect(projected.characters[0].image).toBe('remote/assets/character.png')
        expect(projected.characters[0].emotionImages[0][1]).toBe('remote/assets/emotion.png')
        expect(projected.characters[0].additionalAssets[0][1]).toBe('remote/assets/prop.png')
        expect(projected.characters[0].vits.files.model).toBe('remote/assets/model.onnx')
        expect(projected.characters[0].ccAssets[0].uri).toBe('remote/assets/card.png')
        expect(projected.pluginCustomStorage.projection.direct).toBe('remote/assets/plugin.bin')
        expect(projected.pluginCustomStorage.projection.nested).toEqual([
            'assets/plugin-chain-step.bin',
            'prefix assets/plugin.bin',
        ])
        expect(projected.pluginCustomStorage.projection.legacyNested).toBe(
            'remote/assets/folder/plugin-legacy.bin',
        )
        expect(projected.pluginCustomStorage.projection['assets/plugin.bin']).toBe('object-key')
        expect(Object.hasOwn(projected.pluginCustomStorage.projection, '__proto__')).toBe(true)
        expect(projected.pluginCustomStorage.projection.__proto__).toBe(
            'remote/assets/plugin-proto.bin',
        )
        expect(database.customBackground).toBe('assets/background.png')
        expect(database.characters[0].image).toBe('assets/character.png')
        expect(database.pluginCustomStorage.projection.direct).toBe('assets/plugin.bin')
        expect(database.pluginCustomStorage.projection.nested[0]).toBe('assets/plugin-chain.bin')
        expect(database.pluginCustomStorage.projection.legacyNested).toBe(
            'assets/folder/plugin-legacy.bin',
        )
        expect(release).not.toHaveBeenCalled()
        await lease.release()
    })

    it('keeps an empty resource projection byte-identical', async () => {
        const store = new IndexedDbPersistentDataStore(
            'risu-save-empty-resource-projection',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const lease = await store.acquireRevision(imported.revision)

        const ordinary = await concatenate(streamRisuSaveFromLease(lease))
        const projected = await concatenate(streamRisuSaveFromLease(lease, {
            replaceResources: {},
        }))

        expect(projected).toEqual(ordinary)
        await lease.release()
    })

    it('exports trashed characters in configured order', async () => {
        const database = structuredClone(risuSaveFixtureDatabase)
        const trashed = structuredClone(database.characters[0])
        trashed.chaId = 'char-trashed'
        trashed.name = 'Trashed Character'
        trashed.trashTime = 200
        database.characters.unshift(trashed)
        const store = new IndexedDbPersistentDataStore(
            'risu-save-trashed-order',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(database)

        const exported = await concatenate(streamRisuSaveFromStore(store, imported.revision))

        await expect(decodeRisuSave(exported)).resolves.toEqual(database)
    })

    it('keeps chat preset binding fields as stored through its own RisuSave', async () => {
        const database = structuredClone(risuSaveFixtureDatabase)
        const presetId = database.botPresets[0]['id'] as string
        const bound = Object.assign(structuredClone(database.characters[0].chats[0]),
            { id: 'chat-bound', promptPresetId: presetId, bindedBotPreset: 'leftover-bound' })
        Object.assign(database.characters[0].chats[0], { bindedBotPreset: 'leftover' })
        database.characters[0].chats.push(bound)
        const store = new IndexedDbPersistentDataStore('risu-save-preset-binding', new IDBFactory(), IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(database)

        const decoded = await decodeRisuSave(await concatenate(streamRisuSaveFromStore(store, imported.revision)))

        const [leftover, kept] = decoded.characters[0].chats
        expect(leftover.id).toBe('chat-fixture')
        expect(leftover).not.toHaveProperty('promptPresetId')
        expect(leftover.bindedBotPreset).toBe('leftover')
        expect(kept.promptPresetId).toBe(presetId)
        expect(kept.bindedBotPreset).toBe('leftover-bound')
    })

    it.each([
        ['before', 'pluginStorageMeta', true],
        ['after', 'pluginStorageMeta', false],
        ['absent', 'pluginStorageMeta', false],
        // Upstream RisuAI writes other type-12 blocks.
        ['before', 'kv:synthetic', false],
    ] as const)('converts chat preset bindings unless the plugin metadata block is %s the characters (%s)', async (marker, name, kept) => {
        const character = { chaId: 'char-1', name: 'Imported', chats: [{ id: 'chat-1', message: [], bindedBotPreset: 'preset-a' }] }
        const meta: Parameters<typeof blockRisuSave>[number] = [RisuSaveType.PLUGIN_STORAGE_META, name, {}]
        const characterBlock: typeof meta = [RisuSaveType.CHARACTER_WITH_CHAT, 'char-1', character]
        const bytes = await blockRisuSave(...(marker === 'before' ? [meta, characterBlock] : marker === 'after' ? [characterBlock, meta] : [characterBlock]))

        const [chat] = (await decodeRisuSave(bytes)).characters[0].chats

        if (kept) {
            expect(chat.bindedBotPreset).toBe('preset-a')
            expect(chat).not.toHaveProperty('promptPresetId')
        } else {
            expect(chat.promptPresetId).toBe('preset-a')
            expect(chat).not.toHaveProperty('bindedBotPreset')
        }
    })

    describe('characters whose chats are stored in separate blocks', () => {
        const block = (type: RisuSaveType, name: string, value: unknown) =>
            encodeRisuSaveBlock({ compression: false, type, name, data: JSON.stringify(value) })
        const chat = (id: string, text = `${id} text`) => ({ id, name: id, message: [{ role: 'user', data: text }] })
        const characterBlock = (chaId: string, chats: unknown, chatPage = 0) =>
            block(RisuSaveType.CHARACTER_WITHOUT_CHAT, chaId, { chaId, name: chaId, chatPage, chats })
        const split = (...ids: string[]) => ({ __risuSplitChats: 1, ids })
        const chatBlock = (chaId: string, chatId: string, value: unknown = chat(chatId)) =>
            block(RisuSaveType.CHAT, `chat-${chaId}-${chatId}`, { v: 1, chaId, chatId, chat: value })
        let losses = noRestoreLosses()
        const decodeCharacters = async (...blocks: Promise<Uint8Array>[]) => {
            losses = noRestoreLosses()
            return (await decodeRisuSave(await concatenate((async function* () {
                yield magicRisuSaveHeader
                yield* await Promise.all([block(RisuSaveType.ROOT, 'root', {}), ...blocks])
            })()), { losses })).characters
        }

        it.each(['before', 'after'] as const)('restores the listed order from chat blocks %s the character', async (position) => {
            const chats = [chatBlock('char-a', 'second'), chatBlock('char-b', 'other'),
                chatBlock('char-a', 'first', { ...chat('first'), bindedBotPreset: 'preset-a' })]
            const characters = [characterBlock('char-a', split('first', 'second'), 1), characterBlock('char-b', split('other')),
                characterBlock('char-whole', [chat('own')]), characterBlock('char-empty', split())]

            await expect(decodeCharacters(...(position === 'before' ? [...chats, ...characters] : [...characters, ...chats]))).resolves.toEqual([
                { chaId: 'char-a', name: 'char-a', chatPage: 1, chats: [{ ...chat('first'), promptPresetId: 'preset-a' }, chat('second')] },
                { chaId: 'char-b', name: 'char-b', chatPage: 0, chats: [chat('other')] },
                { chaId: 'char-whole', name: 'char-whole', chatPage: 0, chats: [chat('own')] },
                { chaId: 'char-empty', name: 'char-empty', chatPage: 0, chats: [] },
            ])
            expect(losses).toEqual(noRestoreLosses())
        })

        it('shows a placeholder where a listed chat has no usable block', async () => {
            const [character] = await decodeCharacters(
                block(RisuSaveType.ROOT, 'root', { __directory: ['char-a', 'chat-char-a-first', 'chat-char-a-lost', 'chat-char-a-empty', 'char-lost'] }),
                characterBlock('char-a', split('first', 'lost', 'empty', 'broken', 'unnamed'), 2),
                chatBlock('char-a', 'first'),
                chatBlock('char-a', 'empty', null),
                chatBlock('char-a', 'broken', ['not a chat']),
            )

            const placeholder = (id: string) => ({
                id, name: 'Chat (failed to load)', note: '', localLore: [],
                message: [{
                    role: 'char', time: expect.any(Number),
                    data: `[Chat data could not be loaded. Chat ID: ${id}. It may still be recoverable from a backup.]`,
                }],
            })
            expect(character.chats).toEqual([chat('first'), placeholder('lost'), placeholder('empty'), placeholder('broken'), placeholder('unnamed')])
            expect(character.chatPage).toBe(2)
            // The unusable blocks count as skipped data, and a chat the directory names as well counts once.
            expect(losses).toEqual({ ...noRestoreLosses(), data: 2, missing: 3 })
        })

        it('recovers unlisted chats of a stored character without doubling the ones it has', async () => {
            const characters = await decodeCharacters(
                chatBlock('char-a', 'unlisted', { name: 'unlisted', message: [] }),
                characterBlock('char-a', split('listed')),
                characterBlock('char-whole', [chat('own')]),
                chatBlock('char-a', 'listed'),
                chatBlock('char-a', 'listed', chat('listed', 'repeated')),
                chatBlock('char-whole', 'own', chat('own', 'repeated')),
                chatBlock('char-whole', 'unlisted'),
                chatBlock('char-deleted', 'orphan'),
            )

            expect(characters.map(({ chaId, chats }) => [chaId, chats])).toEqual([
                ['char-a', [chat('listed'), { id: 'unlisted', name: 'unlisted', message: [] }]],
                ['char-whole', [chat('own'), chat('unlisted')]],
            ])
            // Two chats under IDs already taken, and one of a character the save does not hold.
            expect(losses).toEqual({ ...noRestoreLosses(), data: 3 })
        })

        it('opens the first chat when the stored page is outside the restored chats', async () => {
            const [character] = await decodeCharacters(characterBlock('char-a', split('first'), 7), chatBlock('char-a', 'first'))
            expect(character.chatPage).toBe(0)
        })

        it('attaches chat blocks to a character stored as a remote file', async () => {
            const character = { chaId: 'char-a', name: 'char-a', chatPage: 0, chats: split('first') }
            remoteFiles.set('remotes/char-a.local.bin', new TextEncoder().encode(JSON.stringify(character)))
            try {
                await expect(decodeCharacters(
                    block(RisuSaveType.REMOTE, 'char-a', { v: 1, type: RisuSaveType.CHARACTER_WITHOUT_CHAT, name: 'char-a' }),
                    chatBlock('char-a', 'first'),
                )).resolves.toEqual([{ ...character, chats: [chat('first')] }])
            } finally {
                remoteFiles.clear()
            }
        })
    })

    describe('blocks that do not reach the decoded database', () => {
        const kept = { chaId: 'char-kept', name: 'Kept', chats: [] }
        const broken = '{"chaId":"char-broken","name":"Private'
        const keptBlock = [RisuSaveType.CHARACTER_WITH_CHAT, 'char-kept', kept] as const satisfies [RisuSaveType, string, unknown]
        const splitChat = { v: 1, chaId: 'char-broken', chatId: 'chat-1', chat: { id: 'chat-1', message: [] } }

        async function brokenGzip(type: RisuSaveType, name: string) {
            const block = await encodeRisuSaveBlock({ compression: true, type, name, data: '{}' })
            block[block.length - 6] ^= 0xff
            return new Uint8Array([...await blockRisuSave(keptBlock), ...block])
        }

        it.each([
            ['a character that is not JSON, with its chat', () => blockRisuSave(keptBlock,
                [RisuSaveType.CHARACTER_WITHOUT_CHAT, 'char-broken', broken], [RisuSaveType.CHAT, 'chat-char-broken-chat-1', splitChat]), 2],
            ['a character that is not an object', () => blockRisuSave(keptBlock, [RisuSaveType.CHARACTER_WITH_CHAT, 'char-broken', null]), 1],
            ['a chat that is not JSON', () => blockRisuSave(keptBlock, [RisuSaveType.CHAT, 'chat-char-kept-chat-1', '{"v":1,']), 1],
            ['a compressed character with a wrong checksum', () => brokenGzip(RisuSaveType.CHARACTER_WITH_CHAT, 'char-broken'), 1],
        ])('rejects %s, or counts it when a damaged one may be skipped', async (_case, save, skipped) => {
            const bytes = await save()
            const rejected = decodeRisuSave(bytes)
            await expect(rejected).rejects.toMatchObject({ name: 'RisuSaveDamagedError' })
            await expect(rejected).rejects.not.toThrow(/Private/)

            const losses = noRestoreLosses()
            await expect(decodeRisuSave(bytes, { losses, skipDamaged: true })).resolves.toMatchObject({ characters: [kept] })
            expect(losses).toEqual({ ...noRestoreLosses(), damaged: skipped })
        })

        it.each([
            ['a compressed root with a wrong checksum', () => brokenGzip(RisuSaveType.ROOT, 'root')],
            ['a root that is not an object', () => blockRisuSave([RisuSaveType.ROOT, 'root', []], keptBlock)],
            ['a save without a root', async () => new Uint8Array([...magicRisuSaveHeader, ...await encodeRisuSaveBlock({
                compression: false, type: RisuSaveType.CHARACTER_WITH_CHAT, name: 'char-kept', data: JSON.stringify(kept) })])],
            ['modules that are not JSON', () => blockRisuSave(keptBlock, [RisuSaveType.MODULES, 'modules', '[{'])],
            ['presets that are not a list', () => blockRisuSave(keptBlock, [RisuSaveType.BOTPRESET, 'preset', {}])],
            ['a last block cut short', async () => (await blockRisuSave(keptBlock, [RisuSaveType.CHAT, 'chat-char-kept-chat-1', splitChat])).slice(0, -1)],
            ['a last block cut inside its header', async () => new Uint8Array([...await blockRisuSave(keptBlock), RisuSaveType.CHAT, 0, 4, 99])],
        ])('rejects %s, even when a damaged character may be skipped', async (_case, save) => {
            await expect(decodeRisuSave(await save(), { skipDamaged: true })).rejects.toMatchObject({ name: 'RisuSaveDamagedError' })
        })

        it('opens a save without any character as an empty list', async () => {
            await expect(decodeRisuSave(await blockRisuSave())).resolves.toMatchObject({ characters: [] })
        })

        it('counts unsupported blocks, unavailable remote files and blocks only the directory names', async () => {
            const losses = noRestoreLosses()
            await expect(decodeRisuSave(await blockRisuSave(
                [RisuSaveType.ROOT, 'root', { __directory: ['char-kept', 'char-lost', 'char-remote'] }],
                keptBlock,
                [RisuSaveType.PLUGIN_STORAGE_META, 'kv:synthetic', {}],
                [99 as RisuSaveType, 'future', {}],
                [RisuSaveType.REMOTE, 'char-remote', { v: 1, type: RisuSaveType.CHARACTER_WITH_CHAT, name: 'char-remote' }],
            ), { losses })).resolves.toMatchObject({ characters: [kept] })
            expect(losses).toEqual({ ...noRestoreLosses(), data: 2, remote: 1, missing: 1 })
        })

        it.each([
            [RisuSaveType.BOTPRESET, 'preset'], [RisuSaveType.MODULES, 'modules'], [RisuSaveType.PLUGINS, 'plugins'],
            [RisuSaveType.LOADOUTS, 'loadouts'], [RisuSaveType.PLUGIN_STORAGE, 'pluginStorage'],
        ])('accepts the empty or null block a database without that part gets (type %s, %s)', async (type, name) => {
            for (const absent of ['', null]) {
                const losses = noRestoreLosses()
                await expect(decodeRisuSave(await blockRisuSave([type, name, absent], keptBlock), { losses }))
                    .resolves.toMatchObject({ characters: [kept] })
                expect(losses).toEqual(noRestoreLosses())
            }
        })
    })

    it('streams deterministic bytes for the same revision', async () => {
        const store = new IndexedDbPersistentDataStore(
            'risu-save-deterministic-export',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))

        const first = await concatenate(streamRisuSaveFromStore(store, imported.revision))
        const second = await concatenate(streamRisuSaveFromStore(store, imported.revision))

        expect(second).toEqual(first)
    })

    it('releases its temporary lease when iteration is cancelled', async () => {
        const indexedDB = new IDBFactory()
        const databaseName = 'risu-save-cancelled-export'
        const store = new IndexedDbPersistentDataStore(databaseName, indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const iterator = streamRisuSaveFromStore(store, imported.revision)[Symbol.asyncIterator]()

        await iterator.next()
        expect(await snapshotLeases(indexedDB, databaseName)).toHaveLength(1)
        await iterator.return?.(undefined)

        expect(await snapshotLeases(indexedDB, databaseName)).toEqual([])
    })

    it('exports a flushed pinned revision instead of released live message arrays', async () => {
        const indexedDB = new IDBFactory()
        const databaseName = 'risu-save-flushed-pinned-export'
        const store = new IndexedDbPersistentDataStore(databaseName, indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        let revision = imported.revision
        const liveDatabase = structuredClone(risuSaveFixtureDatabase)
        liveDatabase.characters[0].chats[0].message = []
        const capturePersistentMutationToken = vi.fn(async () => {
            const root = await store.readRoot()
            revision = (await store.commit({
                expectedRevision: revision,
                root: { ...root.value, username: 'Flushed User' },
            })).revision
            return { revision, mutationGeneration: 7 }
        })

        const exported = await withFlushedRisuSaveExport({
            store,
            capturePersistentMutationToken,
        }, 'local-backup', async (pinned) => {
            expect(pinned.mutationGeneration).toBe(7)
            expect(pinned.reader.revision).toBe(revision)
            const ids: string[] = []
            for await (const record of iteratePinnedCharacters(pinned.reader)) {
                ids.push(record.summary.id)
            }
            expect(ids).toEqual(
                risuSaveFixtureDatabase.characters.map((character) => character.chaId),
            )
            const snapshot = await pinned.materializeDatabase()
            expect(snapshot.characters[0].chats[0].message).toEqual(
                risuSaveFixtureDatabase.characters[0].chats[0].message,
            )
            expect(snapshot.characters[0].chats[0].message).not.toEqual(
                liveDatabase.characters[0].chats[0].message,
            )
            return pinned.collectBytes()
        })

        expect(capturePersistentMutationToken).toHaveBeenCalledWith('local-backup')
        expect((await decodeRisuSave(exported)).username).toBe('Flushed User')
        expect((await decodeRisuSave(exported)).characters[0].chats[0].message).toEqual(
            risuSaveFixtureDatabase.characters[0].chats[0].message,
        )
        expect(await snapshotLeases(indexedDB, databaseName)).toEqual([])
    })

    it('releases a flushed export lease when the backup fails', async () => {
        const indexedDB = new IDBFactory()
        const databaseName = 'risu-save-failed-pinned-export'
        const store = new IndexedDbPersistentDataStore(databaseName, indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const error = new Error('backup failed')

        await expect(withFlushedRisuSaveExport({
            store,
            capturePersistentMutationToken: vi.fn(async () => ({
                revision: imported.revision,
                mutationGeneration: 0,
            })),
        }, 'drive-backup', async (pinned) => {
            await pinned.materializeDatabase()
            throw error
        })).rejects.toBe(error)

        expect(await snapshotLeases(indexedDB, databaseName)).toEqual([])
    })

    it('preserves the export failure when lease cleanup also fails', async () => {
        const exportError = new Error('export failed')
        const releaseError = new Error('lease cleanup failed')
        const release = vi.fn()
            .mockRejectedValueOnce(releaseError)
            .mockResolvedValueOnce(undefined)
        const lease = createLeaseStub({ release })
        const store = { acquireRevision: vi.fn(async () => lease) }

        await expect(withFlushedRisuSaveExport({
            store: store as never,
            capturePersistentMutationToken: vi.fn(async () => ({
                revision: 4,
                mutationGeneration: 9,
            })),
        }, 'local-backup', async () => {
            throw exportError
        })).rejects.toBe(exportError)

        expect(release).toHaveBeenCalledTimes(2)
    })

    it('preserves a streaming export failure when lease cleanup also fails', async () => {
        const exportError = new Error('stream failed')
        const release = vi.fn()
            .mockRejectedValueOnce(new Error('lease cleanup failed'))
            .mockResolvedValueOnce(undefined)
        const lease = createLeaseStub({
            readRoot: vi.fn(async () => {
                throw exportError
            }),
            release,
        })
        const store = { acquireRevision: vi.fn(async () => lease) }

        await expect(concatenate(streamRisuSaveFromStore(
            store as never,
            4,
        ))).rejects.toBe(exportError)
        expect(release).toHaveBeenCalledTimes(2)
    })

    it('rejects a reader whose root reports a different revision before yielding bytes', async () => {
        const lease = createLeaseStub({
            revision: 4,
            readRoot: vi.fn(async () => ({ revision: 5, value: {} as PersistentRoot })),
        })
        const iterator = streamRisuSaveFromLease(lease)[Symbol.asyncIterator]()

        await expect(iterator.next()).rejects.toThrow('Root returned revision 5, expected 4')
    })

    it('counts characters from the pinned catalog without materializing the database', async () => {
        const store = new IndexedDbPersistentDataStore(
            'risu-save-pinned-character-count',
            new IDBFactory(),
            IDBKeyRange,
        )
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const materialize = vi.spyOn(store, 'materializeDatabase').mockRejectedValue(
            new Error('character count must use the pinned catalog'),
        )

        const count = await withFlushedRisuSaveExport({
            store,
            capturePersistentMutationToken: vi.fn(async () => ({
                revision: imported.revision,
                mutationGeneration: 0,
            })),
        }, 'sync-conflict-backup', (pinned) => pinned.countCharacters())

        expect(count).toBe(risuSaveFixtureDatabase.characters.length)
        expect(materialize).not.toHaveBeenCalled()
    })

    it('exposes the native file boundary only for a native-capable pinned lease', async () => {
        const release = vi.fn(async () => undefined)
        const lease = createLeaseStub(
            { revision: 12, release },
            { [nativePersistentRevisionLease]: 'native-lease-12' },
        )
        const store = {
            acquireRevision: vi.fn(async () => lease),
        }

        await withFlushedRisuSaveExport({
            store: store as never,
            capturePersistentMutationToken: vi.fn(async () => ({
                revision: 12,
                mutationGeneration: 0,
            })),
        }, 'local-backup', async (pinned) => {
            expect(pinned.withNativeFile).toBeTypeOf('function')
        })

        expect(store.acquireRevision).toHaveBeenCalledWith(12)
        expect(release).toHaveBeenCalledOnce()
    })

    it('rejects a stale revision before yielding any bytes', async () => {
        const indexedDB = new IDBFactory()
        const databaseName = 'risu-save-stale-export'
        const store = new IndexedDbPersistentDataStore(databaseName, indexedDB, IDBKeyRange)
        await store.open()
        const imported = await store.replaceFromDatabase(structuredClone(risuSaveFixtureDatabase))
        const iterator = streamRisuSaveFromStore(store, imported.revision - 1)[Symbol.asyncIterator]()

        await expect(iterator.next()).rejects.toBeInstanceOf(RevisionConflictError)
        expect(await snapshotLeases(indexedDB, databaseName)).toEqual([])
    })
})
