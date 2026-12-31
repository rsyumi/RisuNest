// @vitest-environment node

import '../storage/tests/selectedConversationEvictionNodeDom.setup'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { requestChatData } from './request/request'
import outputLuaWasmUrl from './lua/worker.wasm?url'
import { get } from 'svelte/store'
import { checkOutputProcessing, checkRepeatedSaves, checkStreamingWrite, finalText, installOutputTrigger, liveMessage, repeatedSaveCases, setterCases, whileStreaming, type SetterCase } from './tests/streamingPluginWrites'
import { createProductionPluginDatabaseAccess } from '../plugins/pluginDatabaseAccess'
import { openOutputRequestPlugin, outputPluginName, readPluginChat, runNestedRequest, type OutputRequestPlugin } from './tests/outputRequestPlugin'
import { registerNestedRequestFailureCases } from './tests/outputRequestFailures'
import { registerNestedMcpCases } from './tests/outputRequestMcp'
import { alertStore } from '../alertQueue'
import type { Chat, Database, Message, character } from '../storage/database.svelte'
import { CharEmotion, DBState, selectedCharID, settingsOpen, ReloadChatPointer } from '../stores.svelte'
import { IndexedDbPersistentDataStore } from '../storage/indexedDbPersistentDataStore'
import { getPluginPermissionStore } from '../storage/nativePluginPermissions'
import { deferred } from '../storage/saveCoordinator.testSupport'
import * as clock from '../util'
import { createConversationSummaryStubFromChat } from '../storage/conversationResidency'
import {
    capturePersistentRoot,
    createPersistentDataRuntime,
    publishPersistentConversationReplacementToWorkingSet,
    type PersistentDataRuntimeStateAdapter,
} from '../storage/persistentDataRuntime'

// The send runs against the production runtime, its windowed store and the real
// trigger, regex and Lua code. Only the provider, the tokenizer and the
// surfaces a send does not exercise here are stand-ins.
const current = vi.hoisted(() => ({
    runtime: null as unknown as ReturnType<typeof createPersistentDataRuntime>,
    store: null as unknown as IndexedDbPersistentDataStore,
    alertError: null as unknown as ReturnType<typeof vi.fn>,
    snapshots: ['answer'],
    pluginApi: null as OutputRequestPlugin | null,
    windowed: true,
    limited: null as boolean | null,
}))

vi.mock('../storage/persistentDataRuntime.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../storage/persistentDataRuntime.svelte')>(),
    acknowledgeGenerationCompletion: (epoch?: number) => current.runtime.acknowledgeGenerationCompletion(epoch),
    drainDeferredLwwReceives: async () => undefined,
    assertPersistentMutationAllowed: (epoch?: number) => current.runtime.assertPersistentMutationAllowed(epoch),
    getPersistentStorageAuthorityEpoch: () => current.runtime.getStorageAuthorityEpoch(),
    getPersistentNavigationGeneration: () => current.runtime.getNavigationGeneration(),
    acquireCompleteConversation: (reason: string, target: never) => current.runtime.acquireCompleteConversation(reason, target),
    captureSelectedConversationAuthority: () => current.runtime.captureSelectedConversationAuthority(),
    recordSelectedCharacterLastInteraction: (authority: never, before: number | undefined, after: number) =>
        current.runtime.recordSelectedCharacterLastInteraction(authority, before, after),
    captureWindowedConversationMutationController: (target: never, chat: Chat, start: number) =>
        current.runtime.captureWindowedConversationMutationController(target, chat, start),
    captureSelectedConversationTarget: () => current.runtime.captureSelectedConversationTarget(),
    flushPendingData: (reason: string) => current.runtime.flushPendingData(reason),
    flushPendingDataLocally: (reason: string) => current.runtime.flushPendingDataLocally(reason),
    getActiveConversationSession: () => current.runtime.getActiveConversationSession(),
    getActiveConversationViewportSource: () => current.runtime.getActiveConversationViewportSource(),
    peekActiveConversationSession: () => current.runtime?.getActiveConversationSession() ?? null,
    invalidateActiveConversationSession: () => current.runtime.invalidateActiveConversationSession(),
    getPersistentDataRuntime: () => current.runtime,
    getPersistentRevision: () => current.runtime.revision,
    withLiveConversationWrite: <T>(reason: string, operation: () => Promise<T>) => current.runtime.withLiveConversationWrite(reason, operation),
    commitPreparedUnitIntent: (...args: Parameters<typeof current.runtime.commitPreparedUnitIntent>) => current.runtime.commitPreparedUnitIntent(...args),
    commitPersistentUnitIntent: (...args: Parameters<typeof current.runtime.commitPersistentUnitIntent>) => current.runtime.commitPersistentUnitIntent(...args),
    refreshSelectedConversationAfterReplacement: (...args: Parameters<typeof current.runtime.refreshSelectedConversationAfterReplacement>) => current.runtime.refreshSelectedConversationAfterReplacement(...args),
}))
vi.mock('../storage/persistentDataStoreFactory', async () => (await import('./tests/sendChatTestHarness')).persistentDataStoreFactoryModule(() => current.store))
vi.mock('../storage/deviceSettings', async (importOriginal) => (await import('./tests/sendChatTestHarness')).historyWindowDeviceSettingsModule(importOriginal, () => current.limited ?? current.windowed))
vi.mock('../iosNative', async () => (await import('./tests/sendChatTestHarness')).iosNativeModule())
vi.mock('../tokenizer', async () => (await import('./tests/sendChatTestHarness')).tokenizerModule({
    // Every message costs ten tokens in the window walk.
    tokenize: vi.fn(async () => 10),
    encodeWithTokenizer: vi.fn(async () => new Array(10).fill(0)),
}))
vi.mock('../alert', async () => {
    const harness = await import('./tests/sendChatTestHarness')
    current.alertError = vi.fn()
    return harness.alertModule({ alertError: current.alertError, alertInput: vi.fn(), alertSelect: vi.fn(), alertConfirm: vi.fn() })
})
vi.mock('./request/request', async () => (await import('./tests/sendChatTestHarness')).requestModule(vi.fn(async () => ({
    type: 'streaming',
    result: new ReadableStream<Record<string, string>>({
        start(controller) {
            for (const response of current.snapshots) controller.enqueue({ response })
            controller.close()
        },
    }),
}))))
vi.mock('../parser/parser.svelte', async (importOriginal) => {
    const original = await importOriginal<typeof import('../parser/parser.svelte')>()
    return { ...original, ...(await import('src/ts/parser/parser.testSupport')).parserStubModule(), risuChatParser: original.risuChatParser }
})
vi.mock('./lorebook.svelte', async () => (await import('./tests/sendChatTestHarness')).lorebookModule())
vi.mock('./stableDiff', async () => (await import('./tests/sendChatTestHarness')).stableDiffModule({ generateAIImage: vi.fn() }))
vi.mock('./templates/templates', async () => (await import('./tests/sendChatTestHarness')).templatesModule())
vi.mock('./exampleMessages', async () => (await import('./tests/sendChatTestHarness')).exampleMessagesModule())
vi.mock('./tts', async () => (await import('./tests/sendChatTestHarness')).ttsModule())
vi.mock('./memory/supaMemory', async () => (await import('./tests/sendChatTestHarness')).supaMemoryModule())
vi.mock('./memory/hypamemory', async () => (await import('./tests/sendChatTestHarness')).hypamemoryModule())
vi.mock('./embedding/addinfo', async () => (await import('./tests/sendChatTestHarness')).addinfoModule())
vi.mock('./files/inlays', async (importOriginal) => ({
    ...await importOriginal<typeof import('./files/inlays')>(),
    ...(await import('./tests/sendChatTestHarness')).inlaysModule({ writeInlayImage: vi.fn() }),
}))
vi.mock('./models/modelString', async () => (await import('./tests/sendChatTestHarness')).modelStringModule())
vi.mock('./inlayScreen', async () => (await import('./tests/sendChatTestHarness')).inlayScreenModule())
vi.mock('./transformers', async () => (await import('./tests/sendChatTestHarness')).transformersModule())
vi.mock('./memory/hanuraiMemory', async () => (await import('./tests/sendChatTestHarness')).hanuraiMemoryModule())
vi.mock('./memory/hypav2', async () => (await import('./tests/sendChatTestHarness')).hypav2Module())
vi.mock('./memory/hypav3', async () => (await import('./tests/sendChatTestHarness')).hypav3Module())
vi.mock('./modules', async (importOriginal) => ({
    ...await importOriginal<typeof import('./modules')>(),
    ...(await import('./tests/sendChatTestHarness')).modulesModule(),
}))
vi.mock('../globalApi.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../globalApi.svelte')>(),
    fetchNative: vi.fn(),
    downloadFile: vi.fn(),
}))
vi.mock('../plugins/apiV3/factory', async () => (await import('../plugins/apiV3/v3Host.testSupport')).sandboxHostModule(api => { current.pluginApi = api }))
vi.mock('./presetChain', async () => (await import('./tests/sendChatTestHarness')).presetChainModule())

const MESSAGES = 1_000
const WINDOW_START = 900

function storedMessages(): Message[] {
    return Array.from({ length: MESSAGES }, (_, index): Message => ({
        role: index % 2 ? 'char' : 'user',
        data: index === 100 ? 'WRITE:outside' : index === 950 ? 'WRITE:inside' : `m${index}`,
        chatId: `id-${index}`,
        saying: index % 2 ? 'character-a' : undefined,
        time: 1_800_000_000_000 + index,
    }))
}

function syntheticDatabase(messages: Message[]): Database {
    const owner = {
        type: 'character',
        chaId: 'character-a',
        name: 'Synthetic character',
        image: '',
        firstMessage: 'greeting',
        alternateGreetings: [],
        desc: '',
        personality: '',
        scenario: '',
        notes: '',
        bias: [],
        additionalAssets: [],
        emotionImages: [],
        globalLore: [],
        chatFolders: [],
        reloadKeys: 0,
        viewScreen: 'none',
        inlayViewScreen: false,
        supaMemory: false,
        utilityBot: false,
        defaultVariables: '',
        chatPage: 0,
        customscript: [{
            comment: 'Prepare stored content',
            in: 'WRITE:',
            out: 'STORED:',
            type: 'editprocess',
            flag: 'g',
            ableFlag: true,
        }, {
            comment: 'Persist processed content',
            in: 'STORED:',
            out: '@@inject',
            type: 'editprocess',
            flag: 'g',
            ableFlag: true,
        }],
        triggerscript: [{
            comment: '',
            type: 'start',
            conditions: [],
            effect: [{
                type: 'triggerlua',
                code: `
                    function onStart(id)
                        insertChat(id, 960, 'char', 'lua inserted')
                    end
                `,
            }],
        }],
        chats: [{ id: 'chat-a', name: 'Synthetic chat', note: '', localLore: [], fmIndex: -1, message: messages }],
    } as unknown as character
    return {
        username: 'Synthetic user',
        characters: [owner],
        botPresets: [],
        botPresetsId: 0,
        plugins: [],
        pluginCustomStorage: {},
        statics: { messages: 0 },
        aiModel: 'test-model',
        maxContext: 500,
        maxResponse: 0,
        promptTemplate: [{ type: 'chat', rangeStart: 0, rangeEnd: 'end' }],
        promptSettings: { trimStartNewChat: true, sendName: false, sendChatAsSystem: false, postEndInnerFormat: '' },
        promptInfoInsideChat: false,
        promptTextInfoInsideChat: false,
        customPromptTemplateToggle: '',
        globalChatVariables: {},
        mainPrompt: '',
        additionalPrompt: '',
        globalNote: '',
        jailbreak: '',
        jailbreakToggle: false,
        chainOfThought: false,
        personaPrompt: false,
        promptPreprocess: false,
        descriptionPrefix: '',
        formatingOrder: [],
        bias: [],
        removeIncompleteResponse: false,
        streamingDisplayOptimizationMode: 'off',
        autoContinueMinTokens: 0,
        autoContinueChat: false,
        igpPrompt: '',
        notification: false,
        ttsAutoSpeech: false,
        supaModelType: 'none',
        hanuraiEnable: false,
        hypav2: false,
        hypaV3: false,
        inlayErrorResponse: false,
        presetRegex: [],
        outputImageModal: false,
        rememberToolUsage: false,
    } as unknown as Database
}

async function bootWindowedConversation(
    messages: Message[],
    configure?: (seed: Database) => void,
    configureWorkingSet?: (db: Database) => void,
) {
    const { resetScriptCache } = await import('./scripts')
    resetScriptCache()
    const seed = syntheticDatabase(messages)
    configure?.(seed)
    const name = `history-window-send-${crypto.randomUUID()}`
    const factory = new IDBFactory()
    const store = new IndexedDbPersistentDataStore(
        name,
        factory,
        IDBKeyRange,
    )
    await store.open()
    await store.replaceFromDatabase(structuredClone(seed))
    configureWorkingSet?.(seed)
    // The working set lives in DBState, as in the app.
    DBState.db = seed
    selectedCharID.set(0)
    const selected = () => DBState.db.characters[0]
    const state: PersistentDataRuntimeStateAdapter = {
        captureWorkingSetDatabase: () => DBState.db,
        captureRoot: () => capturePersistentRoot(DBState.db),
        captureSelectedCharacter: () => selected() ?? null,
        captureCharacter: (id) => DBState.db.characters.find((candidate) => candidate.chaId === id) ?? null,
        getSelectedCharacterId: () => selected()?.chaId,
        getSelectedConversationId: () => selected()?.chats[selected().chatPage ?? 0]?.id,
        replaceDatabase: (next) => { DBState.db = next },
        publishCharacter: (next) => { DBState.db.characters[0] = next },
        publishConversation: (_characterId, conversation, nextCharacter) => {
            if (nextCharacter) DBState.db.characters[0] = nextCharacter
            else DBState.db.characters[0].chats[DBState.db.characters[0].chatPage ?? 0] = conversation
        },
        publishConversationReplacement: (result) => {
            publishPersistentConversationReplacementToWorkingSet(DBState.db, result)
        },
        canUseWindowedSelectedConversation: () => current.windowed,
        isConversationOperationActive: () => false,
        conversationViewportRowBudget: 64,
    }
    const backgroundErrors: unknown[] = []
    current.store = store
    current.runtime = createPersistentDataRuntime({
        store,
        state,
        onBackgroundError: (error) => { backgroundErrors.push(error) },
        prepareDatabase: async (candidate) => candidate,
    })
    await current.runtime.initializeActiveWorkingSet(DBState.db)
    await vi.waitFor(
        () => expect(current.runtime.getSelectedConversationMode()).toBe(current.windowed ? 'windowed' : 'complete'),
        { timeout: 5_000 },
    )
    async function connect() {
        const reopened = new IndexedDbPersistentDataStore(name, factory, IDBKeyRange)
        await reopened.open()
        return reopened
    }
    return { store, databaseName: name, backgroundErrors, connect, async reopen() {
        return (await (await connect()).readConversation('character-a', 'chat-a'))!.value
    } }
}

function requestedMessages(): string[][] {
    return vi.mocked(requestChatData).mock.calls.map(([argument]) =>
        (argument.formated as { content: string }[]).map(message => message.content))
}

let restoreFetch: (() => void) | null = null

beforeEach(() => {
    vi.mocked(requestChatData).mockReset()
    current.windowed = true
    current.limited = null
})

