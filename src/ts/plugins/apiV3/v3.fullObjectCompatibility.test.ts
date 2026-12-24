import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../storage/database.svelte'

const fixture = vi.hoisted(() => ({
    api: null as Record<string, (...args: any[]) => any> | null,
    selectedIndex: 0,
    databaseAccessDependencies: null as null | { getSelectedCharacterId(): string | null },
    pluginPermissionReads: vi.fn(),
    readImage: vi.fn(),
    permissionValues: new Map<string, unknown>(),
    replacers: new Map<string, Set<Function>>(),
    listeners: new Set<Function>(),
    scopedAccess: {
        getFullObjectSnapshotStream: async (target: { characterIndex?: number; chatIndex?: number }, context: unknown) => {
            const access = fixture.scopedAccess
            const value = await (target.characterIndex === undefined
                ? access.getCurrentCharacter(context)
                : target.chatIndex === undefined
                    ? access.getCharacterFromIndex(target.characterIndex, context)
                    : access.getChatFromIndex(target.characterIndex, target.chatIndex, context))
            return value
        },
        getCurrentCharacter: vi.fn(),
        getCharacterFromIndex: vi.fn(),
        getChatFromIndex: vi.fn(),
        setCurrentCharacter: vi.fn(),
        setCharacterToIndex: vi.fn(),
        setChatToIndex: vi.fn(),
        setDatabase: vi.fn(),
        setDatabaseLite: vi.fn(),
        patchDatabase: vi.fn(),
        getDatabaseSnapshot: vi.fn(),
        getDatabaseSnapshotStream: vi.fn(),
    },
    database: {
        characters: [
            {
                type: 'character', chaId: 'active', name: 'Active', chatPage: 0,
                chats: [{ id: 'active-chat', name: 'Live', message: [{ role: 'char', data: 'a' }] }],
            },
            {
                type: 'character', chaId: 'trashed', name: 'Trash', trashTime: 1, chatPage: 0,
                chats: [{ id: 'trash-chat', name: 'Trash chat', message: [{ role: 'user', data: 'b' }] }],
            },
        ],
        plugins: [{ name: 'contract-plugin', script: '' }],
    } as unknown as Database,
}))

vi.mock('../plugins.svelte', async () => {
    const host = await import('./v3Host.testSupport')
    const apis = host.v2PluginApis({
        getChar: () => {
            const character = fixture.database.characters[fixture.selectedIndex]
            return character === undefined ? undefined : structuredClone(character)
        },
        setChar: (character: Database['characters'][number]) => {
            if (fixture.database.characters[fixture.selectedIndex]) {
                fixture.database.characters[fixture.selectedIndex] = character
            }
        },
        addRisuChatListener: (_mode: string, listener: Function) => fixture.listeners.add(listener),
        removeRisuChatListener: (_mode: string, listener: Function) => fixture.listeners.delete(listener),
        getArg: (arg: string) => { const [name, key] = arg.split('::'); return fixture.database.plugins.find((plugin) => plugin.name === name)?.realArg[key] },
        setArg: (arg: string, value: string) => { const [name, key] = arg.split('::'); const plugin = fixture.database.plugins.find((plugin) => plugin.name === name); if (plugin) plugin.realArg[key] = value },
        addRisuReplacer: (name: string, callback: Function) => { const callbacks = fixture.replacers.get(name) ?? new Set(); callbacks.add(callback); fixture.replacers.set(name, callbacks) },
        removeRisuReplacer: (name: string, callback: Function) => fixture.replacers.get(name)?.delete(callback),
        safeLocalStorage: {
            getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn(), clear: vi.fn(),
            key: vi.fn(), keys: vi.fn(), length: vi.fn(),
        },
        readImage: fixture.readImage,
    })
    return host.pluginsModule({
        getV2PluginAPIs: () => apis,
        pluginV2: { providers: new Map(), providerOptions: new Map() },
    })
})
vi.mock('./factory', async () => (await import('./v3Host.testSupport')).sandboxHostModule((api) => { fixture.api = api }))
vi.mock('src/ts/storage/database.svelte', async () => (await import('./v3Host.testSupport')).databaseModule({
    read: () => fixture.database,
    write: (database) => { fixture.database = database },
    selectedIndex: () => fixture.selectedIndex,
}))
vi.mock('../pluginSafeClass', async () => (await import('./v3Host.testSupport')).pluginSafeClassModule())
vi.mock('src/ts/stores.svelte', async () => (await import('./v3Host.testSupport')).storesModule({
    read: () => fixture.database,
    write: (database) => { fixture.database = database },
    selectedIndex: () => fixture.selectedIndex,
}))
vi.mock('src/ts/alert', async () => (await import('./v3Host.testSupport')).alertModule())
vi.mock('src/ts/util', async () => (await import('./v3Host.testSupport')).utilModule())
vi.mock('src/ts/globalApi.svelte', () => ({ checkCharOrder: vi.fn(), forageStorage: {}, getFetchLogs: vi.fn() }))
vi.mock('src/ts/gui/colorscheme', async () => (await import('./v3Host.testSupport')).colorschemeModule())
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'web', os: 'windows' }))
vi.mock('src/ts/process/mcp/pluginmcp', async () => (await import('./v3Host.testSupport')).pluginMcpModule())
vi.mock('src/ts/process/files/inlays', async () => (await import('./v3Host.testSupport')).inlaysModule())
vi.mock('src/ts/translator/translator', async () => (await import('./v3Host.testSupport')).translatorModule())
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule({ hasher: vi.fn(async (bytes: Uint8Array) => 'hash:' + new TextDecoder().decode(bytes)) }))
vi.mock('localforage', async () => (await import('../localforage.testSupport')).localforageModule(fixture.permissionValues, { getItem: fixture.pluginPermissionReads }))
vi.mock('src/ts/process/index.svelte', async () => (await import('./v3Host.testSupport')).processIndexModule())
vi.mock('src/ts/model/modellist', async () => (await import('./v3Host.testSupport')).modellistModule())
vi.mock('src/ts/process/request/request', async () => (await import('./v3Host.testSupport')).requestModule())
vi.mock('src/ts/process/modules', async () => (await import('./v3Host.testSupport')).modulesModule())
vi.mock('src/ts/process/transformers', async () => (await import('./v3Host.testSupport')).transformersModule())
vi.mock('src/ts/process/ttsHooks', async () => (await import('./v3Host.testSupport')).ttsHooksModule())
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async () => (await import('./v3Host.testSupport')).persistentRuntimeModule())
vi.mock('../pluginDatabaseAccess', async () => (await import('./v3Host.testSupport')).pluginDatabaseAccessModule({
    createProductionPluginDatabaseAccess: vi.fn((dependencies) => {
        fixture.databaseAccessDependencies = dependencies
        return fixture.scopedAccess
    }),
}))

