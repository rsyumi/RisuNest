import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const activity = vi.hoisted(() => ({ idle: false, interruptible: true, changed: () => {}, startup: Promise.resolve(), refusals: 0 }))

// Version-gate unit tests isolate admission; actual write fences have runtime coverage.
vi.mock('../storage/persistentDataRuntime.svelte', async (original) => ({
    ...(await original<object>()),
    assertPersistentMutationAllowed: vi.fn(),
    getPersistentStorageAuthorityEpoch: vi.fn(() => 0),
}))

vi.mock('../storage/persistentDataStoreFactory', () => ({
    getPersistentDataStore: () => undefined,
}))
vi.mock('../parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('./apiV3/v3.svelte', () => ({
    loadV3Plugins: vi.fn(async () => true),
    customV3ProviderMetaStore: [],
    areV3PluginsIdle: () => activity.idle,
    canInterruptV3Plugins: () => activity.interruptible,
    prepareV3PluginsForReload: (interrupt?: boolean) => {
        // Plugin work that starts between the idle check and the admission refuses the reload.
        if (activity.refusals > 0) {
            activity.refusals--
            activity.idle = false
            return false
        }
        return activity.idle || (interrupt === true && activity.interruptible)
    },
    subscribeV3PluginActivity: (changed: () => void) => { activity.changed = changed; return () => {} },
    waitForV3PluginStartup: () => activity.startup,
}))

// The store module has to finish evaluating before the plugin graph pulls it in
// through the database module, otherwise its startup effect runs mid-cycle.
import { alertStore } from '../stores.svelte'
import * as alertModule from '../alert'
import { customV3ProviderMetaStore, loadV3Plugins } from './apiV3/v3.svelte'
import {
    getDatabase,
    setDatabaseLite,
    type Database,
} from '../storage/database.svelte'
import { importPlugin, loadPlugins, requestDefaultPluginReload, loadPluginsAfterAuthoritativeRestore, handlePluginInstallViaPlugin, applyPreparedPluginDatabaseUpdate, allowedDbKeys, cancelPluginReloadAfterSync, PLUGIN_SYNC_RELOAD_WAIT_LIMIT_MS, requestPluginReloadAfterSync, afterPluginsStarted, customProviderStore, type RisuPlugin } from './plugins.svelte'
import { pluginIdleScreen, pluginReloadInProgress, pluginReloadWaiting, recordUserInput } from './pluginReloadActivity'
import { doingChat } from '../process/generationState'
import { reserveUserGeneration } from '../process/userGeneration'
import { get } from 'svelte/store'

import { createPluginDatabaseAccess } from './pluginDatabaseAccess'
import { language } from 'src/lang'

let alertError: ReturnType<typeof vi.spyOn>

function makePlugin(name: string, version: RisuPlugin['version']): RisuPlugin {
    return {
        name,
        version,
        enabled: true,
        script: '',
        realArg: {},
        arguments: {},
        customLink: [],
        argMeta: {},
    }
}

beforeEach(() => {
    vi.restoreAllMocks()
    vi.mocked(loadV3Plugins).mockClear()
    alertError = vi.spyOn(alertModule, 'alertError').mockImplementation(() => {})
    setDatabaseLite({
        characters: [],
        botPresets: [],
        botPresetsId: 0,
        plugins: [],
    } as unknown as Database)
})

afterEach(() => { cancelPluginReloadAfterSync() })