afterEach(async () => {
    if (current.pluginApi) {
        await (await import('../plugins/apiV3/v3.svelte')).loadV3Plugins([])
        current.pluginApi = null
        vi.mocked(getPluginPermissionStore).mockRestore()
    }
})

beforeAll(async () => {
    const jsonLuaSource = await readFile(resolve(process.cwd(), 'public/lua/json.lua'), 'utf8')
    const outputLuaWasm = await readFile(resolve(process.cwd(), 'src/ts/process/lua/worker.wasm'))
    const fetch = globalThis.fetch
    globalThis.fetch = vi.fn(async (url: RequestInfo | URL) => String(url) === outputLuaWasmUrl
        ? new Response(new Uint8Array(outputLuaWasm), { headers: { 'Content-Type': 'application/wasm' } })
        : new Response(jsonLuaSource, { status: 200 })) as typeof globalThis.fetch
    restoreFetch = () => { globalThis.fetch = fetch }
    // The Lua runtime loads its WebAssembly from disk only when no browser globals are present,
    // so its factory is created once here before the send runs with the DOM in place.
    const { runScripted } = await import('./scriptings')
    DBState.db = syntheticDatabase([])
    selectedCharID.set(0)
    const browserGlobals = new Map(
        ['window', 'document', 'navigator', 'location'].map((key) =>
            [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const),
    )
    try {
        for (const key of browserGlobals.keys()) Reflect.deleteProperty(globalThis, key)
        await runScripted(`listenEdit('editInput', function(id, value, meta) return value end)`, {
            char: { chaId: 'lua-warm-up' } as never,
            chat: { message: [] } as never,
            data: 'input',
            mode: 'editInput',
        })
    } finally {
        for (const [key, descriptor] of browserGlobals) {
            if (descriptor) Object.defineProperty(globalThis, key, descriptor)
        }
    }
})

afterAll(() => {
    restoreFetch?.()
})

describe('a windowed send through the production runtime', () => {
    it.each(['direct', 'expanded'])('uses a shared complete lease for %s full-history background CBS', async (kind) => {
        await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.characters[0].chats[0].scriptstate = { $expanded: '{{history}}' }
        })
        const { acquireLiveDisplayParserLease } = await import('../liveDisplayParserLease')
        const { risuChatParser } = await import('../parser/parser.svelte')
        const shared = vi.spyOn(current.runtime, 'acquireCompleteConversation')
        const controller = new AbortController()
        const lease = await acquireLiveDisplayParserLease({
            source: kind === 'direct' ? '{{history}}' : '{{getvar::expanded}}',
            character: DBState.db.characters[0], signal: controller.signal, parseFirst: true,
        })
        try {
            expect(shared).toHaveBeenCalledOnce()
            if (kind === 'expanded') {
                expect(lease?.projection?.parsedSource).toBe('{{history}}')
                const parser = lease!.projection!.context.parserContext
                const result = risuChatParser(lease!.projection!.parsedSource!, {
                    ...parser, db: parser.database, chara: parser.character,
                })
                expect(result).toContain('m0')
                expect(parser.historyAccess!.row(999)?.data).toBe('m999')
                expect(result).toBe(risuChatParser('{{history}}', { db: DBState.db, chara: DBState.db.characters[0] }))
                parser.historyAccess!.assertComplete()
            }
        } finally { lease?.release(); controller.abort(); shared.mockRestore() }
    })
    it('orders concurrent parser variable increments before reentrant script callbacks', async () => {
        const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.characters[0].chats[0].scriptstate = { $counter: '0' }
        })
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const increment = '{{setvar::counter::{{calc::{{getvar::counter}}+1}}}}{{getvar::counter}}'
        expect(await Promise.all([
            parseRisuChat(increment, { runVar: true }),
            parseRisuChat(increment, { runVar: true }),
            parseRisuChat('{{getvar::counter}}'),
        ])).toEqual(['1', '2', '2'])
        const hook = async (data: string) => `${data}:${await parseRisuChat(increment, { runVar: true })}`
        pluginV2.editprocess.add(hook)
        try {
            expect(await parseRisuChat(increment, { runVar: true, processRegex: true })).toBe('3:4')
        } finally { pluginV2.editprocess.delete(hook) }
        expect((await reopen()).scriptstate.$counter).toBe('4')
        expect(backgroundErrors).toEqual([])
    })
    it.each([false, true])('aborts a queued parser call promptly without letting a later write overtake its predecessor (history: %s)', async (needsHistory) => {
        const { store, reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.characters[0].chats[0].scriptstate = { $counter: '0' }
        })
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        let entered!: () => void
        const reading = new Promise<void>((resolve) => { entered = resolve })
        let release!: () => void
        const held = new Promise<void>((resolve) => { release = resolve })
        const acquire = store.acquireRevision.bind(store)
        const spy = vi.spyOn(store, 'acquireRevision').mockImplementationOnce(async (revision) => {
            const lease = await acquire(revision)
            const read = lease.readConversationWindow.bind(lease)
            lease.readConversationWindow = async (query) => {
                entered()
                await held
                return read(query)
            }
            return lease
        })
        const increment = '{{setvar::counter::{{calc::{{getvar::counter}}+1}}}}{{getvar::counter}}'
        if (needsHistory) spy.mockImplementationOnce(async (revision) => {
            await held
            return acquire(revision)
        })
        const first = parseRisuChat('{{previouschatlog::0}}|' + increment, { runVar: true })
        const controller = new AbortController()
        let queued: Promise<string> | undefined
        let later: Promise<string> | undefined
        let laterSettled = false
        try {
            await reading
            queued = parseRisuChat((needsHistory ? '{{previouschatlog::0}}|' : '') + increment, { runVar: true }, controller.signal)
            let rejection: unknown
            void queued.catch((error) => { rejection = error })
            controller.abort()
            await vi.waitFor(() => expect(rejection).toMatchObject({ name: 'AbortError' }))
            later = parseRisuChat(increment, { runVar: true })
            void later.then(() => { laterSettled = true })
            // Drain queued continuations without releasing the first read.
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(laterSettled).toBe(false)
            release()
            expect(await first).toBe('m0|1')
            expect(await later).toBe('2')
            expect((await reopen()).scriptstate.$counter).toBe('2')
            expect(backgroundErrors).toEqual([])
        } finally {
            release()
            await Promise.allSettled([first, ...(queued ? [queued] : []), ...(later ? [later] : [])])
            spy.mockRestore()
        }
    })
    it.each(['variable', 'inject'])('persists a delayed parser %s write to the invocation conversation after navigation', async (effect) => {
        const { store, reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = effect === 'inject'
                ? [{ type: 'editprocess', in: 'm999', out: '@@inject', flag: 'g', ableFlag: true }] as any : []
            seed.characters[0].triggerscript = []
            seed.characters[0].chats.push({ ...seed.characters[0].chats[0], id: 'chat-b',
                message: [{ role: 'user', data: 'other conversation' }], scriptstate: {} })
        })
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        let entered!: () => void
        const reading = new Promise<void>((resolve) => { entered = resolve })
        let release!: () => void
        const wait = new Promise<void>((resolve) => { release = resolve })
        const acquire = store.acquireRevision.bind(store)
        let delayed = false
        const spy = vi.spyOn(store, 'acquireRevision').mockImplementation(async (revision) => {
            const lease = await acquire(revision)
            const read = lease.readConversationWindow.bind(lease)
            lease.readConversationWindow = async (query) => {
                if (!delayed && query.conversationId === 'chat-a') {
                    delayed = true
                    entered()
                    await wait
                }
                return read(query)
            }
            return lease
        })
        const pending = parseRisuChat('{{lastmessage}}|{{setvar::captured::yes}}{{getvar::captured}}', {
            runVar: true, processRegex: effect === 'inject', messageIndex: 0,
        })
        try {
            await reading
            await current.runtime.activateConversation('chat-b')
            release()
            expect(await pending).toBe(effect === 'inject' ? '|yes' : 'm999|yes')
            await current.runtime.flushPendingData('parser-navigation')
            expect((await reopen()).scriptstate.$captured).toBe('yes')
            expect((await reopen()).message[0].data).toBe(effect === 'inject' ? 'm999|yes' : 'm0')
            expect((await store.readConversation('character-a', 'chat-b'))?.value.scriptstate?.$captured).toBeUndefined()
            expect((await store.readConversation('character-a', 'chat-b'))?.value.message[0].data).toBe('other conversation')
            expect(backgroundErrors).toEqual([])
        } finally { release(); spy.mockRestore() }
    })

    it.each([
        { target: 'an earlier message', index: 100 },
        { target: 'the streaming reply', index: MESSAGES },
    ])('keeps a streaming reply when a parser inject stores $target of the windowed conversation', async ({ index }) => {
        const { store, connect, reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), seed => {
            seed.characters[0].triggerscript = []
        })
        const reader = await connect()
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        const runtime = current.runtime
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const reply = await whileStreaming({ runtime, length: MESSAGES, windowed: true }, async ({ chunk }) => {
            await runtime.flushPendingData('partial-reply')
            const source = runtime.getActiveConversationViewportSource()!
            await source.ensureRange({ startIndex: index, limit: 1, reason: 'viewport' })
            const version = source.snapshot().historyVersion!
            const commit = store.commit.bind(store)
            let grown = false
            const spy = vi.spyOn(store, 'commit').mockImplementation(async request => {
                const result = await commit(request)
                if (!grown && JSON.stringify(request).includes('STORED:plugin note')) {
                    grown = true
                    const committed = await reader.readConversationWindow({
                        characterId: 'character-a', conversationId: 'chat-a', startIndex: index, limit: 1,
                    })
                    expect(committed?.value.messages[0].data).toBe('STORED:plugin note')
                    chunk('next streamed chunk')
                    await vi.waitFor(() => expect(source.snapshot().rowAt(MESSAGES)?.message.data).toBe('next streamed chunk'))
                }
                return result
            })
            try {
                expect(await parseRisuChat('WRITE:plugin note', { processRegex: true, messageIndex: index })).toBe('plugin note')
                await runtime.flushPendingData('parser-inject')
                expect(grown).toBe(true)
                expect(runtime.pendingWorkingSetRefreshRevision).toBeNull()
                expect(source.snapshot().historyChangesSince?.(version)?.some(change => change.start <= index && index < change.end)).toBe(true)
                if (index !== MESSAGES) expect((await liveMessage(runtime, index))?.data).toBe('STORED:plugin note')
                await runtime.mutateConversationBinding('character-a', 'chat-a', { bindedPersona: 'persona-id' },
                    patch => Object.assign(DBState.db.characters[0].chats[0], patch))
                await parseRisuChat('{{setvar::during_stream::kept}}', { runVar: true })
            } finally { spy.mockRestore() }
        })
        await runtime.flushPendingData('streamed-reply')
        const stored = await reopen()
        expect(stored.message).toHaveLength(MESSAGES + 1)
        expect(stored.message[100].data).toBe(index === 100 ? 'STORED:plugin note' : 'WRITE:outside')
        expect(stored.message.at(-1)).toMatchObject({ chatId: reply.chatId, data: finalText })
        expect(stored).toMatchObject({ bindedPersona: 'persona-id', scriptstate: { $during_stream: 'kept' } })
        expect(backgroundErrors).toEqual([])
    })

    async function pluginFixture(edit?: SetterCase, triggerReplacesList = false) {
        const messages = storedMessages()
        if (edit === 'legacy row') delete messages[0].chatId
        if (edit === 'unread copy predating user message') messages[MESSAGES - 1] = { role: 'user', data: 'latest prompt', chatId: 'latest-user' }
        const { connect, backgroundErrors } = await bootWindowedConversation(messages, seed => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            if (!edit) installOutputTrigger(seed, triggerReplacesList)
        })
        const runtime = current.runtime
        const access = createStreamingPluginAccess(runtime)
        return { runtime, access, connect, length: MESSAGES, windowed: true, backgroundErrors }
    }

    async function nestedFixture(windowed: boolean, configure?: (db: Database) => void) {
        current.windowed = windowed
        const result = await bootWindowedConversation(storedMessages(), seed => {
            seed.characters[0].customscript = []
            seed.aiModel = seed.subModel = 'pluginmodel:::' + outputPluginName
            seed.requestRetrys = 0
            installOutputTrigger(seed)
            configure?.(seed)
        })
        const api = await openOutputRequestPlugin(() => current.pluginApi!)
        return { ...result, api, runtime: current.runtime, windowed, length: MESSAGES, runNestedRequest }
    }

    registerNestedRequestFailureCases(nestedFixture)
    registerNestedMcpCases(nestedFixture)

    it('lets a beforeRequest hook return and repair freshly read rows after generation ends', async () => {
        const fixture = await nestedFixture(true)
        let repair: Promise<void> | undefined
        let scope: string | undefined
        await fixture.api.addRisuReplacer('beforeRequest', async messages => {
            scope = (await readPluginChat(fixture.api)).id
            return messages
        })
        fixture.api.risunestOnGenerationEnd(event => {
            if (event.status !== 'completed' || event.conversationId !== scope) return
            repair = (async () => {
                const chat = await readPluginChat(fixture.api)
                chat.message[0].data = 'repaired after ' + chat.scriptstate.$result
                await fixture.api.setChatToIndex(0, 0, chat)
            })()
            return repair
        })
        fixture.api.addProvider(outputPluginName, async () => {
            const chat = await readPluginChat(fixture.api)
            chat.message[1].data = 'provider save'
            await fixture.api.setChatToIndex(0, 0, chat)
            return { success: true, content: 'direct save' }
        })
        await whileStreaming(fixture, async ({ finishStream }) => {
            await fixture.runNestedRequest()
            finishStream()
        })
        await vi.waitFor(() => expect(repair).toBeDefined())
        await repair
        const final = await fixture.reopen()
        expect(final.message[0].data).toBe('repaired after direct save')
        expect(final.message[1].data).toBe('provider save')
    })

    it('keeps script edits pending when the requested provider permission is denied', async () => {
        const fixture = await nestedFixture(false, seed => {
            const effects = seed.characters[0].triggerscript[0].effect
            effects.unshift({ type: 'modifychat', index: '0', value: 'pending script edit' })
            effects.push({ type: 'showAlert', alertType: 'input', inputVar: 'answer', value: 'Input after denial' })
        })
        const { getPluginPermissionStore } = await import('../storage/nativePluginPermissions')
        const { alertConfirm, alertInput } = await import('../alert')
        vi.spyOn(getPluginPermissionStore(), 'isGranted').mockResolvedValue(false)
        let deny: () => void
        vi.mocked(alertConfirm).mockImplementationOnce(() => new Promise(resolve => { deny = () => resolve(false) }))
        vi.mocked(alertInput).mockRejectedValueOnce(new Error('dialog closed'))
        fixture.api.addProvider(outputPluginName, async () => ({ success: true, content: 'unexpected' }))
        await whileStreaming(fixture, async ({ finishStream }) => {
            await fixture.runNestedRequest()
            finishStream()
            await vi.waitFor(() => expect(deny).toBeTypeOf('function'))
            try {
                expect((await fixture.reopen()).message[0].data).toBe('m0')
            } finally {
                deny()
            }
        }, undefined, /dialog closed/)
        expect((await fixture.reopen()).message[0].data).toBe('m0')
    })

    it("continues a nested provider retry from the first attempt's saved conversation", async () => {
        const fixture = await nestedFixture(true, seed => { seed.requestRetrys = 1 })
        fixture.api.addProvider(outputPluginName, async () => {
            const chat = await readPluginChat(fixture.api)
            if (chat.message[0].data !== 'saved before retry') {
                chat.message[0].data = 'saved before retry'
                await fixture.api.setChatToIndex(0, 0, chat)
                return { success: false, content: 'retry this request' }
            }
            return { success: true, content: chat.message[0].data }
        })
        await whileStreaming(fixture, async ({ finishStream }) => {
            await fixture.runNestedRequest()
            finishStream()
        })
        const saved = await fixture.reopen()
        expect(saved.message[0].data).toBe('saved before retry')
        expect(saved.scriptstate.$result).toBe('saved before retry')
    })

    describe.each([true, false])('a registered plugin in an output request (windowed %s)', windowed => {
        const overlappingLua = `
            onOutput = async(function(id)
                local first = simpleLLM(id, 'first')
                local second = simpleLLM(id, 'second')
                setChatVar(id, 'first', first:await().result)
                setChatVar(id, 'second', second:await().result)
            end)
        `

        it('stores both overlapping Lua requests that use the registered provider', async () => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.characters[0].triggerscript[0].effect = [{ type: 'triggerlua', code: overlappingLua }]
            })
            fixture.api.addProvider(outputPluginName, async ({ prompt_chat }) => ({
                success: true, content: 'reply to ' + prompt_chat[0].content,
            }))
            await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                await fixture.runNestedRequest()
                finishStream()
            })
            expect((await fixture.reopen()).scriptstate).toMatchObject({ $first: 'reply to first', $second: 'reply to second' })
        })

        it('runs both plugin-free Lua requests before either echo finishes', async () => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.aiModel = 'echo_model'
                seed.echoDelay = 123
                seed.echoMessage = 'echo result'
                seed.characters[0].triggerscript[0].effect = [{ type: 'triggerlua', code: overlappingLua }]
            })
            const release = deferred<void>()
            const sleep = clock.sleep
            let waiting = 0
            const delay = vi.spyOn(clock, 'sleep').mockImplementation(ms => {
                if (ms !== 123_000) return sleep(ms)
                waiting++
                return release.promise
            })
            try {
                await whileStreaming(fixture, async ({ finishStream }) => {
                    await fixture.runNestedRequest()
                    await fixture.runNestedRequest()
                    finishStream()
                    try {
                        await vi.waitFor(() => expect(waiting).toBe(2))
                    } finally { release.resolve() }
                })
            } finally { delay.mockRestore() }
            expect((await fixture.reopen()).scriptstate).toMatchObject({ $first: 'echo result', $second: 'echo result' })
        })

        it('settles overlapping Lua requests on cancellation while the first provider is still waiting', async () => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.characters[0].triggerscript[0].effect = [{ type: 'triggerlua', code: overlappingLua }]
            })
            const release = deferred<void>()
            const callbacks: string[] = []
            fixture.api.addProvider(outputPluginName, async ({ prompt_chat }) => {
                callbacks.push(prompt_chat[0].content)
                await release.promise
                return { success: true, content: 'late result' }
            })
            await whileStreaming(fixture, async ({ finishStream, cancel, sending }) => {
                await fixture.runNestedRequest()
                await fixture.runNestedRequest()
                finishStream()
                try {
                    await vi.waitFor(() => expect(callbacks).toContain('first'))
                    cancel()
                    let settled = false
                    void sending.then(() => { settled = true }, () => { settled = true })
                    await vi.waitFor(() => expect(settled).toBe(true))
                } finally { release.resolve() }
            }, undefined, false)
            expect(callbacks).toEqual(['first'])
            const stored = await fixture.reopen()
            expect(stored.scriptstate?.$first).toBeUndefined()
            expect(stored.scriptstate?.$second).toBeUndefined()
        })

        it('keeps Lua message and variable edits made while its provider awaits a save', async () => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.characters[0].triggerscript[0].effect = [{ type: 'triggerlua', code: `
                    onOutput = async(function(id)
                        local request = simpleLLM(id, 'save')
                        alertInput(id, 'wait for save'):await()
                        alertNormal(id, 'editing')
                        string.gsub('edit', 'edit', function()
                            setChat(id, 998, 'Lua edit')
                            return ''
                        end)
                        setChatVar(id, 'luaVar', 'Lua variable')
                        request:await()
                        setChatVar(id, 'observed', getChat(id, 999).data .. ' ' .. getChatVar(id, 'pluginVar'))
                    end)
                ` }]
            })
            const saving = deferred<void>()
            const release = deferred<void>()
            const { alertInput, alertNormal } = await import('../alert')
            vi.mocked(alertNormal).mockClear()
            vi.mocked(alertInput).mockImplementationOnce(async () => { await saving.promise; return '' })
            fixture.api.addProvider(outputPluginName, async () => {
                const chat = await readPluginChat(fixture.api)
                chat.message[999].data = 'plugin edit'
                chat.scriptstate = { ...chat.scriptstate, $pluginVar: 'plugin variable' }
                const commit = fixture.store.commit.bind(fixture.store)
                vi.spyOn(fixture.store, 'commit').mockImplementationOnce(async intent => {
                    saving.resolve()
                    await release.promise
                    return commit(intent)
                })
                await fixture.api.setChatToIndex(0, 0, chat)
                return { success: true, content: 'saved' }
            })
            await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                finishStream()
                try {
                    await vi.waitFor(() => expect(alertNormal).toHaveBeenCalledWith('editing'), { timeout: 3000 })
                } finally { saving.resolve(); release.resolve() }
            })
            const stored = await fixture.reopen()
            expect(stored.message[998]).toMatchObject({ chatId: 'id-998', data: 'Lua edit' })
            expect(stored.message[999]).toMatchObject({ chatId: 'id-999', data: 'plugin edit' })
            expect(stored.scriptstate).toMatchObject({
                $luaVar: 'Lua variable', $pluginVar: 'plugin variable', $observed: 'plugin edit plugin variable',
            })
        })

        it.each(['plugin', 'ordinary'] as const)('continues after Lua exits with a pending %s request', async provider => {
            const fixture = await nestedFixture(windowed, seed => {
                if (provider === 'ordinary') {
                    seed.aiModel = 'echo_model'
                    seed.echoDelay = 123
                }
                seed.characters[0].triggerscript[0].effect = [
                    { type: 'triggerlua', code: `
                        onOutput = async(function(id)
                            simpleLLM(id, 'run in background')
                            alertInput(id, 'wait for provider'):await()
                            alertNormal(id, 'leaving Lua')
                        end)
                    ` },
                    { type: 'v2GetMessageAtIndex', index: '999', indexType: 'value', outputVar: 'observed', indent: 0 },
                ]
            })
            const entered = deferred<void>()
            const release = deferred<void>()
            const { alertInput, alertNormal } = await import('../alert')
            vi.mocked(alertNormal).mockClear()
            vi.mocked(alertInput).mockImplementationOnce(async () => { await entered.promise; return '' })
            const sleep = clock.sleep
            const delay = vi.spyOn(clock, 'sleep').mockImplementation(ms => {
                if (ms !== 123_000) return sleep(ms)
                entered.resolve()
                return release.promise
            })
            if (provider === 'plugin') {
                fixture.api.addProvider(outputPluginName, async () => {
                    const chat = await readPluginChat(fixture.api)
                    entered.resolve()
                    await release.promise
                    chat.message[999].data = 'saved by detached provider'
                    await fixture.api.setChatToIndex(0, 0, chat)
                    return { success: true, content: 'finished' }
                })
            }
            try {
                await whileStreaming(fixture, async ({ sending, finishStream }) => {
                    await fixture.runNestedRequest()
                    finishStream()
                    try {
                        await vi.waitFor(() => expect(alertNormal).toHaveBeenCalledWith('leaving Lua'))
                        if (provider === 'ordinary') {
                            let finished = false
                            void sending.then(() => { finished = true }, () => { finished = true })
                            await vi.waitFor(() => expect(finished).toBe(true))
                        }
                    } finally { entered.resolve(); release.resolve() }
                })
            } finally { delay.mockRestore() }
            const stored = await fixture.reopen()
            const expected = provider === 'plugin' ? 'saved by detached provider' : 'm999'
            expect(stored.message[999]).toMatchObject({ chatId: 'id-999', data: expected })
            expect(stored.scriptstate.$observed).toBe(expected)
        })

        it.each([true, false])('checkpoints a nested command before a later effect fails only when a read-only replacer runs (registered %s)', async withReplacer => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.aiModel = 'echo_model'
                const triggers = seed.characters[0].triggerscript
                const request = triggers[0].effect.pop()!
                triggers.push({ type: 'manual', comment: 'request-model', conditions: [], effect: [request] })
                triggers[0].effect.push(
                    { type: 'modifychat', index: '998', value: 'before nested command' },
                    { type: 'command', value: '/trigger request-model' },
                    { type: 'showAlert', alertType: 'input', inputVar: 'answer', value: 'Input after model request' },
                    { type: 'modifychat', index: '999', value: 'unreachable' },
                )
            })
            const { alertInput } = await import('../alert')
            vi.mocked(alertInput).mockRejectedValueOnce(new Error('dialog closed'))
            const observed: string[] = []
            if (withReplacer) await fixture.api.addRisuReplacer('beforeRequest', async messages => {
                observed.push((await fixture.reopen()).message.at(-1)!.data)
                return messages
            })
            await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                finishStream()
            }, undefined, /dialog closed/)
            expect(observed).toEqual(withReplacer ? ['reply edited by trigger'] : [])
            const final = await fixture.reopen()
            if (withReplacer) expect(final.message.at(-1)?.data).toBe('reply edited by trigger')
            expect(final.message[998].data).toBe(withReplacer ? 'before nested command' : 'm998')
            expect(final.message[999].data).toBe('m999')
        })
        it.each(['provider', 'replacer'])('awaits a saved %s edit and continues the trigger from the published conversation', async callback => {
            const fixture = await nestedFixture(windowed, seed => {
                if (callback === 'replacer') {
                    seed.aiModel = 'echo_model'
                    seed.echoMessage = 'nested result'
                }
                seed.characters[0].triggerscript[0].effect.push(
                    { type: 'v2GetMessageAtIndex', index: String(MESSAGES - 1), indexType: 'value', outputVar: 'observed', indent: 0 },
                    { type: 'modifychat', index: String(MESSAGES - 2), value: 'trigger resumed' },
                )
            })
            let saved: Chat
            async function edit() {
                const chat = await readPluginChat(fixture.api)
                expect(chat.message.at(-1)?.data).toBe('reply edited by trigger')
                chat.message[0].data = 'saved outside the viewport'
                chat.message[MESSAGES - 1].data = 'translation'
                chat.message[MESSAGES].data = 'reply edited by plugin'
                await fixture.api.setChatToIndex(0, 0, chat)
                saved = await fixture.reopen()
            }
            if (callback === 'provider') {
                fixture.api.addProvider(outputPluginName, async () => {
                    await edit()
                    return { success: true, content: 'nested result' }
                })
            } else {
                await fixture.api.addRisuReplacer('beforeRequest', async messages => { await edit(); return messages })
                await fixture.api.addRisuReplacer('afterRequest', async value => {
                    const patch = await fixture.api.risunestPatchConversation({
                        characterId: 'character-a', conversationId: 'chat-a', mutationId: 'translation',
                        chatVariables: [], messages: [{ index: 0, messageId: 'id-0', set: { __translated: true } }],
                    })
                    expect(patch.status).toBe('applied')
                    return value + ' after hook'
                })
            }
            const reply = await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                finishStream()
            })
            const expected = storedMessages().map(row => ({ id: row.chatId, data: row.data }))
            expected[0].data = 'saved outside the viewport'
            expected[MESSAGES - 1].data = 'translation'
            expected.push({ id: reply.chatId, data: 'reply edited by plugin' })
            const rows = (chat: Chat) => chat.message.map(row => ({ id: row.chatId, data: row.data }))
            expect(rows(saved!)).toEqual(expected)
            expected[MESSAGES - 2].data = 'trigger resumed'
            const final = await fixture.reopen()
            expect(rows(final)).toEqual(expected)
            expect(final.scriptstate).toMatchObject({ $observed: 'translation', $result: callback === 'provider' ? 'nested result' : 'nested result after hook' })
            if (callback === 'replacer') expect(final.message[0]).toMatchObject({ __translated: true })
        })

        it.each(['runtrigger', 'command', 'v2Command'] as const)('resumes a nested Lua LLM and its enclosing %s after a streaming provider reorders rows', async type => {
            const fixture = await nestedFixture(windowed, seed => {
                const triggers = seed.characters[0].triggerscript
                triggers[0].effect.splice(1, 1,
                    type === 'runtrigger'
                        ? { type, value: 'translate' }
                        : { type, value: '/trigger translate | /trigger observe', valueType: 'value', indent: 0 },
                    { type: 'v2GetMessageAtIndex', index: '998', indexType: 'value', outputVar: 'outer', indent: 0 },
                )
                triggers.push({ type: 'manual', comment: 'observe', conditions: [], effect: [
                    { type: 'v2GetMessageAtIndex', index: '998', indexType: 'value', outputVar: 'piped', indent: 0 },
                ] }, { type: 'manual', comment: 'translate', conditions: [], effect: [
                    { type: 'setvar', var: 'stage', operator: '=', value: 'before Lua' },
                    { type: 'triggerlua', code: `
                        translate = async(function(id)
                            local index = 998
                            setChat(id, 996, 'before nested request')
                            setChatVar(id, 'stage', 'from Lua')
                            local answer = LLM(id, {{role = 'user', content = 'translate'}}, false, {streaming = true})
                            setChatVar(id, 'observedStage', getChatVar(id, 'stage'))
                            setChat(id, index, getChat(id, index).data .. ' ' .. answer.result)
                        end)
                    ` },
                ] })
            })
            let published: Chat
            fixture.api.addProvider(outputPluginName, async () => ({
                success: true, content: new ReadableStream<string>({
                    async pull(stream) {
                        published = await fixture.reopen()
                        const chat = await readPluginChat(fixture.api)
                        const moved = chat.message.splice(999, 1)[0]
                        moved.data = 'moved translation'
                        chat.message.splice(998, 0, moved)
                        chat.scriptstate.$stage = 'from provider'
                        await fixture.api.setChatToIndex(0, 0, chat)
                        stream.enqueue('stream result')
                        stream.close()
                    },
                }, { highWaterMark: 0 }),
            }))
            const reply = await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                finishStream()
            })
            expect(published!.scriptstate.$stage).toBe('from Lua')
            expect(published!.message[996].data).toBe('before nested request')
            expect(published!.message.at(-1)!.data).toBe('reply edited by trigger')
            const expected = storedMessages()
            expected[996].data = 'before nested request'
            const moved = expected.pop()!
            moved.data = 'moved translation stream result'
            expected.splice(998, 0, moved)
            const final = await fixture.reopen()
            expect(final.message.slice(0, -1)).toEqual(expected)
            expect(final.message.at(-1)).toMatchObject({ chatId: reply.chatId, data: 'reply edited by trigger' })
            expect(final.scriptstate.$outer).toBe('moved translation stream result')
            if (type !== 'runtrigger') expect(final.scriptstate.$piped).toBe('moved translation stream result')
            expect(final.scriptstate.$observedStage).toBe('from provider')
        })

        it('saves an explicit Lua setFullChat copy taken before the plugin callback in commit order', async () => {
            const fixture = await nestedFixture(windowed, seed => {
                seed.characters[0].triggerscript[0].effect = [{ type: 'triggerlua', code: `
                    onOutput = async(function(id)
                        local original = getFullChat(id)
                        LLM(id, {{role = 'user', content = 'translate'}})
                        setChatVar(id, 'observed', getChat(id, 999).data)
                        setFullChat(id, original)
                    end)
                ` }]
            })
            fixture.api.addProvider(outputPluginName, async () => {
                const chat = await readPluginChat(fixture.api)
                chat.message[999].data = 'saved by plugin'
                await fixture.api.setChatToIndex(0, 0, chat)
                return { success: true, content: 'ok' }
            })
            const reply = await whileStreaming(fixture, async ({ finishStream }) => {
                await fixture.runNestedRequest()
                finishStream()
            })
            const final = await fixture.reopen()
            expect(final.scriptstate.$observed).toBe('saved by plugin')
            expect(final.message.slice(0, -1)).toEqual(storedMessages())
            expect(final.message.at(-1)).toMatchObject({ chatId: reply.chatId, data: finalText })
        })
    })

    function createStreamingPluginAccess(runtime: typeof current.runtime) {
        return createProductionPluginDatabaseAccess({
            owner: 'streaming-plugin',
            getLiveRuntime: () => runtime,
            getPersistentRevision: () => runtime.revision,
            commitPersistentUnitIntent: runtime.commitPersistentUnitIntent,
            flushPendingData: runtime.flushPendingDataLocally,
            assertPersistentMutationAllowed: runtime.assertPersistentMutationAllowed,
            getStorageAuthorityEpoch: runtime.getStorageAuthorityEpoch,
            getCompatibilityDatabase: () => DBState.db,
            getSelectedCharacterId: () => 'character-a',
            captureSelectedConversationTarget: runtime.captureSelectedConversationTarget,
            acquireCompleteConversation: runtime.acquireCompleteConversation,
            refreshSelectedConversationAfterReplacement: runtime.refreshSelectedConversationAfterReplacement,
            invalidateActiveConversationSession: runtime.invalidateActiveConversationSession,
            reportIdentityReplacementRejected: vi.fn(),
            getNavigationGeneration: runtime.getNavigationGeneration,
            readPluginStorageSnapshot: async () => ({}),
            snapshot: <T>(value: T) => JSON.parse(JSON.stringify(value)) as T,
        })
    }

    it.each(setterCases)('keeps a plugin write to a windowed streaming conversation (%s)', async edit => {
        const fixture = await pluginFixture(edit)
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await checkStreamingWrite(fixture, edit)
            expect(fixture.backgroundErrors).toEqual([])
        } finally { fixture.access.closeReadBaselines() }
    })

    // A list saved while the request waits makes the conversation complete.
    it.each(repeatedSaveCases.filter(edit => !edit.early))('stores every save of a held conversation while a windowed reply streams ($name, $through, IDs $withIds, legacy $legacy)', async edit => {
        const fixture = await pluginFixture(edit.legacy ? 'legacy row' : 'earlier message')
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await checkRepeatedSaves(fixture, edit)
            expect(fixture.backgroundErrors).toEqual([])
        } finally { fixture.access.closeReadBaselines() }
    })

    it.each([false, true])('stores the processed final chunk once when the complete output regex is held (concurrent setter %s)', async concurrentSetter => {
        const messages = storedMessages().slice(0, 4)
        const { reopen, backgroundErrors } = await bootWindowedConversation(messages, seed => {
            seed.characters[0].emotionImages = [['smile', 'synthetic-smile.png']]
            seed.characters[0].customscript = [
                { type: 'editoutput', comment: '', in: 'via hook', out: '@@emo smile', flag: 'g', ableFlag: true },
                { type: 'editoutput', comment: '', in: 'final chunk', out: 'PROCESSED {{lastmessageindex}} / {{previouschatlog::0}}', flag: 'g', ableFlag: true },
            ]
            seed.characters[0].triggerscript = []
        })
        const runtime = current.runtime
        const lease = await runtime.acquireCompleteConversation('complete-output-regex-test', runtime.captureSelectedConversationTarget())
        const access = createStreamingPluginAccess(runtime)
        const { InMemoryWorker } = await import('../../../tests/support/regexWorker')
        const workerClient = await import('./regexWorkerClient')
        const worker = new InMemoryWorker()
        let releaseWorker: (() => void) | undefined
        const postMessage = worker.postMessage.bind(worker)
        vi.spyOn(worker, 'postMessage').mockImplementation(request => {
            const input = request.type === 'operation' ? request.operation.input : request.type === 'execute' ? request.input : undefined
            // Hold the text rule after the emotion rule has run on this snapshot.
            const afterEmotion = request.type === 'execute' || (request.type === 'operation' && request.operation.pattern === 'final chunk')
            if (!releaseWorker && afterEmotion && input?.includes(finalText)) {
                releaseWorker = () => postMessage(request)
            } else postMessage(request)
        })
        const client = vi.spyOn(workerClient, 'getSharedRegexWorkerClient').mockReturnValue(new workerClient.RegexWorkerClient(() => worker))
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        let hookPass = 0
        const hook = async (text: string) => text === finalText ? text + ' via hook ' + ++hookPass : text
        const previousEmotions = get(CharEmotion)
        CharEmotion.set({})
        pluginV2.editoutput.add(hook)
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            const reply = await whileStreaming({ runtime, length: messages.length, windowed: false }, async ({ signal, finishStream }) => {
                const call = { pluginName: 'streaming-plugin', signal }
                const chat = (await access.getChatFromIndex(0, 0, call))!
                finishStream()
                try {
                    await vi.waitFor(() => expect(releaseWorker).toBeDefined())
                    if (concurrentSetter) {
                        chat.message[0].data = 'edited during final regex'
                        await access.setChatToIndex(0, 0, chat, call)
                        expect((await liveMessage(runtime, 0))?.data).toBe('edited during final regex')
                    }
                } finally { releaseWorker?.() }
            })
            await runtime.flushPendingDataLocally('complete-output-regex-test')
            const stored = await reopen()
            expect(stored.message.map(row => row.chatId)).toEqual([...messages.map(row => row.chatId), reply.chatId])
            const firstText = concurrentSetter ? 'edited during final regex' : 'm0'
            expect(stored.message[0].data).toBe(firstText)
            expect(stored.message.at(-1)?.data).toBe(`streamed prefix and PROCESSED 4 / ${firstText} via hook 1`)
            expect(hookPass).toBe(1)
            expect(get(CharEmotion)['character-a']).toEqual([['smile', 'synthetic-smile.png', expect.any(Number)]])
            expect(backgroundErrors).toEqual([])
        } finally {
            CharEmotion.set(previousEmotions)
            pluginV2.editoutput.delete(hook)
            client.mockRestore()
            access.closeReadBaselines()
            lease.release()
        }
    })

    it.each([false, true])('applies a windowed setter and a patch while an output trigger waits for its request, unless the trigger replaced the message list (%s)', async replacesList => {
        const fixture = await pluginFixture(undefined, replacesList)
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await checkOutputProcessing(fixture, replacesList)
            expect(fixture.backgroundErrors).toEqual([])
        } finally { fixture.access.closeReadBaselines() }
    })

    it('reopens a generated message with the toggle values its prompt read', async () => {
        const { reopen } = await bootWindowedConversation(storedMessages(), seed => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.promptInfoInsideChat = true
            seed.customPromptTemplateToggle = 'short=Short=text\nlong=Long=textarea\nchoice=Style=select=first,second\nempty=Empty=text\n'
                + 'unset=Unset=select=first,second\nlocal=Local=select=first,second\noff=Off\non=On'
            seed.globalChatVariables = { toggle_short: 'plain text', toggle_long: 'one\ntwo', toggle_choice: '1', toggle_local: '0', toggle_off: '1', toggle_own: '1' }
            seed.characters[0].chats[0].GLGlobalVariables = { toggle_local: '1', toggle_off: '0', toggle_on: '1' }
            ;(seed.characters[0] as character).customModuleToggle = 'own=Own=select=x,y'
            seed.promptTemplate = [
                { type: 'plain', type2: 'normal', role: 'system', text: ['unset', 'local', 'off', 'on', 'own'].map(key => `${key}={{getglobalvar::toggle_${key}}}`).join(' ') },
                ...seed.promptTemplate,
            ]
        })
        const { sendChat } = await import('./index.svelte')
        vi.mocked(requestChatData).mockResolvedValueOnce({ type: 'success', result: 'answer' })
        await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
        expect(vi.mocked(requestChatData).mock.lastCall![0].formated[0].content).toBe('unset=0 local=1 off=0 on=1 own=1')
        const stored = await reopen()
        expect(stored.message.at(-1)?.promptInfo?.promptToggles).toEqual([
            { key: 'Short', value: 'plain text' },
            { key: 'Long', value: 'one\ntwo' },
            { key: 'Style', value: 'second' },
            { key: 'Unset', value: 'first' },
            { key: 'Local', value: 'second' },
            { key: 'On', value: 'ON' },
            { key: 'Own', value: 'y' },
        ])
    })

    it('allows parseRisuChat and its variable writes inside the provider callback without waiting for the send', async () => {
        const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.mainPrompt = '{{#when::1::is::1}}system{{/when}}{{#if 1}}prompt{{/if}}{{#pure}}plain{{/pure}}'
        })
        const complete = vi.spyOn(current.runtime, 'acquireCompleteConversation')
        const { sendChat } = await import('./index.svelte')
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        const results: string[] = []
        const { registerDisplayRow, DisplayReadRecord } = await import('./scriptVariableReads')
        const row = registerDisplayRow(() => 0)
        const reads = new DisplayReadRecord()
        reads.note('api_write')
        row.track('body', reads)
        vi.mocked(requestChatData).mockImplementationOnce(async () => {
            results.push(await parseRisuChat('{{lastmessageindex}}|{{previouschatlog::0}}'))
            const previousReload = get(ReloadChatPointer)[0] ?? 0
            results.push(await parseRisuChat('{{setvar::api_write::saved}}{{getvar::api_write}}', { runVar: true }))
            expect(get(ReloadChatPointer)[0] ?? 0).toBeGreaterThan(previousReload)
            results.push(await parseRisuChat('{{previouschatlog::0}}', { processRegex: true }))
            return { type: 'success', result: 'api answer' }
        })
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try { await expect(sendChat({ historyLimit: true })).resolves.toBe(true) }
        finally { row.dispose() }
        expect(results).toEqual(['999|m0', 'saved', 'm0'])
        const stored = await reopen()
        expect(stored.message.at(-1)?.data).toBe('api answer')
        expect(stored.scriptstate.$api_write).toBe('saved')
        expect(backgroundErrors).toEqual([])
        expect(complete).not.toHaveBeenCalled()
        complete.mockRestore()
    })

    it('keeps parser reads and variable commits available inside successive streaming output callbacks', async () => {
        const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
        })
        const { sendChat } = await import('./index.svelte')
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const { parseRisuChat } = await import('../plugins/parseRisuChat')
        const counts: string[] = []
        const output = async (data: string) => {
            counts.push(await parseRisuChat('{{lastmessageindex}}', { processRegex: true }))
            await parseRisuChat(`{{setvar::stream_calls::${counts.length}}}`, { runVar: true })
            return data
        }
        pluginV2.editoutput.add(output)
        current.snapshots = ['first token', 'second token']
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
            expect(counts.length).toBeGreaterThanOrEqual(2)
            expect(counts.every((count) => count === '1000')).toBe(true)
            const stored = await reopen()
            expect(stored.message.at(-1)?.data).toBe('second token')
            expect(stored.scriptstate.$stream_calls).toBe(String(counts.length))
            expect(backgroundErrors).toEqual([])
        } finally { pluginV2.editoutput.delete(output); current.snapshots = ['answer'] }
    })

    it.each(['success', 'streaming'] as const)('persists a delayed %s response while settings remain open', async (type) => {
        const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages())
        const { sendChat } = await import('./index.svelte')
        const { reserveGeneration } = await import('./generationState')
        const { beginGenerationEndRun, subscribeGenerationEnd } = await import('./generationEnd')
        const controller = new AbortController()
        const reservation = reserveGeneration(() => controller.abort())!
        const target = current.runtime.captureSelectedConversationTarget()!
        const navigation = current.runtime.getNavigationGeneration()
        const finish = vi.fn()
        const unsubscribe = subscribeGenerationEnd(finish)
        const run = beginGenerationEndRun(target)
        let entered!: () => void
        const requested = new Promise<void>(resolve => { entered = resolve })
        let release!: () => void
        const responseReady = new Promise<void>(resolve => { release = resolve })
        vi.mocked(requestChatData).mockImplementationOnce(async () => {
            entered()
            await responseReady
            return type === 'success'
                ? { type: 'success', result: 'hidden answer' }
                : { type: 'streaming', result: new ReadableStream({ start(stream) {
                    stream.enqueue({ response: 'hidden' })
                    stream.enqueue({ response: 'hidden answer' })
                    stream.close()
                } }) }
        })
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const sending = run.capture(() => sendChat({ historyLimit: true, signal: controller.signal }, reservation))
        try {
            await requested
            settingsOpen.set(true)
            expect(current.runtime.getNavigationGeneration()).toBe(navigation)
            expect(current.runtime.captureSelectedConversationTarget()?.conversationId).toBe(target.conversationId)
            release()
            await expect(sending).resolves.toBe(true)
            reservation.release()
            run.finish('completed')
            const stored = await reopen()
            expect(stored.message.filter(message => message.data === 'hidden answer')).toHaveLength(1)
            expect(finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
                characterId: target.characterId, conversationId: target.conversationId, status: 'completed',
            }))
            expect(backgroundErrors).toEqual([])
        } finally {
            release()
            await sending
            reservation.release()
            unsubscribe()
            settingsOpen.set(false)
        }
    })

    const tagListener = `
        listenEdit('editOutput', function(id, value)
            local tag = value:match('<s>(.-)</s>')
            return value .. tag
        end)
    `
    it.each([
        {
            send: 'a start handler that fails after stopping the send',
            code: 'function onStart(id) stopChat(id); local ctor = nil; return ctor.value end',
            snapshots: ['answer'], sent: false, dialog: /^Lua \(start\)\n.*attempt to index a nil value \(local 'ctor'\)/,
        },
        { send: 'a start handler that stops the send', code: 'function onStart(id) stopChat(id) end', snapshots: ['answer'], sent: false, dialog: null },
        { send: 'an output listener that fails only on a partial response', code: tagListener, snapshots: ['<s>hal', '<s>half</s> done'], sent: true, dialog: null },
        {
            send: 'an output listener that fails on the complete response',
            code: tagListener, snapshots: ['<s>half</s>', 'done without the tag'], sent: true,
            dialog: /^Lua \(editOutput\)\n.*attempt to concatenate a nil value \(local 'tag'\)/,
        },
    ])('shows a Lua error dialog for $send only when the handler fails on its final input', async ({ code, snapshots, sent, dialog }) => {
        await bootWindowedConversation(storedMessages(), seed => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = [{ type: 'start', comment: '', conditions: [], effect: [{ type: 'triggerlua', code }] }] as never
        })
        const { sendChat } = await import('./index.svelte')
        current.snapshots = snapshots
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(sent)
            if (dialog) expect(get(alertStore)).toMatchObject({ type: 'error', msg: expect.stringMatching(dialog) })
            else expect(alertStore.hasDialogs()).toBe(false)
        } finally {
            alertStore.set({ type: 'none', msg: '' })
            current.snapshots = ['answer']
            errors.mockRestore()
        }
    })

    it.each(['insert', 'remove'] as const)('persists the response after Lua %s moves its output target', async (action) => {
        const original = storedMessages()
        const { reopen, backgroundErrors } = await bootWindowedConversation(structuredClone(original), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = [{ type: 'start', conditions: [], effect: [{ type: 'triggerlua', code: `
                local moved = false
                listenEdit('editOutput', function(id, value, meta)
                    if not moved then
                        setChatVar(id, 'first_index', tostring(meta.index))
                        ${action === 'insert' ? "insertChat(id, 960, 'user', 'owned insert')" : 'removeChat(id, 960)'}
                        moved = true
                    else
                        setChatVar(id, 'later_index', tostring(meta.index))
                    end
                    return value
                end)
            ` }] }] as never
        })
        const { sendChat } = await import('./index.svelte')
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const output = vi.fn(async () => undefined)
        pluginV2.chatOutput.add(output)
        current.snapshots = ['preview', 'answer']
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
            const stored = await reopen()
            const index = action === 'insert' ? 1001 : 999
            expect(stored.message[index]).toMatchObject({ role: 'char', data: 'answer' })
            expect(stored.scriptstate).toMatchObject({ $first_index: '1000', $later_index: String(index) })
            expect(JSON.stringify(stored.message.slice(0, WINDOW_START))).toBe(JSON.stringify(original.slice(0, WINDOW_START)))
            expect(output).toHaveBeenCalledOnce()
            expect(backgroundErrors).toEqual([])
        } finally {
            pluginV2.chatOutput.delete(output)
            current.snapshots = ['answer']
        }
    })

    describe.each([true, false])('a slash command of a trigger (windowed %s)', windowed => {
        it.each([
            ['output', '/send added', ['m999', 'answer', 'added']],
            ['output', '/sendas first | /sendas second', ['answer', 'first', 'second']],
            ['output', '/comment added', ['m998', 'm999', 'answer<Comment>\nadded\n</Comment>']],
            ['output', '/del 2', ['m999', 'answer']],
            ['output', '/trigger inner', ['m999', 'answer', 'nested']],
            ['start', '/send added', ['m999', 'added', 'answer']],
            ['start', '/trigger inner', ['m999', 'nested', 'answer']],
        ])('writes its messages and completes the send (%s %s)', async (type, command, expected) => {
            current.windowed = windowed
            current.alertError.mockClear()
            const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
                seed.hypaV3Presets = []
                seed.characters[0].customscript = []
                seed.characters[0].triggerscript = [
                    { comment: '', type, conditions: [], effect: [{ type: 'command', value: command }] },
                    { comment: 'inner', type: 'manual', conditions: [], effect: [{ type: 'impersonate', role: 'char', value: 'nested' }] },
                ] as never
            })
            const { sendChat } = await import('./index.svelte')
            vi.spyOn(console, 'log').mockImplementation(() => undefined)

            await expect(sendChat({ historyLimit: windowed })).resolves.toBe(true)
            await current.runtime.flushPendingData('trigger-command')

            expect(current.runtime.getSelectedConversationMode()).toBe(windowed ? 'windowed' : 'complete')
            expect((await reopen()).message.slice(-expected.length).map(message => message.data)).toEqual(expected)
            expect(current.alertError).not.toHaveBeenCalled()
            expect(backgroundErrors).toEqual([])
        })
    })

    it.each([
        ['/del 0', ['greeting'], ['m899', 'answer']],
        ['/cut 5', ['greeting'], ['m899', 'answer']],
        ['/cut 3-6', ['greeting'], ['m899', 'answer']],
    ])('sends the greeting when a start trigger removes every loaded message (%s)', async (command, request, expected) => {
        current.alertError.mockClear()
        const { reopen } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.hypaV3Presets = []
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = [
                { comment: '', type: 'start', conditions: [], effect: [{ type: 'command', value: command }] },
            ] as never
        })
        const { sendChat } = await import('./index.svelte')
        vi.spyOn(console, 'log').mockImplementation(() => undefined)

        await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
        await current.runtime.flushPendingData('trigger-command')

        expect(requestedMessages()).toEqual([request])
        expect((await reopen()).message.slice(-expected.length).map(message => message.data)).toEqual(expected)
        expect(current.alertError).not.toHaveBeenCalled()
    })

    describe.each([
        ['windowed', true, true],
        ['completely loaded with limited history', false, true],
        ['without a limit', false, false],
    ] as const)('an input trigger (%s)', (_, windowed, limited) => {
        async function bootInputTrigger(effect: object[], configure?: (seed: Database) => void) {
            current.windowed = windowed
            current.limited = limited
            current.alertError.mockClear()
            vi.spyOn(console, 'log').mockImplementation(() => undefined)
            const booted = await bootWindowedConversation(storedMessages(), (seed) => {
                seed.hypaV3Presets = []
                seed.characters[0].customscript = []
                seed.characters[0].triggerscript = [
                    { comment: '', type: 'input', conditions: [], effect },
                    { comment: 'inner', type: 'manual', conditions: [], effect: [say('nested')] },
                    { comment: 'sender', type: 'manual', conditions: [], effect: [command('/multisend x'), say('nested')] },
                ] as never
                configure?.(seed)
            })
            const { openSelectedHistoryWindow, sendChat } = await import('./index.svelte')
            const { reserveGeneration } = await import('./generationState')
            const { runTrigger } = await import('./triggers')
            const { appendDefaultChatInput } = await import('../../lib/ChatScreens/defaultChatInput')
            const { captureConversationMutationTarget, isConversationMutationTargetCurrent } = await import('../conversationMutations')
            const abort = new AbortController()
            const reservation = reserveGeneration(() => abort.abort())!
            const generation = { signal: abort.signal, reservation }
            const owner = () => DBState.db.characters[0] as character
            const appendToWindow = async () => {
                const window = (await openSelectedHistoryWindow({ register: true, signal: abort.signal }))!
                try {
                    await runTrigger(owner(), 'input', { chat: window.chat, historyWindow: window.controller, generation })
                    return !abort.signal.aborted
                        && window.controller.applyRange(window.chat.message.length, 0, [typed()], 'append')
                } finally {
                    window.release()
                }
            }
            const appendToConversation = () => {
                const selected = () => [owner(), owner().chats[0], current.runtime.getActiveConversationSession()] as const
                return appendDefaultChatInput({
                    target: captureConversationMutationTarget(...selected()),
                    runInputTrigger: onConversationCommit =>
                        runTrigger(owner(), 'input', { chat: owner().chats[0], onConversationCommit, generation }),
                    processInput: async () => 'typed',
                    isTargetCurrent: target => !abort.signal.aborted && isConversationMutationTargetCurrent(target, ...selected()),
                    createMessage: typed,
                })
            }
            // The steps of the chat screen: the trigger, the typed message and its send.
            const send = async () => {
                try {
                    if (!await (limited ? appendToWindow() : appendToConversation())) return false
                    await expect(sendChat({ historyLimit: true, signal: abort.signal }, reservation)).resolves.toBe(true)
                    return true
                } finally {
                    reservation.release()
                    await current.runtime.flushPendingData('input-trigger')
                }
            }
            return { ...booted, send, abort, stored: async () => (await booted.reopen()).message.map(message => message.data) }
        }
        const typed = () => ({ role: 'user', data: 'typed', chatId: 'typed' }) as Message
        const command = (value: string) => ({ type: 'command', value })
        const say = (value: string) => ({ type: 'impersonate', role: 'char', value })
        const listen = (code: string) => (seed: Database) => void seed.characters[0].triggerscript.push(
            { comment: '', type: 'start', conditions: [], effect: [{ type: 'triggerlua', code }] } as never)

        it.each([
            ['its own message', [command('/multisend x'), say('after')],
                [['m999', 'x'], ['x', 'answer', 'after', 'typed']], ['m999', 'x', 'answer', 'after', 'typed', 'answer']],
            ['two messages', [command('/input q | /multisend')],
                [['m999', 'one'], ['one', 'answer', 'two'], ['two', 'answer', 'typed']], ['m999', 'one', 'answer', 'two', 'answer', 'typed', 'answer']],
            ['a message of a nested trigger', [{ type: 'runtrigger', value: 'sender' }, say('after')],
                [['m999', 'x'], ['x', 'answer', 'nested', 'after', 'typed']], ['m999', 'x', 'answer', 'nested', 'after', 'typed', 'answer']],
        ])('sends %s with /multisend', async (_name, effects, requests, expected) => {
            vi.mocked((await import('../alert')).alertInput).mockResolvedValue('one|||two')
            const { send, stored } = await bootInputTrigger(effects)
            await send()

            const sent = requestedMessages()
            expect(sent.map((messages, index) => messages.slice(-requests[index].length))).toEqual(requests)
            const messages = await stored()
            expect(messages.slice(-expected.length)).toEqual(expected)
            expect(messages).toHaveLength(MESSAGES + expected.length - 1)
            expect(current.alertError).not.toHaveBeenCalled()
        })

        it('lets the scripts of the /multisend send use the stored conversation', async () => {
            const { send, stored } = await bootInputTrigger([command('/multisend x'), say('after')], listen(`
                listenEdit('editOutput', function(id, value)
                    if getChat(id, 999).data == 'm999' then
                        setChat(id, 999, 'row 1000 is ' .. getChat(id, 1000).data)
                    end
                    return value
                end)
            `))
            await send()

            const expected = ['m998', 'row 1000 is x', 'x', 'answer', 'after', 'typed', 'answer']
            expect((await stored()).slice(-expected.length)).toEqual(expected)
        })

        it('clears the whole conversation before /multisend sends', async () => {
            vi.mocked((await import('../alert')).alertInput).mockResolvedValue('clear|||x')
            const { send, stored } = await bootInputTrigger([command('/input q | /multisend')])
            await send()

            expect(requestedMessages()).toEqual([['greeting', 'x'], ['greeting', 'x', 'answer', 'typed']])
            expect(await stored()).toEqual(['x', 'answer', 'typed', 'answer'])
        })

        if (limited) it('sends the messages before /multisend with it', async () => {
            const { send, stored } = await bootInputTrigger([say('before'), command('/multisend x')])
            expect(await send()).toBe(true)

            expect(requestedMessages()[0].slice(-3)).toEqual(['m999', 'before', 'x'])
            expect((await stored()).slice(MESSAGES)).toEqual(['before', 'x', 'answer', 'typed', 'answer'])
        })

        if (limited) it('sends nothing when the messages before /multisend cannot be stored', async () => {
            const { send, stored } = await bootInputTrigger([
                { type: 'cutchat', start: '0', end: '-1' }, command('/input q | /multisend x'),
            ])
            vi.mocked((await import('../alert')).alertInput).mockImplementation(async () => {
                const target = current.runtime.captureSelectedConversationTarget()!
                const other = { ...DBState.db.characters[0].chats[0], message: [] } as Chat
                const writer = current.runtime.captureWindowedConversationMutationController(target, other, MESSAGES)
                const message = { role: 'user', data: 'from elsewhere', chatId: 'elsewhere' } as Message
                if (writer) writer.applyRange(0, 0, [message], 'append')
                else current.runtime.getActiveConversationSession()!.append(message)
                writer?.release()
                return ''
            })
            const { language } = await import('../../lang')
            await expect(send()).rejects.toThrow(language.chatConversationActionFailed)

            expect(requestedMessages()).toEqual([])
            expect((await stored()).slice(-2)).toEqual(['m999', 'from elsewhere'])
        })

        it('ends without an error and keeps the message when Stop ends the send of /multisend', async () => {
            const { send, abort, stored } = await bootInputTrigger([command('/multisend x'), say('after')])
            vi.mocked(requestChatData).mockImplementation(async () => {
                abort.abort()
                return { type: 'fail', result: 'stopped' } as never
            })
            expect(await send()).toBe(false)

            expect(requestedMessages().map(messages => messages.slice(-2))).toEqual([['m999', 'x']])
            expect((await stored()).slice(-2)).toEqual(['m999', 'x'])
            expect(current.alertError).not.toHaveBeenCalled()
        })

        it.each<[string, (seed: Database) => void, (string | Error)[]]>([
            ['a start trigger', seed => void seed.characters[0].triggerscript.push(
                { comment: '', type: 'start', conditions: [], effect: [say('started')] } as never), ['answer']],
            ['a request listener', listen(`
                listenEdit('editRequest', function(id, value) setChat(id, 1, 'request') return value end)
            `), ['answer']],
            ['missing message ids', (seed) => {
                delete seed.characters[0].chats[0].message[5].chatId
            }, ['answer']],
            ['parsed messages', (seed) => {
                seed.characters[0].chats[0].message[995].data = 'text {{random::a}}'
            }, ['answer']],
            ['a prompt regex', (seed) => {
                seed.characters[0].customscript = [
                    { comment: '', in: 'm998', out: 'edited', type: 'editprocess' },
                    { comment: '', in: 'edited', out: '@@inject', type: 'editprocess' },
                ]
            }, ['answer']],
            ['a continued reply', (seed) => { seed.autoContinueChat = true }, ['part', ' of it.', 'answer.']],
            ['an error in the chat', (seed) => { seed.inlayErrorResponse = true }, [new Error('provider error'), 'answer']],
        ])('sends the typed message when the send of /multisend also writes %s', async (_name, configure, answers) => {
            const { send, stored } = await bootInputTrigger([command('/multisend x')], configure)
            for (const answer of answers) vi.mocked(requestChatData).mockImplementationOnce(async () => (
                typeof answer === 'string' ? { type: 'success', result: answer } : { type: 'fail', result: answer.message }) as never)

            expect(await send()).toBe(true)
            const messages = await stored()
            expect(messages.filter(data => data === 'x' || data === 'typed')).toEqual(['x', 'typed'])
            expect(requestedMessages().at(-1)).toContain('typed')
        })

        // A window follows another writer's change. A complete conversation keeps the text in the composer.
        it('keeps a change of another connection before the send of /multisend stores its final text', async () => {
            const { send, stored, connect } = await bootInputTrigger([command('/multisend x')])
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const change = vi.fn(async () => {
                pluginV2.editoutput.delete(change)
                await current.runtime.flushPendingData('before-change')
                const remote = await connect()
                const { revision, value } = (await remote.readConversation('character-a', 'chat-a'))!
                await remote.commit({ expectedRevision: revision, conversations: [{
                    type: 'replace-range', characterId: 'character-a', conversationId: 'chat-a', start: 990, deleteCount: 1,
                    messages: [{ ...value.message[990], data: 'changed' }],
                }] })
                await current.runtime.flushPendingData('after-change')
                return null
            })
            pluginV2.editoutput.add(change)

            expect(await send()).toBe(limited)
            expect(change).toHaveBeenCalledOnce()
            const messages = await stored()
            expect(messages[990]).toBe('changed')
            expect(messages.slice(MESSAGES)).toEqual(limited ? ['x', 'answer', 'typed', 'answer'] : ['x', 'answer'])
        })

        if (!limited) it('keeps the typed text in the composer when the user edits a message while /multisend builds its prompt', async () => {
            const { send, stored } = await bootInputTrigger([command('/multisend x')])
            const { chatProcessStage } = await import('./index.svelte')
            const session = current.runtime.getActiveConversationSession()!
            let edited = false
            const unsubscribe = chatProcessStage.subscribe((stage) => {
                if (stage !== 3 || edited) return
                edited = true
                session.edit(session.locate(990), { ...session.readRange(990, 1).messages[0], data: 'changed' })
            })

            expect(await send().finally(unsubscribe)).toBe(false)
            const messages = await stored()
            expect(messages[990]).toBe('changed')
            expect(messages.slice(MESSAGES)).toEqual(['x', 'answer'])
        })

        it('keeps an edit made while /multisend waits for its answer', async () => {
            const { send, stored } = await bootInputTrigger([command('/multisend x')])
            vi.mocked(requestChatData).mockImplementationOnce(async () => {
                const lease = await current.runtime.acquireCompleteConversation('manual-chat-trigger', current.runtime.captureSelectedConversationTarget()!)
                lease.session.edit(lease.session.locate(990), { ...lease.session.readRange(990, 1).messages[0], data: 'changed' })
                lease.release()
                return { type: 'success', result: 'answer' }
            })

            expect(await send()).toBe(limited)
            const messages = await stored()
            expect(messages[990]).toBe('changed')
            expect(messages.slice(MESSAGES)).toEqual(limited ? ['x', 'answer', 'typed', 'answer'] : ['x', 'answer'])
        })

        if (!windowed && limited) it('sends nothing into a conversation opened before the command starts', async () => {
            const { send, connect } = await bootInputTrigger([command('/multisend x')], (seed) => {
                seed.characters[0].chats.push({ ...structuredClone(seed.characters[0].chats[0]), id: 'chat-b', message: [] })
            })
            const acquire = current.runtime.acquireCompleteConversation
            vi.spyOn(current.runtime, 'acquireCompleteConversation').mockImplementation(async (reason, ...rest) => {
                const lease = await acquire(reason, ...rest)
                if (reason === 'history-window-command') await current.runtime.activateConversation('chat-b')
                return lease
            })

            await send().catch(() => undefined)
            expect(requestChatData).not.toHaveBeenCalled()
            expect((await (await connect()).readConversation('character-a', 'chat-b'))!.value.message).toEqual([])
        })

        it.each([
            ['/trigger', [command('/trigger inner'), say('after')], ['m999', 'nested', 'after', 'typed', 'answer']],
            ['runtrigger', [{ type: 'runtrigger', value: 'inner' }, say('after')], ['m999', 'nested', 'after', 'typed', 'answer']],
            ['v2RunTrigger', [{ type: 'v2RunTrigger', target: 'inner', indent: 0 }, say('after')], ['m999', 'nested', 'after', 'typed', 'answer']],
            ['/cut', [command('/cut 5'), say('after')], [limited ? 'm899' : 'm5', 'after', 'typed', 'answer']],
            ['/del', [command('/del 500'), say('after')], ['m999', 'after', 'typed', 'answer']],
        ])('stores what %s and a later effect write', async (_name, effects, expected) => {
            const { send, stored } = await bootInputTrigger(effects)
            await send()

            expect(requestedMessages().map(messages => messages.slice(1 - expected.length))).toEqual([expected.slice(0, -1)])
            expect((await stored()).slice(-expected.length)).toEqual(expected)
        })
    })

    describe.each([
        ['windowed', true, true],
        ['completely loaded with limited history', false, true],
        ['without a limit', false, false],
    ] as const)('a change while the request waits (%s)', (_, windowed, limited) => {
        type Session = NonNullable<ReturnType<typeof current.runtime.getActiveConversationSession>>
        const edit = (index: number, data: string) => (session: Session) =>
            void session.edit(session.locate(index), { ...session.readRange(index, 1).messages[0], data })
        const append = (session: Session) => void session.append({ role: 'user', data: 'added', chatId: 'added' })
        const removeLast = (session: Session) => void session.delete(session.locate(session.totalMessages - 1))

        /** A button of a message runs its trigger on the complete conversation, also while a request waits. */
        async function changeConversation(change: (session: Session) => void) {
            const lease = await current.runtime.acquireCompleteConversation('manual-chat-trigger', current.runtime.captureSelectedConversationTarget()!)
            try { change(lease.session) } finally { lease.release() }
            // The screen shows the changed messages.
            const { findActiveHistoryWindow } = await import('./historyWindowIndex')
            findActiveHistoryWindow('character-a', 'chat-a')?.isCurrent()
        }

        async function answerAfter(
            change: () => Promise<unknown>,
            send: { continue?: boolean; streaming?: boolean; betweenChunks?: () => Promise<unknown>; signal?: AbortSignal } = {},
            configure?: (seed: Database) => void,
            answer: Awaited<ReturnType<typeof requestChatData>> = { type: 'success', result: ' answer' },
        ) {
            current.windowed = windowed
            current.limited = limited
            current.alertError.mockClear()
            vi.spyOn(console, 'log').mockImplementation(() => undefined)
            const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
                seed.hypaV3Presets = []
                seed.characters[0].customscript = []
                seed.characters[0].triggerscript = []
                configure?.(seed)
            })
            vi.mocked(requestChatData).mockReset().mockImplementationOnce(async () => {
                await change()
                return send.streaming ? { type: 'streaming', result: new ReadableStream({ async start(stream) {
                    stream.enqueue({ response: ' ans' })
                    if (send.betweenChunks) {
                        await vi.waitFor(async () => {
                            await current.runtime.flushPendingData('applied')
                            expect((await reopen()).message.at(-1)!.data).toContain('ans')
                        })
                        await send.betweenChunks()
                    }
                    stream.enqueue({ response: ' answer' })
                    stream.close()
                } }) } : answer
            })
            const { sendChat } = await import('./index.svelte')
            const sent = await sendChat({ historyLimit: true, continue: send.continue, signal: send.signal })
            await current.runtime.flushPendingData('answered')
            expect(backgroundErrors).toEqual([])
            expect(requestChatData).toHaveBeenCalledOnce()
            const { message, isStreaming } = await reopen()
            expect(isStreaming ?? false).toBe(false)
            return { sent, stored: message.slice(message.length > 900 ? 990 : -10).map(row => row.data), alerts: current.alertError.mock.calls.flat() }
        }

        const last = Array.from({ length: 10 }, (_, index) => `m${990 + index}`)
        it.each([
            ['an added message', append, [...last, 'added', 'answer'], [...last.slice(0, 9), 'm999 answer', 'added']],
            ['an edit of the last message', edit(999, 'edited'), [...last.slice(0, 9), 'edited', 'answer'], [...last.slice(0, 9), 'edited answer']],
            ['an edit of an earlier message', edit(990, 'edited'), ['edited', ...last.slice(1), 'answer'], ['edited', ...last.slice(1, 9), 'm999 answer']],
            // A continuation has no place left when its message is gone.
            ['the removal of the last message', removeLast, [...last.slice(0, 9), 'answer'], null],
        ])('keeps %s and the answer', async (_name, change, added, continued) => {
            const { language } = await import('../../lang')
            for (const streaming of [false, true]) {
                const write = () => changeConversation(change)
                expect(await answerAfter(write, { streaming })).toEqual({ sent: true, stored: added, alerts: [] })
                expect(await answerAfter(write, { streaming, continue: true })).toEqual(continued
                    ? { sent: true, stored: continued, alerts: [] }
                    : { sent: false, stored: last.slice(0, 9), alerts: [language.generationConversationChanged] })
            }
        })

        it('keeps an edit of the reply that is being written', async () => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const editReply = () => changeConversation(session => edit(session.totalMessages - 1, 'edited')(session))
            const alerts = [language.generationConversationChanged]
            const continued = { sent: false, stored: [...last.slice(0, 9), 'edited'], alerts }
            const unchanged = async () => undefined
            expect(await answerAfter(unchanged, { streaming: true, betweenChunks: editReply })).toEqual({ sent: false, stored: [...last, 'edited'], alerts })
            expect(await answerAfter(unchanged, { streaming: true, betweenChunks: editReply, continue: true })).toEqual(continued)
            const script = async () => { pluginV2.editoutput.delete(script); await editReply(); return null }
            pluginV2.editoutput.add(script)
            expect(await answerAfter(unchanged, { continue: true })).toEqual(continued)
        })

        it('stores no running stream when a message is added to a chat whose reply is being written', async () => {
            const { language } = await import('../../lang')
            const betweenChunks = () => changeConversation(append)
            for (const send of [{}, { continue: true }]) {
                const { sent, stored, alerts } = await answerAfter(async () => undefined, { ...send, streaming: true, betweenChunks })
                expect({ sent, added: stored.at(-1), alerts }).toEqual({ sent: false, added: 'added', alerts: [language.generationConversationChanged] })
            }
        })

        /** Presses a message button whose trigger `button` holds. */
        async function pressButton() {
            const { runTrigger } = await import('./triggers')
            const { setCurrentChat } = await import('../storage/database.svelte')
            const lease = await current.runtime.acquireCompleteConversation('manual-chat-trigger', current.runtime.captureSelectedConversationTarget()!)
            const owner = DBState.db.characters[0] as character
            const result = await runTrigger(owner, 'manual', { chat: owner.chats[0], manualName: 'button' })
            setCurrentChat(result!.chat)
            lease.release()
        }
        const button = (effect: object) => (seed: Database) => void seed.characters[0].triggerscript.push(
            { comment: 'button', type: 'manual', conditions: [], effect: [effect] } as never)

        it.each(['the request waits', 'an output script runs'])('joins what the trigger of a message button adds while %s', async (moment) => {
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const press = async () => { pluginV2.editoutput.delete(press); await pressButton(); return null }
            if (moment === 'an output script runs') pluginV2.editoutput.add(press)

            expect(await answerAfter(async () => { if (moment === 'the request waits') await press() }, {},
                button({ type: 'impersonate', role: 'char', value: 'added' })))
                .toEqual({ sent: true, stored: [...last, 'added', 'answer'], alerts: [] })
        })

        it.each(['the request waits', 'an output script runs'])('reports an answer whose conversation closes while %s', async (moment) => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const leave = async () => {
                pluginV2.editoutput.delete(leave)
                expect(await current.runtime.activateConversation('chat-b')).toBe(true)
                return null
            }
            if (moment === 'an output script runs') pluginV2.editoutput.add(leave)

            expect(await answerAfter(async () => { if (moment === 'the request waits') await leave() }, {}, (seed) => {
                seed.characters[0].chats.push({ ...structuredClone(seed.characters[0].chats[0]), id: 'chat-b', message: [] })
            })).toEqual({ sent: false, stored: last, alerts: [language.generationConversationChanged] })
        })

        it.each(['a listener', 'a hook', 'a rule'])('applies all output scripts to an answer whose chat changes while %s runs', async (moment) => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const { alertInput } = await import('../alert')
            const { RegexExecutor } = await import('./regexExecutor')
            const scripts = (seed: Database) => {
                seed.characters[0].emotionImages = [['smile', 'smile.png']]
                seed.characters[0].customscript = [
                    { comment: '', type: 'editoutput', in: 'answer', out: '@@emo smile', ableFlag: false },
                    { comment: '', type: 'editoutput', in: 'answer', out: 'ANSWER', ableFlag: false },
                    { comment: '', type: 'editoutput', in: '$', out: ' after {{previous_char_chat}}', ableFlag: false }] as never
                // The removal cannot be stored any more once the chat changes, but the text of the listener stays.
                if (moment === 'a listener') seed.characters[0].triggerscript = [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua',
                    code: `listenEdit('editOutput', function(id, data) removeChat(id, 995) alertInput(id, 'wait'):await() return data .. ' listener' end)` }] }] as never
            }
            const answered = async (send = {}) => {
                let changed = false
                CharEmotion.set({})
                const change = async () => {
                    if (changed || !vi.mocked(requestChatData).mock.calls.length) return
                    changed = true
                    await changeConversation(edit(999, 'edited'))
                }
                const hook = async (data: string) => { if (moment === 'a hook') await change(); return `${data} plugin` }
                pluginV2.editoutput.add(hook)
                vi.mocked(alertInput).mockImplementation(async () => { await change(); return '' })
                const execute = RegexExecutor.prototype.execute
                const rules = vi.spyOn(RegexExecutor.prototype, 'execute').mockImplementation(async function (this: InstanceType<typeof RegexExecutor>, ...args) {
                    if (moment === 'a rule') await change()
                    return await execute.apply(this, args)
                })
                try {
                    return await answerAfter(async () => undefined, send, scripts)
                } finally {
                    expect(changed).toBe(true)
                    pluginV2.editoutput.delete(hook)
                    vi.mocked(alertInput).mockReset()
                    rules.mockRestore()
                }
            }
            const text = `ANSWER${moment === 'a listener' ? ' listener' : ''} plugin after edited`
            expect(await answered()).toEqual({ sent: true, stored: [...last.slice(0, 9), 'edited', text], alerts: [] })
            expect(get(CharEmotion)['character-a'].map(([name]) => name)).toEqual(['smile'])
            expect(await answered({ continue: true }))
                .toEqual({ sent: false, stored: [...last.slice(0, 9), 'edited'], alerts: [language.generationConversationChanged] })
        })

        it.each(['another conversation opens', 'the load is refused'])('reports an answer whose place is lost because %s', async (reason) => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const { SelectedConversationPromotionStaleError } = await import('../storage/activeWorkingSet.svelte')
            const script = async () => {
                pluginV2.editoutput.delete(script)
                await changeConversation(append)
                const acquire = current.runtime.acquireCompleteConversation
                vi.spyOn(current.runtime, 'acquireCompleteConversation').mockImplementation(async (...load) => {
                    if (load[0] === 'generation-answer') {
                        if (reason === 'the load is refused') throw new SelectedConversationPromotionStaleError()
                        await current.runtime.activateConversation('chat-b')
                    }
                    return await acquire(...load)
                })
                return null
            }
            pluginV2.editoutput.add(script)
            expect(await answerAfter(async () => undefined, {}, (seed) => {
                seed.characters[0].chats.push({ ...structuredClone(seed.characters[0].chats[0]), id: 'chat-b', message: [] })
            })).toEqual({ sent: false, stored: [...last, 'added'], alerts: [language.generationConversationChanged] })
        })

        it('reports a failed request, and nothing after Stop', async () => {
            const failure = { type: 'fail', result: 'provider failure' } as const
            expect(await answerAfter(() => changeConversation(removeLast), { continue: true }, undefined, failure))
                .toEqual({ sent: false, stored: last.slice(0, 9), alerts: ['provider failure'] })
            const stop = new AbortController()
            expect(await answerAfter(async () => { await changeConversation(append); stop.abort() }, { signal: stop.signal }))
                .toEqual({ sent: false, stored: [...last, 'added'], alerts: [] })
        })

        it('adds a new candidate only where the reroll left its place free', async () => {
            const { language } = await import('../../lang')
            const { activeRerollConversations } = await import('../durableReroll')
            activeRerollConversations.set(['chat-a'])
            onTestFinished(() => activeRerollConversations.set([]))
            const reroll = (seed: Database) => void Object.assign(seed.characters[0].chats[0], { rerollRecovery: {
                attemptId: 'attempt', phase: 'generating', startIndex: MESSAGES, anchorId: 'id-999', responseCount: 1, outputs: {},
                original: [{ role: 'char', data: 'original', chatId: 'original' }],
            } })
            expect(await answerAfter(() => changeConversation(edit(990, 'edited')), {}, reroll))
                .toEqual({ sent: true, stored: ['edited', ...last.slice(1), 'answer'], alerts: [] })
            const lost = { sent: false, stored: [...last, 'added'], alerts: [language.generationConversationChanged] }
            expect(await answerAfter(() => changeConversation(append), {}, reroll)).toEqual(lost)
            // An imported chat can hold the ID of the message before the reroll twice.
            expect(await answerAfter(() => changeConversation(append), {}, (seed) => {
                reroll(seed)
                seed.characters[0].chats[0].message[995].chatId = 'id-999'
            })).toEqual(lost)
        })

        const openTail = async (tailStart: (total: number) => number) =>
            await (await import('./index.svelte')).openSelectedHistoryWindow({ tailStart })
        const flushCandidate = async () => void await current.runtime.flushPendingData('reroll-candidate')
        const onCompleteChat = async <T>(run: (chat: Chat) => T | Promise<T>): Promise<T> => {
            const lease = await current.runtime.acquireCompleteConversation('reroll-response', current.runtime.captureSelectedConversationTarget()!)
            try { return await run(DBState.db.characters[0].chats[0]) } finally { lease.release() }
        }
        /** The newest messages after going back to the former response as the chat screen does. */
        async function formerResponse() {
            const reroll = await import('../durableReroll')
            const createId = () => crypto.randomUUID()
            if (limited) await reroll.moveWindowedResponseCandidate(openTail, -1, createId, flushCandidate)
            else await onCompleteChat(chat => reroll.moveResponseCandidate(chat, current.runtime.getActiveConversationSession()!, -1, createId))
            await flushCandidate()
            return (await current.store.readConversation('character-a', 'chat-a'))!.value.message.slice(-11).map(message => message.data)
        }

        it.each([
            ['an edited reply', 'edited', true, ['edited answer'], ['former']],
            ['an edited reply after earlier messages were deleted', 'edited', true, ['edited answer'], ['former'], 1400],
            ['the message after an edited reply', 'edited', false, ['edited', 'answer'], ['edited', 'answer']],
            ['the former response of an unchanged reply', 'partial', true, ['former answer'], ['former answer']],
            ['the former response of an unchanged reply and the message after it', 'partial', false, ['former', 'answer'], ['former', 'answer']],
        ])('keeps %s of a reroll that was left unfinished', async (_name, text, continued, expected, back, startIndex = 999) => {
            const partial = { role: 'char', data: 'partial', chatId: 'id-999' } as Message
            expect(await answerAfter(async () => undefined, { continue: continued }, (seed) => {
                const chat = seed.characters[0].chats[0]
                chat.message[999] = { ...partial, data: text }
                chat.rerollRecovery = {
                    attemptId: 'attempt', phase: 'generating', startIndex, anchorId: 'id-998', responseCount: 1,
                    original: [{ role: 'char', data: 'former', chatId: 'former' }],
                    outputs: { 'id-999': partial }, firstOutput: { id: 'id-999', offset: 0 },
                }
            })).toEqual({ sent: true, stored: [...last.slice(0, 9), ...expected], alerts: [] })
            const { rerollRecovery, message } = (await current.store.readConversation('character-a', 'chat-a'))!.value
            expect(rerollRecovery).toBeUndefined()
            expect(message[999].responseVariants?.candidates.map(({ messages }) => messages[0].data)).toEqual(text === 'edited' ? ['former', text] : undefined)
            expect((await formerResponse()).slice(-back.length)).toEqual(back)
        })

        it('keeps an edited part of a reroll that breaks off while it continues by itself', async () => {
            const configure = (seed: Database) => { seed.autoContinueMinTokens = 100 }
            for (const [failing, text] of [[2, 'edited'], [3, 'edited more']] as const) {
                expect(await rerollDuring(() => changeConversation(edit(999, 'edited')), { request: 2, failing, configure })).toEqual({
                    completed: false, stored: ['m989', ...last.slice(0, 9), text], former: ['m989', ...last], alerts: ['provider failure'] })
            }
        })

        it('counts what the own scripts of a reroll change in its reply as the reply when it breaks off', async () => {
            const lua = (code: string) => (seed: Database) => void (seed.characters[0].triggerscript = [
                { comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua', code }] }] as never)
            const rule = (text: string, out: string) => (seed: Database) => void (seed.characters[0].customscript = [
                { comment: '', type: 'editoutput', in: text, out, ableFlag: false }] as never)
            const mark = lua(`function onOutput(id)
                local index = getChatLength(id) - 1
                setChat(id, index, getChat(id, index).data .. '!')
            end`)
            for (const [script, changed, failing = 2] of [
                [mark, 'answer!'],
                [(seed: Database) => void (seed.characters[0].triggerscript = [{ comment: '', type: 'output', conditions: [], effect: [
                    { type: 'modifychat', index: '999', value: 'script' }] }] as never), 'script'],
                [rule('answer', 'script{{setvar::a::1}}'), 'script'],
                [rule(' more', '@@inject'), 'answer', 3],
            ] as const) {
                let reply: string | undefined
                const read = () => changeConversation(session => { reply = session.readRange(session.totalMessages - 1, 1).messages[0].data })
                const configure = (seed: Database) => { seed.autoContinueMinTokens = 100; script(seed) }
                expect(await rerollDuring(read, { request: failing, failing, configure })).toEqual({
                    completed: false, stored: ['m989', ...last], former: ['m989', ...last], alerts: ['provider failure'] })
                expect(reply).toBe(changed)
            }
            expect(await rerollDuring(() => changeConversation(edit(999, 'edited')), { request: 2, failing: 3,
                configure: (seed) => { seed.autoContinueMinTokens = 100; mark(seed) } })).toEqual({
                completed: false, stored: ['m989', ...last.slice(0, 9), 'edited more!'], former: ['m989', ...last], alerts: ['provider failure'] })
        })

        it('counts what a message button changes in the reply of a reroll as an edit', async () => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const configure = (seed: Database) => {
                seed.autoContinueMinTokens = 100
                button({ type: 'modifychat', index: '999', value: 'button' })(seed)
            }
            expect(await rerollDuring(pressButton, { request: 2, failing: 3, configure })).toEqual({
                completed: false, stored: ['m989', ...last.slice(0, 9), 'button more'], former: ['m989', ...last], alerts: ['provider failure'] })
            let runs = 0
            const script = async () => {
                if (++runs === 2) { pluginV2.editoutput.delete(script); await pressButton() }
                return null
            }
            pluginV2.editoutput.add(script)
            expect(await rerollDuring(async () => undefined, { configure })).toEqual({
                completed: false, stored: ['m989', ...last.slice(0, 9), 'button'], former: ['m989', ...last], alerts: [language.generationConversationChanged] })
        })

        if (!windowed) it.each(['a continuation', 'a reroll'])('keeps a change made while an output listener of %s waits before it sets a variable', async (kind) => {
            const { language } = await import('../../lang')
            const change = kind === 'a reroll' ? append : edit(999, 'edited')
            vi.mocked((await import('../alert')).alertInput).mockImplementationOnce(async () => { await changeConversation(change); return '' })
            const listener = (seed: Database) => void (seed.characters[0].triggerscript = [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua',
                code: `listenEdit('editOutput', function(id, value) alertInput(id, 'q'):await() setChatVar(id, 'a', '1') return value end)` }] }] as never)
            const alerts = [language.generationConversationChanged]
            if (kind === 'a reroll') expect(await rerollDuring(async () => undefined, { configure: listener }))
                .toEqual({ completed: false, stored: [...last, 'added'], former: [...last, 'added'], alerts })
            else expect(await answerAfter(async () => undefined, { continue: true }, listener))
                .toEqual({ sent: false, stored: [...last.slice(0, 9), 'edited'], alerts })
        })

        it('restores the former response when an unchanged reroll is stopped while it streams', async () => {
            const configure = (seed: Database) => { seed.autoContinueMinTokens = 100 }
            for (const stopping of [1, 2]) {
                expect(await rerollDuring(async () => undefined, { stopping, configure }))
                    .toEqual({ completed: false, stored: ['m989', ...last], former: ['m989', ...last], alerts: [] })
            }
        })

        /** Generates a new candidate for the last reply as the chat screen does, then goes back to the former one. */
        async function rerollDuring(
            change: () => Promise<unknown>,
            { request = 1, failing, stopping, answer = { type: 'success', result: 'answer' }, configure }: {
                request?: number; failing?: number; stopping?: number
                answer?: Awaited<ReturnType<typeof requestChatData>>; configure?: (seed: Database) => void
            } = {},
        ) {
            const stop = new AbortController()
            current.windowed = windowed
            current.limited = limited
            current.alertError.mockClear()
            vi.spyOn(console, 'log').mockImplementation(() => undefined)
            const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
                seed.hypaV3Presets = []
                seed.characters[0].customscript = []
                seed.characters[0].triggerscript = []
                configure?.(seed)
            })
            let requests = 0
            vi.mocked(requestChatData).mockReset().mockImplementation(async () => {
                requests += 1
                if (requests === request) await change()
                if (requests === failing) return { type: 'fail', result: 'provider failure' }
                if (requests === stopping) return { type: 'streaming', result: new ReadableStream({ async start(stream) {
                    for (const response of [' str', ' streamed']) {
                        stream.enqueue({ response })
                        await vi.waitFor(async () => {
                            await current.runtime.flushPendingData('applied')
                            expect((await reopen()).message.at(-1)!.data).toContain(response.trim())
                        })
                    }
                    stop.abort()
                    stream.close()
                } }) }
                return requests === 1 ? answer : { type: 'success', result: ' more' }
            })
            const { sendChat } = await import('./index.svelte')
            const reroll = await import('../durableReroll')
            let ids = 0
            const createId = () => `candidate-${++ids}`
            const run = { isCurrent: () => true, createId, flush: flushCandidate, generate: () => sendChat({ historyLimit: true, signal: stop.signal }), aborted: () => stop.signal.aborted }
            const completed = limited
                ? (await reroll.generateWindowedResponseCandidate({ ...run, open: openTail }))!.completed
                : await onCompleteChat(chat => reroll.generateResponseCandidate({
                    ...run, chat, currentChat: () => DBState.db.characters[0].chats[0], session: () => current.runtime.getActiveConversationSession()!,
                }))
            await flushCandidate()
            const stored = (await reopen()).message.slice(-11).map(message => message.data)
            const former = await formerResponse()
            expect(backgroundErrors).toEqual([])
            return { completed, stored, former, alerts: current.alertError.mock.calls.flat() }
        }

        it('keeps a new candidate apart from messages that come or go while it is generated', async () => {
            const { language } = await import('../../lang')
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const insert = (session: Session) => void session.replaceRange(session.positionAt(990), 0, [{ role: 'user', data: 'inserted', chatId: 'inserted' }])
            const remove = (session: Session) => void session.delete(session.locate(990))
            const whileScriptRuns = async (change: (session: Session) => void) => {
                const script = async () => { pluginV2.editoutput.delete(script); await changeConversation(change); return null }
                pluginV2.editoutput.add(script)
                return await rerollDuring(async () => undefined)
            }
            for (const during of [(change: (session: Session) => void) => rerollDuring(() => changeConversation(change)), whileScriptRuns]) {
                expect(await during(insert)).toEqual({ completed: true, alerts: [],
                    stored: ['inserted', ...last.slice(0, 9), 'answer'], former: ['inserted', ...last] })
                expect(await during(remove)).toEqual({ completed: true, alerts: [],
                    stored: ['m988', 'm989', ...last.slice(1, 9), 'answer'], former: ['m988', 'm989', ...last.slice(1)] })
                expect(await during(append)).toEqual({ completed: false, alerts: [language.generationConversationChanged],
                    stored: [...last, 'added'], former: [...last, 'added'] })
            }
        })

        it('keeps every choice of a reroll that an output trigger follows with a message', async () => {
            expect(await rerollDuring(async () => undefined, {
                answer: { type: 'multiline', result: [['char', 'first'], ['char', 'second'], ['char', 'third']] },
                configure: (seed) => void (seed.characters[0].triggerscript = [
                    { comment: '', type: 'output', conditions: [], effect: [{ type: 'impersonate', role: 'char', value: 'script' }] }] as never),
            })).toEqual({ completed: true, stored: [...last.slice(0, 9), 'first', 'script'], former: ['m989', ...last], alerts: [] })
            let candidates: string[][] | undefined
            await changeConversation(session => {
                candidates = session.readRange(session.totalMessages - 1, 1).messages[0].responseVariants?.candidates
                    .map(({ messages }) => messages.map(message => message.data))
            })
            expect(candidates).toEqual([['m999'], ['first', 'script'], ['second', 'script'], ['third', 'script']])
        })

        it('restores one former response when a reroll that continues by itself loses its place', async () => {
            const { language } = await import('../../lang')
            const configure = (seed: Database) => { seed.autoContinueMinTokens = 15 }
            expect(await rerollDuring(() => changeConversation(append), { request: 2, configure })).toEqual({ completed: false,
                stored: [...last, 'added'], former: [...last, 'added'], alerts: [language.generationConversationChanged] })
            const { runLuaInteractionTrigger } = await import('./scriptings')
            const { setCurrentChat } = await import('../storage/database.svelte')
            const press = async () => {
                const lease = await current.runtime.acquireCompleteConversation('manual-chat-trigger', current.runtime.captureSelectedConversationTarget()!)
                const result = await runLuaInteractionTrigger('button', DBState.db.characters[0] as character, 'go')
                setCurrentChat(result!.chat)
                lease.release()
            }
            expect(await rerollDuring(press, { request: 2, configure: (seed) => {
                configure(seed)
                seed.characters[0].triggerscript = [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua',
                    code: `function onButtonClick(id, data) insertChat(id, 990, 'user', 'inserted') end` }] }] as never
            } })).toEqual({ completed: true,
                stored: ['inserted', ...last.slice(0, 9), 'answer more'], former: ['inserted', ...last], alerts: [] })
        })

        it('counts a message of the output script to the new candidate', async () => {
            expect(await rerollDuring(async () => undefined, { configure: (seed) => {
                seed.characters[0].triggerscript = [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua',
                    code: `listenEdit('editOutput', function(id, data) addChat(id, 'user', 'own') return data end)` }] }] as never
            } })).toEqual({ completed: true, alerts: [], stored: [...last.slice(0, 9), 'own', 'answer'], former: ['m989', ...last] })
        })

        it('keeps a message that a plugin adds after a new candidate apart from it', async () => {
            const { pluginV2 } = await import('../plugins/plugins.svelte')
            const listener = async () => {
                const access = createStreamingPluginAccess(current.runtime)
                const context = { pluginName: 'fixture', signal: new AbortController().signal }
                const chat = (await access.getChatFromIndex(0, 0, context))!
                chat.message.push({ role: 'char', data: 'plugin', chatId: 'plugin', isComment: true })
                try { await access.setChatToIndex(0, 0, chat, context) } finally { access.closeReadBaselines() }
            }
            pluginV2.chatOutput.add(listener)
            try {
                const rows = ['m989', ...last.slice(1, 9)]
                expect(await rerollDuring(async () => undefined, { configure: (seed) => {
                    seed.characters[0].triggerscript = [{ comment: '', type: 'manual', conditions: [], effect: [{ type: 'triggerlua',
                        code: `function onOutput(id) removeChat(id, 990) end` }] }] as never
                } })).toEqual({ completed: true, alerts: [], stored: [...rows, 'answer', 'plugin'], former: [...rows, 'm999', 'plugin'] })
            } finally {
                pluginV2.chatOutput.delete(listener)
            }
        })

        it('continues the message when the loaded messages before it are gone', async () => {
            const removeMany = (session: Session) => void session.replaceRange(session.positionAt(800), 150, [])
            expect(await answerAfter(() => changeConversation(removeMany), { continue: true }))
                .toEqual({ sent: true, stored: [...last.slice(0, 9), 'm999 answer'], alerts: [] })
        })

        it('completes a reroll that continues by itself or starts with a message of a trigger', async () => {
            const write = () => changeConversation(edit(990, 'edited'))
            const rows = ['edited', ...last.slice(1)]
            expect(await rerollDuring(write, { request: 2, configure: (seed) => { seed.autoContinueMinTokens = 15 } }))
                .toEqual({ completed: true, stored: ['m989', ...rows.slice(0, 9), 'answer more'], former: ['m989', ...rows], alerts: [] })
            expect(await rerollDuring(write, { configure: (seed) => {
                seed.characters[0].triggerscript = [{ comment: '', type: 'start', conditions: [], effect: [{ type: 'impersonate', role: 'char', value: 'started' }] }] as never
            } })).toEqual({ completed: true, stored: [...rows.slice(0, 9), 'started', 'answer'], former: ['m989', ...rows], alerts: [] })
        })

        it('keeps the former response when the message before a reroll is deleted', async () => {
            const { language } = await import('../../lang')
            const alerts = [language.generationConversationChanged]
            const removeAll = (session: Session) => void session.replaceRange(session.positionAt(0), session.totalMessages, [])
            expect(await rerollDuring(() => changeConversation(removeAll)))
                .toEqual({ completed: false, stored: ['m999'], former: ['m999'], alerts })
            const rows = ['m988', 'm989', ...last.slice(0, 8), 'm999']
            expect(await rerollDuring(() => changeConversation(removeLast))).toEqual({ completed: false, stored: rows, former: rows, alerts })
        })

        if (windowed) it('continues the message after another window added more than the loaded messages', async () => {
            const { openSelectedHistoryWindow } = await import('./index.svelte')
            const rows = Array.from({ length: 120 }, (_, index) => ({ role: 'user', data: `added${index}`, chatId: `added${index}` }) as const)
            expect(await answerAfter(async () => {
                const window = (await openSelectedHistoryWindow())!
                window.controller.applyRange(window.chat.message.length, 0, rows, 'append')
                window.release()
            }, { continue: true })).toEqual({ sent: true, stored: [...last.slice(0, 9), 'm999 answer', ...rows.map(row => row.data)], alerts: [] })
        })

        if (windowed) it('follows a change that another window writes', async () => {
            const { openSelectedHistoryWindow } = await import('./index.svelte')
            const load = vi.fn()
            const write = async () => {
                vi.spyOn(current.runtime, 'acquireCompleteConversation').mockImplementation(load)
                const window = (await openSelectedHistoryWindow())!
                window.controller.applyRange(window.chat.message.length, 0, [{ role: 'user', data: 'added', chatId: 'added' }], 'append')
                window.release()
            }
            expect(await answerAfter(write)).toEqual({ sent: true, stored: [...last, 'added', 'answer'], alerts: [] })
            expect(await answerAfter(write, { continue: true })).toEqual({ sent: true, stored: [...last.slice(0, 9), 'm999 answer', 'added'], alerts: [] })
            expect(load).not.toHaveBeenCalled()
        })
    })

    it.each(['before the first chunk', 'between two chunks', 'after the last chunk', 'in an output script', 'in an output listener'])(
        'keeps the reply when the complete conversation is loaded %s', async (moment) => {
        current.alertError.mockClear()
        const { reopen, backgroundErrors } = await bootWindowedConversation(storedMessages(), (seed) => {
            seed.hypaV3Presets = []
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
        })
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const { sendChat } = await import('./index.svelte')
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        // The app keeps a loaded conversation loaded until the generation ends.
        let lease: { release(): void } | undefined
        const load = async () => {
            lease ??= await current.runtime.acquireCompleteConversation('display', current.runtime.captureSelectedConversationTarget()!)
        }
        const script = async () => { await load(); return null }
        if (moment === 'in an output script') pluginV2.editoutput.add(script)
        if (moment === 'in an output listener') pluginV2.chatOutput.add(load)
        vi.mocked(requestChatData).mockImplementationOnce(async () => ({ type: 'streaming', result: new ReadableStream({
            async start(stream) {
                if (moment === 'before the first chunk') await load()
                stream.enqueue({ response: 'part' })
                if (moment === 'between two chunks') {
                    await vi.waitFor(() => expect(DBState.db.characters[0].chats[0].isStreaming).toBe(true))
                    await load()
                }
                stream.enqueue({ response: 'part and rest' })
                if (moment === 'after the last chunk') {
                    await vi.waitFor(async () => {
                        await current.runtime.flushPendingData('applied')
                        expect((await reopen()).message.at(-1)!.data).toBe('part and rest')
                    })
                    await load()
                }
                stream.close()
            },
        }) }))
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
        } finally {
            pluginV2.editoutput.delete(script)
            pluginV2.chatOutput.delete(load)
            lease?.release()
        }
        await current.runtime.flushPendingData('loaded')

        expect((await reopen()).message.slice(MESSAGES - 1).map(message => message.data)).toEqual(['m999', 'part and rest'])
        expect(DBState.db.characters[0].chats[0].isStreaming).toBe(false)
        expect(current.alertError).not.toHaveBeenCalled()
        expect(backgroundErrors).toEqual([])
    })

    it('gives output listeners the whole conversation and the absolute output index', async () => {
        const original = storedMessages()
        const { reopen, backgroundErrors } = await bootWindowedConversation(structuredClone(original), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
        })
        const { sendChat } = await import('./index.svelte')
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const events: { char: character; chat: Chat; messageIndex: number }[] = []
        const output = vi.fn(async (event: { char: character; chat: Chat; messageIndex: number }) => { events.push(event) })
        pluginV2.chatOutput.add(output)
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
            expect(current.runtime.getSelectedConversationMode()).toBe('windowed')
            const stored = await reopen()
            const [{ char, chat, messageIndex }] = events
            expect(chat.message).toHaveLength(stored.message.length)
            expect(JSON.stringify(chat.message.slice(0, WINDOW_START))).toBe(JSON.stringify(original.slice(0, WINDOW_START)))
            expect(messageIndex).toBe(stored.message.length - 1)
            expect(chat.message[messageIndex]).toMatchObject({ role: 'char', data: 'answer' })
            expect(char.chats[0]).toEqual(chat)
            expect(char.chats[0]).not.toBe(chat)
            expect(backgroundErrors).toEqual([])
        } finally {
            pluginV2.chatOutput.delete(output)
        }
    })

    it("omits other conversations' messages for listeners that ask for the current conversation or when only the current chat is sent", async () => {
        const others = ['chat-b', 'chat-c'].map((id) => ({
            id, name: `Other ${id}`, note: '', localLore: [], fmIndex: -1,
            message: [{ role: 'user', data: `${id} message`, chatId: `${id}-0` }],
        }) as Chat)
        await bootWindowedConversation(storedMessages(), (seed) => {
            seed.characters[0].customscript = []
            seed.characters[0].triggerscript = []
            seed.characters[0].chats.push(...structuredClone(others))
        }, (db) => {
            // Only chat-b stays loaded; chat-c is read from the store.
            db.characters[0].chats[2] = createConversationSummaryStubFromChat('character-a', db.characters[0].chats[2], 2)
        })
        const { sendChat } = await import('./index.svelte')
        const { pluginV2 } = await import('../plugins/plugins.svelte')
        const { registerChatOutputListener, removeChatOutputListener } = await import('../plugins/pluginChatOutputListeners')
        const { updateDeviceSettings } = await import('../storage/deviceSettings')
        type Event = { char: character; chat: Chat }
        const full: Event[] = []
        const reduced: Event[] = []
        const fullListener = vi.fn(async (event: Event) => { full.push(event) })
        const currentListener = vi.fn(async (event: Event) => { reduced.push(event) })
        registerChatOutputListener(pluginV2.chatOutput, fullListener as never)
        registerChatOutputListener(pluginV2.chatOutput, currentListener as never, { history: 'current' })
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const withoutMessages = ({ message: _message, ...metadata }: Chat) => metadata
        try {
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
            expect(full[0].char.chats.map(chat => chat.message?.length)).toEqual([full[0].chat.message.length, 1, 1])
            expect(reduced[0].char.chats).toEqual(full[0].char.chats.map(withoutMessages))
            expect(reduced[0].char.chats.some(chat => 'message' in chat)).toBe(false)
            expect(reduced[0].chat).toEqual(full[0].chat)

            updateDeviceSettings({ pluginOutputCurrentChatOnly: true })
            await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
            expect(full[1].char.chats.some(chat => 'message' in chat)).toBe(false)
            expect(full[1].char.chats.slice(1)).toEqual(others.map(withoutMessages))
            expect(full[1].chat.message.length).toBe(full[0].chat.message.length + 1)
        } finally {
            updateDeviceSettings({ pluginOutputCurrentChatOnly: false })
            removeChatOutputListener(pluginV2.chatOutput, fullListener as never)
            removeChatOutputListener(pluginV2.chatOutput, currentListener as never)
        }
    })

    it('stores trigger, Lua, @@inject, parser and response writes inside the window and leaves earlier messages byte-identical', async () => {
        const original = storedMessages()
        Object.assign(original[910], { data: '{{setvar::window_var::first}}x', extra: { nested: ['한글', '🙂'] } })
        Object.assign(original[920], { extra: { unchanged: true } })
        original[930].data = 'y{{getvar::window_var}}'
        original[940].data = '{{getvar::window_var}}z'
        const { store, backgroundErrors, reopen } = await bootWindowedConversation(structuredClone(original))
        const { sendChat } = await import('./index.svelte')
        vi.spyOn(console, 'log').mockImplementation(() => undefined)

        await expect(sendChat({ historyLimit: true })).resolves.toBe(true)
        await current.runtime.flushPendingData('history-window-send-test')

        expect(current.runtime.getSelectedConversationMode()).toBe('windowed')
        const persisted = (await store.readConversation('character-a', 'chat-a'))!.value.message
        expect(JSON.stringify(persisted.slice(0, WINDOW_START))).toBe(JSON.stringify(original.slice(0, WINDOW_START)))
        expect((await reopen()).scriptstate.$window_var).toBe('first')
        const inserted = persisted[960]
        expect(persisted.slice(WINDOW_START)).toEqual([
            ...original.slice(WINDOW_START, 910),
            { ...original[910], data: 'x' },
            ...original.slice(911, 930),
            { ...original[930], data: 'yfirst' },
            ...original.slice(931, 940),
            { ...original[940], data: 'firstz' },
            ...original.slice(941, 950),
            { ...original[950], data: 'STORED:inside' },
            ...original.slice(951, 960),
            { role: 'char', data: 'lua inserted', chatId: inserted.chatId },
            ...original.slice(960),
            expect.objectContaining({ role: 'char', data: 'answer' }),
        ])
        expect(inserted.chatId).toEqual(expect.any(String))
        expect(persisted).toHaveLength(MESSAGES + 2)
        expect(current.alertError).not.toHaveBeenCalled()
        expect(backgroundErrors).toEqual([])
    })

    it('continues the current stored tail after a competing reorder races a legacy ID assignment', async () => {
        const original = storedMessages()
        const tail = original.at(-1)!
        delete tail.chatId
        const neighbour = original.at(-2)!
        neighbour.role = 'char'
        neighbour.saying = 'character-a'
        const { store, connect, reopen, backgroundErrors } = await bootWindowedConversation(structuredClone(original), seed => {
            seed.characters[0].triggerscript = []
            seed.characters[0].customscript = []
        })
        const other = await connect()
        const read = async () => (await other.readConversation('character-a', 'chat-a'))!
        let moved = false
        const commit = store.commit.bind(store)
        vi.spyOn(store, 'commit').mockImplementation(async request => {
            if (!moved && request.conversations?.some(range => range.type === 'replace-range'
                && range.messages.some(message => message.data === tail.data && message.chatId))) {
                moved = true
                await other.commit({ expectedRevision: (await read()).revision, conversations: [
                    { type: 'replace-range', characterId: 'character-a', conversationId: 'chat-a',
                        start: MESSAGES - 2, deleteCount: 2, messages: [tail, neighbour] },
                ] })
            }
            return commit(request)
        })
        const { sendChat } = await import('./index.svelte')
        let atRequest: Message[] | undefined
        vi.mocked(requestChatData).mockImplementationOnce(async () => {
            atRequest = (await read()).value.message.slice(-2)
            return { type: 'streaming', result: new ReadableStream({ start(stream) {
                stream.enqueue({ response: ' continued' })
                stream.close()
            } }) }
        })
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        expect(await sendChat({ historyLimit: true, continue: true })).toBe(true)
        await current.runtime.flushPendingData('continued-tail')
        expect(moved).toBe(true)
        expect(atRequest).toEqual([{ ...tail, chatId: expect.stringMatching(/\S/) }, neighbour])
        const stored = (await reopen()).message
        expect(stored.slice(0, -1)).toEqual([...original.slice(0, -2), atRequest![0]])
        expect(stored.at(-1)).toMatchObject({ chatId: neighbour.chatId, data: neighbour.data + ' continued' })
        expect(backgroundErrors).toEqual([])
    })

    it('finishes a provider stream on a reply moved by another connection during a settings commit', async () => {
        const original = storedMessages()
        const { store, connect, reopen, backgroundErrors } = await bootWindowedConversation(structuredClone(original), seed => {
            seed.characters[0].triggerscript = []
            seed.characters[0].customscript = []
        })
        const { runtime } = current
        const remote = await connect()
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
        const reply = await whileStreaming({ runtime, length: MESSAGES, windowed: true }, async ({ reply, chunk }) => {
            await runtime.flushPendingDataLocally('first-chunk')
            const commit = store.commit.bind(store)
            vi.spyOn(store, 'commit').mockImplementationOnce(async request => {
                const chat = (await remote.readConversation('character-a', 'chat-a'))!
                await remote.commit({ expectedRevision: chat.revision, conversations: [
                    { type: 'replace-range', characterId: 'character-a', conversationId: 'chat-a',
                        start: MESSAGES - 1, deleteCount: 2, messages: [chat.value.message.at(-1)!, original.at(-1)!] },
                ] })
                chunk('chunk during setting')
                await vi.waitFor(async () => expect((await liveMessage(runtime, MESSAGES))?.data).toBe('chunk during setting'))
                return commit(request)
            })
            const { updateChatBinding } = await import('../chatBindings.svelte')
            await updateChatBinding(DBState.db.characters[0].chats[0], { note: 'changed' })
            expect((await liveMessage(runtime, MESSAGES - 1))?.chatId).toBe(reply.chatId)
        })
        await runtime.flushPendingDataLocally('completed-stream')
        const chat = await reopen()
        expect(chat.note).toBe('changed')
        expect(chat.message).toEqual([...original.slice(0, -1), expect.objectContaining({ chatId: reply.chatId, data: finalText }), original.at(-1)!])
        expect(runtime.pendingWorkingSetRefreshRevision).toBeNull()
        expect(backgroundErrors).toEqual([])
    })
})