import { executePluginV3, loadV3Plugins, resetAllPluginPermissions, customV3ProviderMetaStore } from './v3.svelte'
import { alertConfirm, alertPluginPermissions } from 'src/ts/alert'
import { createInlayFromData, getInlayAsset } from 'src/ts/process/files/inlays'
import { runEmbedding } from 'src/ts/process/transformers'
import { attachPluginReadProvenance, getPluginReadToken } from '../pluginReadBaselines'
import { applyDatabasePatch } from './databaseFieldAccess'
import { customProviderStore, pluginV2 } from '../plugins.svelte'
import { get } from 'svelte/store'
import { getPluginPermissionStore } from 'src/ts/storage/nativePluginPermissions'
import { pluginPermissionMethods, type PluginPermission } from './pluginPermissionUses'
import { language } from 'src/lang'
import { linkPluginQueryAbortSignals } from '../pluginDatabaseAccess'

function resetDatabase(): void {
    fixture.database = {
        characters: [
            {
                type: 'character', chaId: 'active', name: 'Active', chatPage: 0,
                chats: [{ id: 'active-chat', name: 'Live', message: [{ role: 'char', data: 'a' }] }],
            },
            {
                type: 'character', chaId: 'trashed', name: 'Trash', trashTime: 1, chatPage: 0,
                chats: [{ id: 'trash-chat', name: 'Trash chat', message: [{ role: 'user', data: 'b' }] }],
            },
        ],
        plugins: [{ name: 'contract-plugin', script: '' }],
    } as unknown as Database
}