describe('plugin API version gate', () => {
    it('restarts only supported enabled hosts and retains fresh provider registrations through the exact restore followup',async()=>{
        await loadPlugins()
        const meta=customV3ProviderMetaStore as unknown as Array<{name:string}>
        meta.push({name:'stale-provider'})
        const db=getDatabase()
        db.plugins=[makePlugin('modern','3.0'),{...makePlugin('disabled','3.0'),enabled:false},makePlugin('unsupported','2.1')]
        setDatabaseLite(db)
        vi.mocked(loadV3Plugins).mockClear()
        vi.mocked(loadV3Plugins).mockImplementationOnce(async plugins=>{meta.push({name:plugins[0].name}); return true})
        await loadPluginsAfterAuthoritativeRestore()
        expect(vi.mocked(loadV3Plugins).mock.calls.map(([plugins])=>plugins.map(plugin=>plugin.name))).toEqual([['modern']])
        expect(meta).toEqual([{name:'modern'}])
        await loadPluginsAfterAuthoritativeRestore(true)
        expect(loadV3Plugins).toHaveBeenCalledOnce()
        expect(meta).toEqual([{name:'modern'}])
    })

    it('loads only API 3.0 records and reports the stored older ones', async () => {
        const db = getDatabase()
        db.plugins = [makePlugin('legacy', '2.1'), makePlugin('modern', '3.0')]
        setDatabaseLite(db)

        await loadPlugins()

        expect(vi.mocked(loadV3Plugins)).toHaveBeenCalledTimes(1)
        expect(
            vi.mocked(loadV3Plugins).mock.calls[0][0].map((plugin) => plugin.name),
        ).toEqual(['modern'])
        expect(alertError).toHaveBeenCalledTimes(1)
        expect(alertError.mock.calls[0][0]).toContain('legacy')
        // The unsupported record is neither disabled nor removed.
        expect(
            getDatabase().plugins.map((plugin) => [plugin.name, plugin.enabled]),
        ).toEqual([
            ['legacy', true],
            ['modern', true],
        ])
    })

    it('reports unsupported content only once per session and notices changed scripts', async () => {
        const db = getDatabase()
        db.plugins = [makePlugin('deduplicated-legacy', '2.1')]
        setDatabaseLite(db)
        await loadPlugins()
        await loadPlugins()
        expect(alertError).toHaveBeenCalledTimes(1)
        getDatabase().plugins[0].script = 'changed script'
        await loadPlugins()
        expect(alertError).toHaveBeenCalledTimes(2)
    })

    it('loads without reporting when every enabled record is API 3.0', async () => {
        const db = getDatabase()
        db.plugins = [makePlugin('modern', '3.0')]
        setDatabaseLite(db)

        await loadPlugins()

        expect(alertError).not.toHaveBeenCalled()
        expect(
            vi.mocked(loadV3Plugins).mock.calls[0][0].map((plugin) => plugin.name),
        ).toEqual(['modern'])
    })

    it('refuses to install a bundle that declares API 2.1', async () => {
        await importPlugin('//@name legacy-bundle\n//@api 2.1\n\nconsole.log("x")')

        expect(alertError).toHaveBeenCalledTimes(1)
        expect(alertError.mock.calls[0][0]).toContain('2.1')
        expect(getDatabase().plugins).toHaveLength(0)
        expect(vi.mocked(loadV3Plugins)).not.toHaveBeenCalled()
    })

    it('refuses to install a bundle without an API banner', async () => {
        await importPlugin('//@name bannerless\n\nconsole.log("x")')

        expect(alertError).toHaveBeenCalledTimes(1)
        expect(getDatabase().plugins).toHaveLength(0)
    })

    it('refuses a plugin named "*", which //@allowed-ipc reserves', async () => {
        await importPlugin('//@name *\n//@api 3.0\n\nconsole.log("x")')

        expect(alertError).toHaveBeenCalledTimes(1)
        expect(getDatabase().plugins).toHaveLength(0)
        expect(vi.mocked(loadV3Plugins)).not.toHaveBeenCalled()
    })

    it('installs a bundle that declares API 3.0', async () => {
        await importPlugin('//@name modern-bundle\n//@api 3.0\n\nconsole.log("x")')

        expect(alertError).not.toHaveBeenCalled()
        expect(getDatabase().plugins.map((plugin) => plugin.name)).toEqual([
            'modern-bundle',
        ])
        expect(getDatabase().plugins[0].version).toBe('3.0')
    })

    it('installs the expected default without a confirmation or an immediate reload', async () => {
        const confirm = vi.spyOn(alertModule, 'alertConfirm')
        expect(await importPlugin('//@name provider-manager\n//@api 3.0 2.1 2.0', {
            installIfMissing: 'provider-manager', deferReload: true,
        })).toBe(true)
        expect(getDatabase().plugins.map(plugin => plugin.name)).toEqual(['provider-manager'])
        expect(confirm).not.toHaveBeenCalled()
        expect(loadV3Plugins).not.toHaveBeenCalled()
    })

    it.each(['3.0', '2.1'] as const)('preserves an existing disabled API %s default without asking to update', async version => {
        const existing = { ...makePlugin('provider-manager', version), enabled: false, script: 'kept' }
        getDatabase().plugins.push(existing)
        const confirm = vi.spyOn(alertModule, 'alertConfirm')
        expect(await importPlugin('//@name provider-manager\n//@api 3.0', {
            installIfMissing: 'provider-manager', deferReload: true,
        })).toBe(false)
        expect(getDatabase().plugins).toEqual([existing])
        expect(confirm).not.toHaveBeenCalled()
        expect(loadV3Plugins).not.toHaveBeenCalled()
    })

    it.each([
        '//@name another-plugin\n//@api 3.0',
        '//@name provider-manager\n//@api 2.1',
        '<html>Service unavailable</html>',
    ])('rejects an unexpected automatic download without opening a dialog', async code => {
        const confirm = vi.spyOn(alertModule, 'alertConfirm')
        expect(await importPlugin(code, { installIfMissing: 'provider-manager', deferReload: true })).toBe(false)
        expect(getDatabase().plugins).toEqual([])
        expect(confirm).not.toHaveBeenCalled()
        expect(alertError).not.toHaveBeenCalled()
        expect(loadV3Plugins).not.toHaveBeenCalled()
    })

    it('still asks before replacing a manually imported duplicate', async () => {
        const existing = makePlugin('manual', '3.0')
        getDatabase().plugins.push(existing)
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
        expect(await importPlugin('//@name manual\n//@api 3.0')).toBe(false)
        expect(confirm).toHaveBeenCalledOnce()
        expect(getDatabase().plugins).toEqual([existing])
    })

    it.each([
        ['after the caller asked', { confirmed: true }],
        ['as an update', { isUpdate: true, originalPluginName: 'kept' }],
    ])('replaces a plugin %s and keeps argument values the new version declares with the same type', async (_, options) => {
        getDatabase().plugins.push({
            ...makePlugin('kept', '3.0'),
            script: 'old',
            arguments: { limit: 'int', label: 'string', mode: 'string', removed: 'int' },
            realArg: { limit: 7, label: 'kept text', mode: 'fast', removed: 3 },
        })
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
        const code = '//@name kept\n//@api 3.0\n//@arg limit int\n//@arg label string\n//@arg mode int\n//@arg added string\n\nconsole.log("new")'
        expect(await importPlugin(code, options)).toBe(true)
        expect(confirm).not.toHaveBeenCalled()
        expect(getDatabase().plugins.map(plugin => [plugin.name, plugin.script])).toEqual([['kept', code]])
        expect(getDatabase().plugins[0].realArg).toEqual({ limit: 7, label: 'kept text', mode: 0, added: '' })
    })

    it('installs nothing when TypeScript fails to transpile', async () => {
        expect(await importPlugin('//@name typed\n//@api 3.0\n\nlet value: = ;', { isTypescript: true, confirmed: true })).toBe(false)
        expect(getDatabase().plugins).toEqual([])
        expect(alertError).toHaveBeenCalledOnce()
        expect(alertError.mock.calls[0][0]).toContain('Failed to transpile TypeScript code')
        expect(loadV3Plugins).not.toHaveBeenCalled()
    })
})


