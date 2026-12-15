import { mount } from 'svelte'
import Settings from './Settings.svelte'
import { fixtureState } from './hostAdapters'
import { loadV3Plugins, getV3PluginInstance } from '../../src/ts/plugins/apiV3/v3.svelte'
import { thoughtDriver } from './thoughtDriver'
import { SandboxHost } from '../../src/ts/plugins/apiV3/factory'
import { SafeLocalPluginStorage } from '../../src/ts/plugins/pluginSafeClass'
import { PluginDeviceKeyspace, type PluginDeviceBackend } from '../../src/ts/plugins/pluginDeviceKeyspace'
import { createPluginDownloadHandler } from '../../src/ts/plugins/apiV3/pluginDownload'
import { installWebviewBridge, installMainFrameLinkBridge } from '../../src/ts/webviewDownload'
import { writable } from 'svelte/store'
import { installUserActivityTracking, userActivity } from '../../src/ts/plugins/pluginReloadActivity'

mount(Settings, { target: document.querySelector('#settings')! })
const events: unknown[] = []
const bridgeMessages: any[] = []
window.addEventListener('message', event => {
    if (event.data?.fixture) events.push(event.data)
    if (['CALL_ROOT', 'CALL_INSTANCE', 'EXEC_RESULT', 'CALLBACK_RETURN', 'RELEASE_INSTANCE'].includes(event.data?.type)) bridgeMessages.push(event.data)
})
let callbackResult: unknown = null
let oldHost: ReturnType<typeof getV3PluginInstance>
let downloadHost: SandboxHost | undefined
let localHost: SandboxHost | undefined
let localKeyspace: PluginDeviceKeyspace | undefined
let localResult: unknown = null
let errorHost: SandboxHost | undefined
let errorResult: unknown = null
const localRows = new Map<string, string>()
const downloads = {
    files: [] as { name: string; bytes: number[] }[],
    errors: [] as string[],
    opened: [] as string[],
    mode: 'save' as 'save' | 'cancel' | 'fail',
}
// Counts what the product records as user input, in the host and in plugin frames.
const userInput = { count: 0, at: 0 }
installUserActivityTracking(writable(false))
userActivity.subscribeInput(() => {
    userInput.count += 1
    userInput.at = performance.now()
})
const driver = {
    state: fixtureState, events, bridgeMessages,
    get inputCount() { return userInput.count },
    get inputQuietFor() { return performance.now() - userInput.at },
    /** The activity time that decides whether a received change finds the device idle. */
    get activityAt() { return userActivity.lastActivityAt() },
    get localResult() { return localResult },
    get localRows() { return [...localRows].map(([key, value]) => ({ key, value })) },
    get localInstances() { return (localHost as unknown as { instanceRegistry: Map<string, unknown> } | undefined)?.instanceRegistry.size },
    /** Runs a plugin whose getLocalPluginStorage() is the real host class over an in-memory device keyspace. */
    loadLocal(script: string) {
        localHost?.terminate()
        localKeyspace?.dispose()
        localRows.clear()
        localResult = null
        const backend: PluginDeviceBackend = {
            async hydrate() { return { complete: true, byteSize: 0, entries: [...localRows].map(([key, value]) => ({ space: 'json' as const, key, value })) } },
            async read(_owner, _space, key) { return localRows.get(key) ?? null },
            async keys() { return [...localRows.keys()] },
            async write(_owner, mutations) {
                for (const mutation of mutations) {
                    if (mutation.type === 'set') localRows.set(mutation.key, mutation.value)
                    else if (mutation.type === 'delete') localRows.delete(mutation.key)
                    else localRows.clear()
                }
            },
        }
        localKeyspace = new PluginDeviceKeyspace('browser-local', backend)
        const storage = new SafeLocalPluginStorage('browser-local', localKeyspace)
        localHost = new SandboxHost({
            _getPropertiesForInitialization: () => ({ apiVersion: '3.0', list: ['apiVersion'] }),
            _getAliases: () => ({}),
            getLocalPluginStorage: () => storage,
            result: (value: unknown) => { localResult = value },
        })
        const frame = document.createElement('iframe')
        frame.sandbox.add('allow-scripts')
        document.body.append(frame)
        localHost.run(frame, script, 'browser-local-storage')
    },
    get errorResult() { return errorResult },
    /** Runs a plugin against host methods that fail with each kind of error, or describe how its callback failed. */
    loadErrors(script: string) {
        errorHost?.terminate()
        errorResult = null
        errorHost = new SandboxHost({
            _getPropertiesForInitialization: () => ({ list: [] }),
            _getAliases: () => ({}),
            failWith: (kind: string) => {
                if (kind === 'type') throw new TypeError('host type')
                if (kind === 'abort') throw new DOMException('host cancelled', 'AbortError')
                const error = new Error(kind === 'named' ? 'captureFailed: host named' : 'host plain')
                if (kind === 'named') error.name = 'captureFailed'
                throw error
            },
            waitForAbort: ({ signal }: { signal: AbortSignal }) => new Promise((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true })
            }),
            callBack: async (callback: () => Promise<unknown>) => {
                try {
                    return await callback()
                } catch (error) {
                    return { kind: [DOMException, Error].find(type => error instanceof type)?.name, name: (error as Error).name, message: (error as Error).message }
                }
            },
            result: (value: unknown) => { errorResult = value },
        })
        const frame = document.createElement('iframe')
        frame.sandbox.add('allow-scripts')
        document.body.append(frame)
        errorHost.run(frame, script, 'browser-errors')
    },
    downloads,
    loadDownload(script: string, native = true) {
        downloadHost?.terminate()
        const frame = document.createElement('iframe')
        document.body.append(frame)
        downloadHost = new SandboxHost({
            _getPropertiesForInitialization: () => ({ list: [] }),
            _getAliases: () => ({}),
        }, native ? createPluginDownloadHandler({
            fetch: (url, options) => fetch(url, options),
            save: async (name, bytes) => {
                if (downloads.mode === 'cancel') return false
                if (downloads.mode === 'fail') throw new Error('Synthetic storage failure')
                downloads.files.push({ name, bytes: [...bytes] })
                return true
            },
            reportError: error => { downloads.errors.push(String(error)) },
        }) : undefined)
        downloadHost.run(frame, script, 'synthetic-download')
    },
    installMainBridge() {
        const save = createPluginDownloadHandler({
            fetch: (url, options) => fetch(url, options),
            save: async (name, bytes) => { downloads.files.push({ name, bytes: [...bytes] }); return true },
            reportError: error => { downloads.errors.push(String(error)) },
        })
        installWebviewBridge((name, source) => save(name, source, new AbortController().signal),
            error => { downloads.errors.push(String(error)) }, true)
        installMainFrameLinkBridge(async url => { downloads.opened.push(url) }, error => { downloads.errors.push(String(error)) })
    },
    unloadDownload() { downloadHost?.terminate() },
    get downloadIdle() { return downloadHost?.isIdle() },
    async load(script: string) {
        await this.loadAll([script])
    },
    /** Runs one plugin per script; their frames follow the script order in the document. */
    async loadAll(scripts: string[]) {
        fixtureState.database.plugins = scripts.map((script, index) => ({ name: index ? `boundary-${index}` : 'boundary', script, arguments: {}, realArg: {}, version: '3.0', customLink: [], argMeta: {}, enabled: true }))
        await loadV3Plugins(fixtureState.database.plugins)
    },
    /** The app stylesheet, so a spec can compare against the app's real layers. */
    async loadAppStyles() {
        await import('../../src/styles.css')
    },
    async unload() {
        oldHost = getV3PluginInstance('boundary')
        await loadV3Plugins([])
    },
    call() {
        callbackResult = null
        const callback = [...fixtureState.callbacks][0]
        if (!callback) throw new Error('Plugin callback missing')
        void callback({ text: 'synthetic' }).then(value => { callbackResult = { value } }, error => { callbackResult = { error: String(error) } })
    },
    get callbackResult() { return callbackResult },
    get released() {
        const host = oldHost?.host as unknown as { pendingCallbacks: Map<unknown, unknown>; messageHandlerRef: unknown }
        return !!host && host.pendingCallbacks.size === 0 && host.messageHandlerRef === null && fixtureState.callbacks.size === 0
    },
    get oldCallsFinished() {
        return (oldHost?.host as unknown as { pendingHostCalls: number })?.pendingHostCalls === 0
    },
    releaseHeld() { fixtureState.releaseHeld?.() },
    release() { document.querySelector<HTMLIFrameElement>('iframe[data-risu-plugin-frame]')?.contentWindow?.postMessage({ fixtureRelease: true }, '*') },
    forgeGuest(messages: unknown[]) {
        const target = document.querySelector<HTMLIFrameElement>('iframe[data-risu-plugin-frame]')!
        const index = [...document.querySelectorAll('iframe')].indexOf(target)
        const other = document.createElement('iframe')
        other.sandbox.add('allow-scripts')
        other.srcdoc = '<script>for(const message of ' + JSON.stringify(messages) + ')parent.frames[' + index + "].postMessage(message,'*');<\/script>"
        document.body.append(other)
    },
    forge(reqId: string) {
        const other = document.createElement('iframe')
        other.sandbox.add('allow-scripts')
        other.srcdoc = `<script>parent.postMessage({type:'CALLBACK_RETURN',reqId:${JSON.stringify(reqId)},result:'forged'},'*');parent.postMessage({fixture:'forged-sent'},'*')<\/script>`
        document.body.append(other)
    },
}
Object.assign(window, { boundary: driver, thought: thoughtDriver })
export type BrowserDriver = typeof driver