describe('Plugin v3 full-object access routing', () => {
    let pluginName = ''
    beforeEach(async () => {
        vi.clearAllMocks()
        resetDatabase()
        fixture.api = null
        fixture.selectedIndex = 0
        fixture.listeners.clear()
        fixture.scopedAccess.getCurrentCharacter.mockReset()
        fixture.scopedAccess.getCharacterFromIndex.mockReset()
        fixture.scopedAccess.getChatFromIndex.mockReset()
        fixture.scopedAccess.setCurrentCharacter.mockReset()
        fixture.scopedAccess.setCharacterToIndex.mockReset()
        fixture.scopedAccess.setChatToIndex.mockReset()
        fixture.scopedAccess.setDatabase.mockReset()
        fixture.scopedAccess.setDatabaseLite.mockReset()
        fixture.scopedAccess.patchDatabase.mockReset()
        fixture.permissionValues.clear()
        vi.mocked(alertConfirm).mockResolvedValue(true)
        pluginName = `contract-plugin-${crypto.randomUUID()}`
        await executePluginV3({ name: pluginName, script: '' } as any)
    })

    it('routes getters through scoped access', async () => {
        const active = structuredClone(fixture.database.characters[0])
        const trashed = structuredClone(fixture.database.characters[1])
        fixture.scopedAccess.getCurrentCharacter.mockResolvedValue(active)
        fixture.scopedAccess.getCharacterFromIndex.mockResolvedValue(trashed)
        fixture.scopedAccess.getChatFromIndex.mockResolvedValue(trashed.chats[0])
        const api = fixture.api!

        await expect(api.getCharacter()).resolves.toMatchObject({ chaId: 'active' })
        await expect(api.getCharacterFromIndex(1)).resolves.toMatchObject({ chaId: 'trashed' })
        await expect(api.getChatFromIndex(1, 0)).resolves.toMatchObject({ id: 'trash-chat' })

        expect(fixture.pluginPermissionReads).not.toHaveBeenCalledWith(
            expect.stringContaining('_db'),
        )

        expect(fixture.scopedAccess.getCurrentCharacter.mock.calls[0][0]).toMatchObject({
            pluginName: expect.stringContaining('contract-plugin-'),
            signal: expect.any(AbortSignal),
        })
        expect(fixture.scopedAccess.getCharacterFromIndex).toHaveBeenCalledWith(
            1,
            expect.objectContaining({ pluginName: expect.stringContaining('contract-plugin-') }),
        )
        expect(fixture.scopedAccess.getChatFromIndex).toHaveBeenCalledWith(
            1,
            0,
            expect.objectContaining({ pluginName: expect.stringContaining('contract-plugin-') }),
        )
    })

    it('resolves a selected character independently of conversation validity', async () => {
        fixture.scopedAccess.getCurrentCharacter.mockResolvedValue(
            structuredClone(fixture.database.characters[0]),
        )
        await fixture.api!.getCharacter()
        fixture.database.characters[0].chats = []
        fixture.database.characters[0].chatPage = 99

        expect(fixture.databaseAccessDependencies?.getSelectedCharacterId()).toBe('active')
    })

    it('routes setters through scoped access', async () => {
        const api = fixture.api!
        const character = structuredClone(fixture.database.characters[1])
        const chat = structuredClone(fixture.database.characters[1].chats[0])

        await api.setChar(character)
        await api.setCharacter(character)
        await api.setCharacterToIndex(1, character)
        await api.setChatToIndex(1, 0, chat)

        expect(fixture.scopedAccess.setCurrentCharacter).toHaveBeenCalledTimes(2)
        expect(fixture.scopedAccess.setCurrentCharacter).toHaveBeenCalledWith(
            character,
            expect.objectContaining({ pluginName: expect.stringContaining('contract-plugin-') }),
        )
        expect(fixture.scopedAccess.setCharacterToIndex).toHaveBeenCalledWith(
            1,
            character,
            expect.objectContaining({ pluginName: expect.stringContaining('contract-plugin-') }),
        )
        expect(fixture.scopedAccess.setChatToIndex).toHaveBeenCalledWith(
            1,
            0,
            chat,
            expect.objectContaining({ pluginName: expect.stringContaining('contract-plugin-') }),
        )
        expect(fixture.database.characters[1].name).toBe('Trash')
        expect(fixture.pluginPermissionReads).not.toHaveBeenCalledWith(
            expect.stringMatching(/_db$/),
        )
    })

    it.each([true, false])('asks for dbWrite once across concurrent and later writes and honors the answer (%s)', async (granted) => {
        vi.mocked(alertConfirm).mockResolvedValue(granted)
        const api = fixture.api!
        const character = structuredClone(fixture.database.characters[1])
        const writes = fixture.scopedAccess

        await Promise.all([
            expect(api.setChar(character)).resolves.toBeUndefined(),
            expect(api.setCharacter(character)).resolves.toBeUndefined(),
        ])
        await expect(api.setCharacterToIndex(1, character)).resolves.toBeUndefined()
        await expect(api.setChatToIndex(1, 0, character.chats[0])).resolves.toBeUndefined()
        await expect(api.setDatabase({ username: 'synthetic' })).resolves.toBeUndefined()
        await expect(api.setDatabaseLite({ username: 'synthetic' })).resolves.toBeUndefined()

        expect(alertConfirm).toHaveBeenCalledOnce()
        expect(alertConfirm).toHaveBeenCalledWith(language.dbWriteConsent.replace('{}', pluginName))
        expect([
            writes.setCurrentCharacter, writes.setCharacterToIndex, writes.setChatToIndex,
            writes.setDatabase, writes.setDatabaseLite,
        ].map((write) => write.mock.calls.length)).toEqual(granted ? [2, 1, 1, 1, 1] : [0, 0, 0, 0, 0])
    })

    it.each([true, false])('asks for inlay before createInlay writes, and writes only when it is granted (%s)', async (granted) => {
        vi.mocked(alertConfirm).mockResolvedValue(granted)
        vi.mocked(createInlayFromData).mockResolvedValue('created-inlay')
        const api = fixture.api!
        const bytes = Uint8Array.of(1, 2, 3)

        await expect(api.createInlay(new ArrayBuffer(3))).rejects.toThrow('data must be a Uint8Array or an image data URI string')
        expect(alertConfirm).not.toHaveBeenCalled()

        await expect(api.createInlay(bytes, { name: 'generated.png' })).resolves.toBe(granted ? 'created-inlay' : null)
        expect(alertConfirm).toHaveBeenCalledWith(language.inlayPermissionConsent.replace('{}', pluginName))
        expect(vi.mocked(createInlayFromData).mock.calls).toEqual(granted ? [[bytes, 'generated.png', expect.any(AbortSignal)]] : [])
        if (granted) {
            // The write is told to stop when the plugin unloads.
            const signal = vi.mocked(createInlayFromData).mock.calls[0][2]!
            expect(signal.aborted).toBe(false)
            await loadV3Plugins([])
            expect(signal.aborted).toBe(true)
        }
    })

    it('rejects risunestPatchConversation when dbWrite is declined', async () => {
        vi.mocked(alertConfirm).mockResolvedValue(false)
        vi.mocked(linkPluginQueryAbortSignals).mockImplementation(() => ({ signal: new AbortController().signal, dispose() {} }))

        await expect(fixture.api!.risunestPatchConversation({
            characterId: 'active',
            conversationId: 'active-chat',
            mutationId: 'declined',
            messages: [{ index: 0, messageId: 'm0', set: { __tr: 'text' } }],
        })).rejects.toThrow('Conversation patches require the dbWrite permission')

        expect(alertConfirm).toHaveBeenCalledOnce()
        expect(alertConfirm).toHaveBeenCalledWith(language.dbWriteConsent.replace('{}', pluginName))
    })

    it.each([['all'], [['characters']], [['maxContext']]] as const)('answers getDatabase(%j) with null and reads nothing when db is declined', async (includeOnly) => {
        vi.mocked(alertConfirm).mockResolvedValue(false)

        await expect(fixture.api!.getDatabase(includeOnly as any)).resolves.toBeNull()

        expect(alertConfirm).toHaveBeenCalledWith(language.getFullDatabaseConsent.replace('{}', pluginName))
        expect(fixture.scopedAccess.getDatabaseSnapshot).not.toHaveBeenCalled()
        expect(fixture.scopedAccess.getDatabaseSnapshotStream).not.toHaveBeenCalled()
    })

    it('refuses a malformed getDatabase filter before it asks for permission', async () => {
        await expect(fixture.api!.getDatabase('all', { include: { aiModel: ['name'] } })).rejects.toThrow('getDatabase cannot filter "aiModel": it is not one of the allowed database keys')
        expect(alertConfirm).not.toHaveBeenCalled()
    })

    const testOperation = { op: 'test', path: ['customCSS'], value: '' }, replaceOperation = { op: 'replace', path: ['customCSS'], value: 'edited' }
    it.each([
        ['db', [testOperation, replaceOperation], ['db']],
        ['dbWrite', [testOperation, replaceOperation], ['db', 'dbWrite']],
        ['dbWrite', [replaceOperation], ['dbWrite']],
        [null, [testOperation, replaceOperation], ['db', 'dbWrite']],
        [null, [replaceOperation], ['dbWrite']],
    ] as const)('answers patchDatabase with whether it may write, and asks to read only for a test (declined=%s, %j)', async (declined, operations, asked) => {
        const consents = { db: language.getFullDatabaseConsent.replace('{}', pluginName), dbWrite: language.dbWriteConsent.replace('{}', pluginName) }
        vi.mocked(alertConfirm).mockImplementation(async (message) => declined === null || message !== consents[declined])

        await expect(fixture.api!.patchDatabase(operations)).resolves.toBe(declined === null)

        expect(vi.mocked(alertConfirm).mock.calls.map(([message]) => message)).toEqual(asked.map((permission) => consents[permission]))
        expect(fixture.scopedAccess.patchDatabase.mock.calls.map(([received]) => received)).toEqual(declined === null ? [operations] : [])
    })

    it('keeps the installed plugins and the storage index out of a patch', async () => {
        await fixture.api!.patchDatabase([replaceOperation])
        const { readOnlyPaths } = fixture.scopedAccess.patchDatabase.mock.calls[0][1]
        for (const path of [['plugins'], ['pluginCustomStorage', '_coldpluginIndex'], ['pluginCustomStorage', '_coldplugin']]) {
            expect(() => applyDatabasePatch({ plugins: [], pluginCustomStorage: {} }, [{ op: 'replace', path, value: 'edited' }],
                { allowedKeys: ['plugins', 'pluginCustomStorage'], readOnlyPaths })).toThrow('is read-only')
        }
    })

    it.each(['setDatabase', 'setDatabaseLite'] as const)('leaves a key that was read in part out of %s, and keeps the rest of the read', async (method) => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
        const partial = { characters: [{ chaId: 'active' }], customCSS: 'edited', __partialKeys: ['characters'] }
        attachPluginReadProvenance(partial, [{ path: [], token: 'read' }])
        fixture.scopedAccess[method].mockImplementation(async (database: object) => {
            expect(database).toEqual({ customCSS: 'edited' })
            expect(getPluginReadToken(database)).toBe('read')
            attachPluginReadProvenance(database, [{ path: [], token: 'saved' }])
        })

        await fixture.api![method](partial)

        expect(fixture.scopedAccess[method]).toHaveBeenCalledOnce()
        expect(getPluginReadToken(partial)).toBe('saved')
        expect(warn).toHaveBeenCalledWith(`Plugin "${pluginName}" attempted to write field-filtered "characters" using ${method}. The change was ignored. Use patchDatabase for partial updates.`)
    })
})