describe('plugin list database mutation policy', () => {
    function access(owner = 'caller') {
        return createPluginDatabaseAccess({
            owner,
            getPersistentRevision:()=>1,
            commitPersistentUnitIntent:async (_reason:string,units:readonly import('./pluginUnitIntents').PluginUnitMutation[])=>{
                let order: string[] | undefined
                for(const unit of units){
                    const key=JSON.parse(unit.key)
                    if(key[0]==='order'&&key[1]==='plugins'){if(unit.type==='set')order=unit.value as string[];continue}
                    if(key[0]!=='record'||key[1]!=='plugins')throw new Error(`Unexpected plugin list unit ${unit.key}`)
                    const plugins=getDatabase().plugins
                    const index=plugins.findIndex(plugin=>plugin.name===key[2])
                    if(unit.type==='delete'){if(index>=0)plugins.splice(index,1)}
                    else if(index>=0)plugins[index]=structuredClone(unit.value) as RisuPlugin
                    else plugins.push(structuredClone(unit.value) as RisuPlugin)
                }
                if(order){
                    const current=getDatabase().plugins
                    getDatabase().plugins=[...order.flatMap(name=>{const plugin=current.find(value=>value.name===name);return plugin?[plugin]:[]}),...current.filter(plugin=>!order!.includes(plugin.name))]
                }
            },
            getCompatibilityDatabase: getDatabase,
            assertPersistentMutationAllowed: () => undefined,
            getStorageAuthorityEpoch: () => 0,
            getNavigationGeneration: () => 0,
            snapshot: (value: unknown) => JSON.parse(JSON.stringify(value)),
            applyCompatibilityDatabaseLite: (value: Record<string, unknown>) => applyPreparedPluginDatabaseUpdate(value, true),
            mutatePluginStorage: async () => undefined,
            flushPendingData: async () => undefined,
            prepareAuthoritativeDatabaseUpdate: async (value: Record<string, unknown>) => ({
                ...value, ...(value.plugins ? { plugins: await handlePluginInstallViaPlugin(value.plugins as RisuPlugin[], owner, 'setDatabase') } : {}),
            }),
        } as any)
    }
    // Declined requests stay declined for the whole module, so each test submits its own scripts.
    it.each(['lite', 'async'])('replaces a changed script only after an approved %s request and keeps every other installed record', async (kind) => {
        const installed = [makePlugin('caller', '3.0'), makePlugin('other', '3.0')]
        installed[1].realArg = { marker: 'private' }
        getDatabase().plugins = installed
        const before = JSON.parse(JSON.stringify(installed))
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
        const api = access()
        const write = (plugins: RisuPlugin[]) => kind === 'lite'
            ? api.setDatabaseLite({ plugins }, allowedDbKeys)
            : api.setDatabase({ plugins }, allowedDbKeys)
        await write(before)
        await write([{ ...before[1], enabled: false, realArg: { marker: 'changed' } }])
        expect(getDatabase().plugins).toEqual(before)
        expect(confirm).not.toHaveBeenCalled()
        const replacement = { ...before[1], script: `replacement ${kind}`, enabled: false, realArg: { marker: 'changed' }, allowedIPC: ['all'] }
        await write([replacement])
        await write([replacement])
        expect(getDatabase().plugins).toEqual(before)
        expect(confirm).toHaveBeenCalledTimes(kind === 'lite' ? 0 : 1)
        confirm.mockResolvedValue(true)
        const approved = { ...replacement, script: `approved ${kind}` }
        await write([approved])
        expect(getDatabase().plugins).toEqual(kind === 'lite' ? before : [before[0], approved])
        expect(confirm).toHaveBeenCalledTimes(kind === 'lite' ? 0 : 2)
    })
    it('names plugins in requests by their installed records', async () => {
        const caller = { ...makePlugin('caller', '3.0'), displayName: 'Caller Plugin', script: 'caller v1' }
        const other = { ...makePlugin('other', '3.0'), displayName: 'Other Plugin', script: 'other v1' }
        getDatabase().plugins = [caller, other]
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
        const api = access()
        await api.setDatabase({ plugins: [caller, other, { ...makePlugin('fresh', '3.0'), displayName: 'Other Plugin', script: 'fresh' }] }, allowedDbKeys)
        await api.setDatabase({ plugins: [{ ...caller, displayName: 'Other Plugin', script: 'caller v2' }, other] }, allowedDbKeys)
        await api.setDatabase({ plugins: [caller, { ...other, displayName: 'Trusted', script: 'other v2' }] }, allowedDbKeys)
        const messages = language.risuNest.plugins
        expect(confirm.mock.calls.map(([message]) => message)).toEqual([
            messages.installViaPlugin.replace('{source}', 'Caller Plugin').replaceAll('{plugin}', 'fresh'),
            messages.replaceSelfViaPlugin.replaceAll('{plugin}', 'Caller Plugin'),
            messages.replaceViaPlugin.replace('{source}', 'Caller Plugin').replaceAll('{plugin}', 'Other Plugin'),
        ])
        expect(getDatabase().plugins).toEqual([caller, other])
    })
    it('asks only about records the plugin changed when it writes back an old copy of the plugin list', async () => {
        getDatabase().plugins = [makePlugin('caller', '3.0'), { ...makePlugin('other', '3.0'), script: 'other v1' }]
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(true)
        const api = access()
        const read = await api.getDatabaseSnapshot(['plugins'], allowedDbKeys) as { plugins: RisuPlugin[] }
        getDatabase().plugins[1] = { ...getDatabase().plugins[1], script: 'other v2' }
        await api.setDatabase(read, allowedDbKeys)
        expect(confirm).not.toHaveBeenCalled()
        const fresh = { ...makePlugin('fresh', '3.0'), script: 'fresh' }
        await api.setDatabase({ plugins: [...read.plugins, fresh] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledOnce()
        expect(getDatabase().plugins.map(plugin => [plugin.name, plugin.script])).toEqual([['caller', ''], ['other', 'other v2'], ['fresh', 'fresh']])
    })
    it('drops an approval that the plugin list overtook while the dialog was open', async () => {
        const caller = makePlugin('caller', '3.0')
        getDatabase().plugins = [caller, { ...makePlugin('other', '3.0'), script: 'other v1' }]
        let answer!: (confirmed: boolean) => void
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockReturnValue(new Promise<boolean>(resolve => { answer = resolve }))
        const writing = access().setDatabase({ plugins: [
            caller, { ...makePlugin('other', '3.0'), script: 'plugin other v2' }, { ...makePlugin('fresh', '3.0'), script: 'plugin fresh' },
        ] }, allowedDbKeys)
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce())
        const userList = [caller, { ...makePlugin('other', '3.0'), script: 'user other v3' }, { ...makePlugin('fresh', '3.0'), script: 'user fresh' }]
        getDatabase().plugins = structuredClone(userList)
        answer(true)
        await writing
        expect(getDatabase().plugins).toEqual(userList)
    })
    it('carries one installPlugin approval to the next setDatabase of the same record over the same installed script and shares a dialog between identical requests', async () => {
        const caller = makePlugin('caller', '3.0')
        getDatabase().plugins = [caller]
        const proposed = { ...makePlugin('carried', '3.0'), script: 'carried' }
        let answer!: (confirmed: boolean) => void
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
            .mockReturnValueOnce(new Promise<boolean>(resolve => { answer = resolve }))
        const first = handlePluginInstallViaPlugin([proposed, proposed], 'caller', 'installPlugin')
        const second = handlePluginInstallViaPlugin([proposed], 'caller', 'installPlugin')
        await vi.waitFor(() => expect(confirm).toHaveBeenCalledOnce())
        answer(true)
        expect(await first).toEqual([proposed])
        expect(await second).toEqual([proposed])
        await access().setDatabase({ plugins: [caller, proposed] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledOnce()
        expect(getDatabase().plugins).toEqual([caller, proposed])
        getDatabase().plugins = [caller]
        await access().setDatabase({ plugins: [caller, proposed] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(getDatabase().plugins).toEqual([caller])
        const target = { ...makePlugin('target', '3.0'), script: 'target v1' }
        getDatabase().plugins = [caller, target]
        const replacement = { ...target, script: 'target from caller' }
        confirm.mockResolvedValueOnce(true)
        expect(await handlePluginInstallViaPlugin([replacement], 'caller', 'installPlugin')).toEqual([replacement])
        const updated = { ...target, script: 'target from user' }
        getDatabase().plugins = [caller, updated]
        await access().setDatabase({ plugins: [caller, replacement] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledTimes(4)
        expect(getDatabase().plugins).toEqual([caller, updated])
    })
    it('does not disclose existing plugin arguments through the installation helper', async () => {
        getDatabase().plugins = [{ ...makePlugin('other', '3.0'), realArg: { marker: 'private' } }]
        expect(await handlePluginInstallViaPlugin([], 'caller', 'installPlugin')).toEqual([])
        expect(await handlePluginInstallViaPlugin([makePlugin('other', '3.0')], 'caller', 'installPlugin')).toEqual([])
    })
    it('requires async approval for additions, remembers a decline and never runs lite additions', async () => {
        const original = makePlugin('original', '3.0')
        getDatabase().plugins = [original]
        const proposed = { ...makePlugin('new', '3.0'), script: 'declined' }
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(false)
        const api = access()
        await api.setDatabaseLite({ plugins: [proposed] }, allowedDbKeys)
        expect(confirm).not.toHaveBeenCalled()
        expect(getDatabase().plugins).toEqual([original])
        await api.setDatabase({ plugins: [proposed] }, allowedDbKeys)
        await api.setDatabase({ plugins: [proposed] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledTimes(1)
        expect(getDatabase().plugins).toEqual([original])
        confirm.mockResolvedValue(true)
        const retried = { ...proposed, script: 'approved' }
        await api.setDatabase({ plugins: [retried, retried] }, allowedDbKeys)
        expect(confirm).toHaveBeenCalledTimes(2)
        expect(getDatabase().plugins).toEqual([original, retried])
        await loadPlugins()
        expect(vi.mocked(loadV3Plugins).mock.calls.at(-1)![0].map((plugin) => plugin.name)).toEqual(['original', 'new'])
    })
    it('never installs a plugin named * through a database write', async () => {
        const original = makePlugin('original', '3.0')
        getDatabase().plugins = [original]
        const confirm = vi.spyOn(alertModule, 'alertConfirm').mockResolvedValue(true)
        await access().setDatabase({ plugins: [original, makePlugin('*', '3.0'), makePlugin('named', '3.0')] }, allowedDbKeys)
        expect(getDatabase().plugins.map((plugin) => plugin.name)).toEqual(['original', 'named'])
        expect(confirm).toHaveBeenCalledTimes(1)
    })
})

describe('remote plugin reload wiring', () => {
    const MINUTE = 60_000
    const ticks = () => vi.advanceTimersByTimeAsync(0)
    const loaded = () => vi.mocked(loadV3Plugins).mock.calls.map(([plugins]) => plugins.map((plugin) => plugin.realArg.value))

    beforeEach(() => {
        activity.idle = true
        activity.interruptible = true
        activity.startup = Promise.resolve()
        activity.refusals = 0
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
        vi.setSystemTime(0)
        recordUserInput()
        doingChat.set(false)
        setDatabaseLite({ characters: [], botPresets: [], botPresetsId: 0,
            plugins: [{name:'synthetic', version:'3.0', enabled:true, script:'', realArg:{value:1}, arguments:{}, customLink:[], argMeta:{}}],
        } as unknown as Database)
    })
    afterEach(() => {
        cancelPluginReloadAfterSync()
        vi.useRealTimers()
    })

    it('keeps the plugins running until user input, then loads the latest received values once', async () => {
        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        requestPluginReloadAfterSync()
        requestPluginReloadAfterSync()
        await vi.advanceTimersByTimeAsync(30 * MINUTE)
        expect(loadV3Plugins).not.toHaveBeenCalled()
        expect(get(pluginReloadWaiting)).toBe(2 * MINUTE)

        getDatabase().plugins[0].realArg.value = 2
        recordUserInput()
        await ticks()
        expect(loaded()).toEqual([[2]])
        expect(get(pluginReloadWaiting)).toBeNull()
    })

    it('interrupts plugin work a minute after the input, not after the change', async () => {
        activity.idle = false
        requestPluginReloadAfterSync()
        await vi.advanceTimersByTimeAsync(5 * MINUTE)
        getDatabase().plugins[0].realArg.value = 3
        recordUserInput()
        await vi.advanceTimersByTimeAsync(PLUGIN_SYNC_RELOAD_WAIT_LIMIT_MS - 1)
        expect(loadV3Plugins).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(loaded()).toEqual([[3]])
    })

    it('keeps the released reload when plugin work starts just before it is admitted', async () => {
        requestPluginReloadAfterSync()
        activity.refusals = 1
        recordUserInput()
        await ticks()
        expect(loadV3Plugins).not.toHaveBeenCalled()
        expect(get(pluginReloadWaiting)).toBeNull()
        activity.idle = true
        activity.changed()
        await ticks()
        expect(loaded()).toEqual([[1]])
    })

    it('retries default installation after generation without a sync request or input', async () => {
        activity.idle = false
        requestDefaultPluginReload(() => true)
        await ticks()
        expect(loaded()).toEqual([])
        expect(get(pluginReloadWaiting)).toBeNull()
        activity.idle = true
        activity.changed()
        await ticks()
        expect(loaded()).toEqual([[1]])
    })

    it('holds an active send arriving after frame creation until the guest registers its hooks', async () => {
        let finish!: () => void
        activity.startup = new Promise(resolve => { finish = resolve })
        requestPluginReloadAfterSync()
        recordUserInput()
        await ticks()
        expect(loaded()).toEqual([[1]])
        expect(pluginReloadInProgress).toBeDefined()
        finish()
        await ticks()
        expect(pluginReloadInProgress).toBeUndefined()
    })

    it('identifies a failed pause separately from a failed restart', async () => {
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        vi.mocked(loadV3Plugins).mockRejectedValueOnce(new Error('Synthetic unload failure'))
        requestPluginReloadAfterSync()
        await ticks()
        expect(alertError).toHaveBeenCalledWith(language.risuNest.pluginStartup.unloadFailed)
        vi.mocked(loadV3Plugins).mockRejectedValueOnce(new Error('Synthetic reload failure'))
        recordUserInput()
        await ticks()
        expect(alertError).toHaveBeenLastCalledWith(language.risuNest.pluginStartup.reloadFailed)
        expect(get(pluginIdleScreen)).toBeNull()
    })

    it('allows a slow confirmation during startup without dropping the pending send', async () => {
        let finish!: () => void
        activity.startup = new Promise(resolve => { finish = resolve })
        requestPluginReloadAfterSync()
        recordUserInput()
        await vi.advanceTimersByTimeAsync(20_000)
        let sent = false
        const pending = reserveUserGeneration(() => { sent = true })
        const answer = alertStore.open({ type: 'ask', msg: 'Synthetic plugin confirmation' })
        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        alertStore.set({ type: 'none', msg: 'yes' })
        await answer
        expect(sent).toBe(false)
        finish()
        await pending
        expect(sent).toBe(true)
        expect(alertError).not.toHaveBeenCalled()
    })

    it('reports stalled startup and releases the idle screen without authorizing a waiting send', async () => {
        activity.startup = new Promise(() => {})
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        requestPluginReloadAfterSync()
        await ticks()
        recordUserInput()
        await ticks()
        expect(get(pluginIdleScreen)).toBe('loading')
        const failure = expect(pluginReloadInProgress).rejects.toThrow()
        await vi.advanceTimersByTimeAsync(40_000)
        const answer = alertStore.open({ type: 'ask', msg: 'Synthetic plugin confirmation' })
        await vi.advanceTimersByTimeAsync(2 * MINUTE)
        alertStore.set({ type: 'none', msg: '' })
        await answer
        expect(get(pluginIdleScreen)).toBe('loading')
        await vi.advanceTimersByTimeAsync(21_000)
        await failure
        expect(get(pluginIdleScreen)).toBeNull()
        expect(alertError).toHaveBeenCalledWith(language.risuNest.pluginStartup.reloadTimedOut)
    })

    it('drops a waiting reload when a direct reload replaces it', async () => {
        requestPluginReloadAfterSync()
        await loadPlugins()
        expect(loadV3Plugins).toHaveBeenCalledOnce()
        expect(get(pluginReloadWaiting)).toBeNull()
        recordUserInput()
        await ticks()
        expect(loadV3Plugins).toHaveBeenCalledOnce()
    })

    it('leaves a direct load in progress running when an idle change arrives', async () => {
        let finishLoad!: () => void
        vi.mocked(loadV3Plugins).mockImplementationOnce(() => new Promise((resolve) => { finishLoad = () => resolve(true) }))
        const started = vi.fn()
        const stop = afterPluginsStarted(started)
        try {
            const direct = loadPlugins()
            await vi.advanceTimersByTimeAsync(20 * MINUTE)
            requestPluginReloadAfterSync()
            await ticks()
            finishLoad()
            await direct
            await ticks()
            expect(loaded()).toEqual([[1]])
            expect(started).toHaveBeenCalledOnce()
        } finally { stop() }
    })

    it('covers unloaded plugins and consumes wake input until the new hooks are ready', async () => {
        await loadPlugins()
        customProviderStore.set(['synthetic provider'])
        const started = vi.fn()
        const stop = afterPluginsStarted(started)
        try {
            vi.mocked(loadV3Plugins).mockClear()
            await vi.advanceTimersByTimeAsync(10 * MINUTE)
            requestPluginReloadAfterSync()
            await ticks()
            requestPluginReloadAfterSync()
            await ticks()
            expect(loaded()).toEqual([[]])
            expect(started).not.toHaveBeenCalled()
            expect(get(customProviderStore)).toEqual([])
            expect(get(pluginIdleScreen)).toBe('waiting')

            let finishStartup!: () => void
            activity.startup = new Promise((resolve) => { finishStartup = resolve })
            vi.mocked(loadV3Plugins).mockImplementationOnce(async () => {
                customProviderStore.set(['synthetic provider'])
                return true
            })
            getDatabase().plugins[0].realArg.value = 4
            recordUserInput()
            expect(get(pluginIdleScreen)).toBe('loading')
            await ticks()
            expect(loaded()).toEqual([[], [4]])
            expect(started).toHaveBeenCalledOnce()
            expect(get(pluginIdleScreen)).toBe('loading')
            finishStartup()
            await ticks()
            expect(get(pluginIdleScreen)).toBeNull()
            expect(get(customProviderStore)).toEqual(['synthetic provider'])
        } finally { stop() }
    })

    it('keeps idle plugins running with the screen saver off and still defers sync until input', async () => {
        const { setPausePluginReloadWhileIdle } = await import('./pluginStartupGate')
        await setPausePluginReloadWhileIdle(false)
        try {
            await vi.advanceTimersByTimeAsync(20 * MINUTE)
            requestPluginReloadAfterSync()
            await ticks()
            expect(get(pluginIdleScreen)).toBeNull()
            expect(loaded()).toEqual([])
            recordUserInput()
            await ticks()
            expect(loaded()).toEqual([[1]])
        } finally { await setPausePluginReloadWhileIdle(true) }
    })

    it('counts the end of a generation as activity', async () => {
        await vi.advanceTimersByTimeAsync(20 * MINUTE)
        doingChat.set(true)
        doingChat.set(false)
        requestPluginReloadAfterSync()
        await ticks()
        expect(loadV3Plugins).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(10 * MINUTE)
        requestPluginReloadAfterSync()
        await ticks()
        expect(loaded()).toEqual([[]])
    })
})