describe('Plugin v3 runtime consent and ownership', () => {
    beforeEach(async () => {
        await loadV3Plugins([])
        fixture.permissionValues.clear()
        fixture.pluginPermissionReads.mockImplementation(async (key: string) => fixture.permissionValues.get(key) ?? null)
        vi.mocked(alertConfirm).mockReset().mockResolvedValue(true)
        vi.mocked(alertPluginPermissions).mockReset()
        fixture.scopedAccess.setDatabaseLite.mockReset()
        fixture.replacers.clear()
        fixture.database.plugins = [
            { name: 'owner', script: 'original', realArg: { marker: 'own' } },
            { name: 'other', script: 'other-code', realArg: { marker: 'foreign' } },
        ] as any
    })
    afterEach(async () => { await loadV3Plugins([]); vi.restoreAllMocks() })
    const permissionItems = Object.entries(language.risuNest.pluginPermissions.items) as [PluginPermission, { label: string }][]
    const permissionOf = (label: string) => permissionItems.find(([, item]) => item.label === label)![0]
    function answerPrompts(allows: (permission: PluginPermission) => boolean) {
        vi.mocked(alertPluginPermissions).mockImplementationOnce(async ({ permissions }) =>
            permissions.map(({ label }) => allows(permissionOf(label))))
    }
    /** The plugin and the permissions each combined prompt listed. */
    const prompts = () => vi.mocked(alertPluginPermissions).mock.calls.map(([{ pluginName, permissions }]) =>
        ({ [pluginName]: permissions.map(({ label }) => permissionOf(label)) }))
    async function start(name = 'owner', script = 'original') {
        await executePluginV3({ name, script } as any)
        return fixture.api!
    }

    it('binds deprecated arguments to the executing owner', async () => {
        const api = await start()
        expect(api.getArg('owner::marker')).toBe('own')
        api.setArg('owner::marker', 'updated')
        expect(api.getArg('owner::marker')).toBe('updated')
        expect(api.getArg('other::marker')).toBeUndefined()
        api.setArg('other::marker', 'stolen')
        expect(fixture.database.plugins[1].realArg.marker).toBe('foreign')
    })

    it('hashes executing code rather than a mutable installed record', async () => {
        const api = await start()
        fixture.database.plugins[0].script = 'granted'
        fixture.permissionValues.set('hash:granted_mainDom', true)
        vi.mocked(alertConfirm).mockResolvedValue(false)
        expect(await api.requestPluginPermission('mainDom')).toBe(false)
        expect(alertConfirm).toHaveBeenCalledOnce()
    })

    it('requires a fresh grant when the same name executes changed source', async () => {
        const first = await start()
        expect(await first.requestPluginPermission('mainDom')).toBe(true)
        await loadV3Plugins([])
        const next = await start('owner', 'changed')
        expect(await next.requestPluginPermission('mainDom')).toBe(true)
        expect(alertConfirm).toHaveBeenCalledTimes(2)
    })

    it('waits for an in-flight reset before reading grants into a new epoch', async () => {
        const api = await start()
        await api.requestPluginPermission('mainDom')
        const store = getPluginPermissionStore()
        const original = store.clearAll.bind(store)
        let release!: () => void
        const gate = new Promise<void>((resolve) => { release = resolve })
        const clear = vi.spyOn(store, 'clearAll').mockImplementation(async () => { await gate; await original() })
        const reset = resetAllPluginPermissions()
        await vi.waitFor(() => expect(clear).toHaveBeenCalledOnce())
        let settled = false
        const permission = api.requestPluginPermission('mainDom').then((value) => { settled = true; return value })
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(settled).toBe(false)
        release()
        await reset
        expect(await permission).toBe(true)
        expect(alertConfirm).toHaveBeenCalledTimes(2)
    })

    it('keeps concurrent answers separate by plugin and permission', async () => {
        const owner = await start()
        const other = await start('other', 'other-code')
        vi.mocked(alertConfirm).mockImplementation(async message => message === language.dbWriteConsent.replace('{}', 'owner'))
        expect(await Promise.all([
            owner.requestPluginPermission('db'),
            owner.requestPluginPermission('dbWrite'),
            other.requestPluginPermission('dbWrite'),
        ])).toEqual([false, true, false])
    })

    it('asks once for everything the code uses and keeps each answer', async () => {
        answerPrompts(permission => permission !== 'mainDom')
        const script = 'await risuai.getDatabase(); await risuai.getRootDocument(); await risuai.readInlay(id)'
        const first = await start('owner', script)
        expect(await first.requestPluginPermission('db')).toBe(true)
        expect(await first.getRootDocument()).toBeNull()
        expect(await first.requestPluginPermission('inlay')).toBe(true)
        expect(prompts()).toEqual([{ owner: ['db', 'mainDom', 'inlay'] }])

        // The next run keeps the grants, so only the denied permission is asked about again.
        await loadV3Plugins([])
        const next = await start('owner', script)
        expect(await next.requestPluginPermission('inlay')).toBe(true)
        expect(await next.requestPluginPermission('mainDom')).toBe(true)
        expect(alertPluginPermissions).toHaveBeenCalledOnce()
        expect(alertConfirm).toHaveBeenCalledExactlyOnceWith(language.mainDomAccessConsent.replace('{}', 'owner'))
    })

    it('keeps the other answers when one of them cannot be stored', async () => {
        const api = await start('owner', 'risuai.getDatabase(); risuai.getRootDocument(); risuai.readInlay(id)')
        const store = getPluginPermissionStore()
        const grant = store.grant.bind(store)
        vi.spyOn(store, 'grant').mockImplementation(async (hash, permission) => {
            if (permission === 'mainDom') throw new Error('save failed')
            await grant(hash, permission)
        })
        vi.spyOn(console, 'error').mockImplementation(() => {})
        answerPrompts(permission => permission !== 'inlay')
        expect(await api.requestPluginPermission('db')).toBe(true)
        expect(await api.requestPluginPermission('inlay')).toBe(false)
        expect(prompts()).toEqual([{ owner: ['db', 'mainDom', 'inlay'] }])

        // Only the unsaved grant is asked about again, and its failure reaches the call that needs it.
        await expect(api.requestPluginPermission('mainDom')).rejects.toThrow('save failed')
        expect(alertConfirm).toHaveBeenCalledExactlyOnceWith(language.mainDomAccessConsent.replace('{}', 'owner'))
    })

    it('asks again after an update whose grant is only partly stored', async () => {
        const first = await start()
        expect(await first.requestPluginPermission('db')).toBe(true)
        await loadV3Plugins([])

        const next = await start('owner', 'changed')
        vi.spyOn(getPluginPermissionStore(), 'recordGrant').mockRejectedValueOnce(new Error('save failed'))
        await expect(next.requestPluginPermission('db')).rejects.toThrow('save failed')
        vi.mocked(alertConfirm).mockResolvedValueOnce(false)
        expect(await next.requestPluginPermission('db')).toBe(false)
        expect(alertConfirm).toHaveBeenCalledTimes(3)
    })

    it('answers a call made while the prompt that lists its permission is open', async () => {
        const api = await start('owner', 'risuai.getDatabase(); risuai.getRootDocument()')
        let answer!: (allowed: boolean[]) => void
        vi.mocked(alertPluginPermissions).mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
        const database = api.requestPluginPermission('db')
        await vi.waitFor(() => expect(answer).toBeTypeOf('function'))
        const document = api.requestPluginPermission('mainDom')
        answer([true, false])
        expect(await Promise.all([database, document])).toEqual([true, false])
        expect(prompts()).toHaveLength(1)
        expect(alertConfirm).not.toHaveBeenCalled()
    })

    it('asks each plugin in a dialog of its own', async () => {
        const owner = await start()
        const other = await start('other', 'other-code')
        vi.mocked(alertConfirm).mockImplementationOnce(() => new Promise(() => {}))
        void owner.requestPluginPermission('db')
        await vi.waitFor(() => expect(alertConfirm).toHaveBeenCalledOnce())
        expect(await other.requestPluginPermission('db')).toBe(true)
        expect(alertConfirm).toHaveBeenLastCalledWith(language.getFullDatabaseConsent.replace('{}', 'other'))
    })

    it('names only methods the host offers', async () => {
        const api = await start()
        expect(Object.values(pluginPermissionMethods).flat().filter((method) => !Object.hasOwn(api, method))).toEqual([])
    })

    it('keeps a new question open when a pre-reset answer arrives', async () => {
        const api = await start()
        let previous!: (answer: boolean) => void
        let current!: (answer: boolean) => void
        vi.mocked(alertConfirm)
            .mockImplementationOnce(() => new Promise(resolve => { previous = resolve }))
            .mockImplementationOnce(() => new Promise(resolve => { current = resolve }))
            .mockResolvedValue(false)
        const before = api.requestPluginPermission('db')
        await vi.waitFor(() => expect(previous).toBeTypeOf('function'))
        await resetAllPluginPermissions()
        const after = api.requestPluginPermission('db')
        await vi.waitFor(() => expect(current).toBeTypeOf('function'))
        previous(true)
        expect(await before).toBe(false)

        const concurrent = api.requestPluginPermission('db')
        current(true)
        expect(await Promise.all([after, concurrent])).toEqual([true, true])
        expect(alertConfirm).toHaveBeenCalledTimes(2)
    })

    it('drops denied runtime decisions when the same name loads new code', async () => {
        vi.mocked(alertConfirm).mockResolvedValue(false)
        const first = await start()
        expect(await first.requestPluginPermission('mainDom')).toBe(false)
        expect(await first.requestPluginPermission('mainDom')).toBe(false)
        await loadV3Plugins([])
        vi.mocked(alertConfirm).mockResolvedValue(true)
        const next = await start('owner', 'changed')
        expect(await next.requestPluginPermission('mainDom')).toBe(true)
        expect(alertConfirm).toHaveBeenCalledTimes(2)
    })

    it.each(['db', 'dbWrite', 'embedding'])('honors periodic upfront %s grants across reload and rechecks at the deadline', async (permission) => {
        let now = 1000
        vi.spyOn(Date, 'now').mockImplementation(() => now)
        const first = await start()
        expect(await first.requestPluginPermission(permission)).toBe(true)
        await loadV3Plugins([])
        const next = await start()
        expect(await next.requestPluginPermission(permission)).toBe(true)
        expect(alertConfirm).toHaveBeenCalledOnce()
        now += 7 * 24 * 60 * 60 * 1000 - 1
        expect(await next.requestPluginPermission(permission)).toBe(true)
        expect(alertConfirm).toHaveBeenCalledOnce()
        now += 1
        expect(await Promise.all([
            next.requestPluginPermission(permission),
            next.requestPluginPermission(permission),
        ])).toEqual([true, true])
        expect(alertConfirm).toHaveBeenCalledTimes(2)
        await resetAllPluginPermissions()
        expect(await next.requestPluginPermission(permission)).toBe(true)
        expect(alertConfirm).toHaveBeenCalledTimes(3)
    })

    it('removes both replacer kinds and rejects registrations after unload', async () => {
        const api = await start()
        const callback = vi.fn()
        await api.addRisuReplacer('beforeRequest', callback)
        await api.addRisuReplacer('afterRequest', callback)
        expect(fixture.replacers.get('beforeRequest')?.size).toBe(1)
        await loadV3Plugins([])
        expect(fixture.replacers.get('beforeRequest')?.size).toBe(0)
        expect(fixture.replacers.get('afterRequest')?.size).toBe(0)
        const next = await start()
        let approve!: (value: boolean) => void
        await resetAllPluginPermissions()
        vi.mocked(alertConfirm).mockImplementation(() => new Promise((resolve) => { approve = resolve }))
        const pending = next.addRisuReplacer('beforeRequest', callback)
        await vi.waitFor(() => expect(approve).toBeTypeOf('function'))
        await loadV3Plugins([])
        approve(true)
        await pending
        expect(fixture.replacers.get('beforeRequest')?.size).toBe(0)
    })

    it('ends the writes waiting on a permission question when the plugin unloads', async () => {
        const api = await start()
        vi.mocked(createInlayFromData).mockClear()
        let answer!: (allowed: boolean) => void
        vi.mocked(alertConfirm).mockImplementationOnce(() => new Promise(resolve => { answer = resolve }))
        vi.mocked(linkPluginQueryAbortSignals).mockImplementation(() => ({ signal: new AbortController().signal, dispose() {} }))
        const write = api.setDatabaseLite({ username: 'synthetic' })
        const patch = api.risunestPatchConversation({
            characterId: 'active',
            conversationId: 'active-chat',
            mutationId: 'unloaded',
            messages: [{ index: 0, messageId: 'm0', set: { __tr: 'text' } }],
        })
        const inlay = api.createInlay(Uint8Array.of(1, 2, 3))
        await vi.waitFor(() => expect(alertConfirm).toHaveBeenCalledWith(language.dbWriteConsent.replace('{}', 'owner')))

        await loadV3Plugins([])

        await expect(write).resolves.toBeUndefined()
        await expect(patch).rejects.toThrow()
        await expect(inlay).resolves.toBeNull()
        answer(true)
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(fixture.permissionValues.size).toBe(0)
        expect(fixture.scopedAccess.setDatabaseLite).not.toHaveBeenCalled()
        expect(createInlayFromData).not.toHaveBeenCalled()
    })

    it('searches documents by similarity once embedding is allowed, counting a repeated document once', async () => {
        const api = await start()
        await expect(api.similaritySearchScored('cat', ['dog', 'cat', 'dog'])).resolves.toEqual([['cat', 1], ['dog', 0]])
        // The second search reads every vector from the cache.
        await expect(api.similaritySearchScored('dog', ['dog', 'cat', 'dog'])).resolves.toEqual([['dog', 1], ['cat', 0]])
        expect(alertConfirm).toHaveBeenCalledExactlyOnceWith(language.embeddingConsent.replace('{}', 'owner'))
    })

    it('answers embedding calls without a result or an argument error while embedding is declined', async () => {
        const api = await start()
        const index = await api.createEmbeddingIndex()
        await index.addText(['cat'])
        await resetAllPluginPermissions()
        vi.mocked(alertConfirm).mockResolvedValue(false)
        vi.mocked(runEmbedding).mockClear()

        await expect(api.similaritySearchScored(1, 'cat')).resolves.toEqual([])
        await expect(api.createEmbeddingIndex()).resolves.toBeNull()
        await expect(index.addText('dog')).resolves.toBeUndefined()
        await expect(index.similaritySearchScored(1)).resolves.toEqual([])
        expect(runEmbedding).not.toHaveBeenCalled()
    })

    it('names the embedding argument that has the wrong type', async () => {
        const api = await start()
        const index = await api.createEmbeddingIndex()
        await expect(api.similaritySearchScored(1, ['cat'])).rejects.toThrow('query must be a string')
        await expect(api.similaritySearchScored('cat', 'cat')).rejects.toThrow('documents must be an array of strings')
        await expect(api.similaritySearchScored('cat', ['cat', 1])).rejects.toThrow('documents must be an array of strings')
        await expect(index.addText('cat')).rejects.toThrow('texts must be an array of strings')
        await expect(index.addText(['cat', 1])).rejects.toThrow('texts must be an array of strings')
        await expect(index.similaritySearchScored(1)).rejects.toThrow('query must be a string')
    })

    it('keeps the texts of an embedding index between calls and holds each one once', async () => {
        const api = await start()
        const index = await api.createEmbeddingIndex()
        await index.addText(['cat', 'cat'])
        await expect(index.similaritySearchScored('cat')).resolves.toEqual([['cat', 1]])

        await index.addText(['cat'])
        await Promise.all([index.addText(['dog', 'cat dog']), index.addText(['cat dog', 'dog'])])
        await expect(index.similaritySearchScored('cat dog')).resolves.toEqual([['cat dog', 2], ['dog', 1], ['cat', 1]])
        await expect((await api.createEmbeddingIndex()).similaritySearchScored('cat')).resolves.toEqual([])
    })

    it('takes a text again after its embedding failed, without repeating the ones the index kept', async () => {
        const api = await start()
        await api.similaritySearchScored('cat', ['cat'])
        const index = await api.createEmbeddingIndex()
        vi.mocked(runEmbedding).mockRejectedValueOnce(new Error('embedding failed'))
        await expect(index.addText(['cat', 'dog'])).rejects.toThrow('embedding failed')

        await index.addText(['cat', 'dog'])
        await expect(index.similaritySearchScored('dog')).resolves.toEqual([['dog', 1], ['cat', 0]])
    })

    it('stops embedding when the plugin unloads', async () => {
        const api = await start()
        const index = await api.createEmbeddingIndex()
        await index.addText(['cat'])
        vi.mocked(runEmbedding).mockClear()
        const waiting: (() => void)[] = []
        const embed = async (texts: string[]) => {
            await new Promise<void>((resolve) => { waiting.push(resolve) })
            return texts.map(() => new Float32Array(3))
        }
        vi.mocked(runEmbedding).mockImplementationOnce(embed).mockImplementationOnce(embed)
        const search = api.similaritySearchScored('dog', ['dog'])
        const add = index.addText(['bird'])
        await vi.waitFor(() => expect(waiting).toHaveLength(2))

        await loadV3Plugins([])
        for (const resolve of waiting) resolve()

        await expect(search).rejects.toThrow()
        await expect(add).rejects.toThrow()
        await expect(index.similaritySearchScored('cat')).resolves.toEqual([])
        expect(runEmbedding).toHaveBeenCalledTimes(2)
    })

    it('replaces provider metadata and cleans up the currently owned registration', async () => {
        const api = await start()
        api.addProvider('provider', vi.fn(), { model: { name: 'First' } })
        api.addProvider('provider', vi.fn(), { model: { name: 'Latest' } })
        expect(get(customProviderStore)).toEqual(['provider'])
        expect(customV3ProviderMetaStore.filter((model) => model.id === 'pluginmodel:::provider').map((model) => model.name)).toEqual(['Latest'])
        await loadV3Plugins([])
        expect(get(customProviderStore)).toEqual([])
        expect(customV3ProviderMetaStore).toEqual([])
        expect(pluginV2.providerOptions.has('provider')).toBe(false)
        expect(pluginV2.providers.has('provider')).toBe(false)
    })

    it('reads assets and Inlays behind the app\'s own reads', async () => {
        const api = await start()
        await api.readImage('portrait.png')
        expect(fixture.readImage).toHaveBeenLastCalledWith('portrait.png', { background: true })
        await api.readInlay('inlay-id')
        expect(getInlayAsset).toHaveBeenLastCalledWith('inlay-id', { background: true })
    })
})
