import { IDBFactory, IDBKeyRange } from 'fake-indexeddb'
import { beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { get } from 'svelte/store'
import type { Database, Message } from 'src/ts/storage/database.svelte'
import type { PersistentDataRuntimeStateAdapter } from 'src/ts/storage/persistentDataRuntime'

// The real chat screen, sendChat and store. Only the provider, the tokenizer and the message list are stand-ins.
const mocks = vi.hoisted(() => ({
    runtime: null as any, store: null as any, limited: false, chats: null as any, request: vi.fn(),
}))
vi.mock('src/ts/storage/persistentDataRuntime.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('src/ts/storage/persistentDataRuntime.svelte')>(),
    getPersistentDataRuntime: () => mocks.runtime,
    drainDeferredLwwReceives: async () => undefined,
    getPersistentStorageAuthorityEpoch: () => mocks.runtime.getStorageAuthorityEpoch(),
    getPersistentNavigationGeneration: () => mocks.runtime.getNavigationGeneration(),
    getPersistentRevision: () => mocks.runtime.revision,
    peekActiveConversationSession: () => mocks.runtime?.getActiveConversationSession() ?? null,
    ...Object.fromEntries([
        'acknowledgeGenerationCompletion', 'assertPersistentMutationAllowed', 'acquireCompleteConversation',
        'captureSelectedConversationAuthority', 'captureSelectedConversationTarget', 'recordSelectedCharacterLastInteraction',
        'captureWindowedConversationMutationController', 'flushPendingData', 'flushPendingDataLocally',
        'getActiveConversationSession', 'getActiveConversationViewportSource', 'invalidateActiveConversationSession',
    ].map(name => [name, (...args: unknown[]) => mocks.runtime[name](...args)])),
}))
vi.mock('src/ts/storage/persistentDataStoreFactory', async () => (await import('src/ts/process/tests/sendChatTestHarness')).persistentDataStoreFactoryModule(() => mocks.store))
vi.mock('src/ts/storage/deviceSettings', async (importOriginal) => (await import('src/ts/process/tests/sendChatTestHarness')).historyWindowDeviceSettingsModule(importOriginal, () => mocks.limited))
vi.mock('src/ts/process/request/request', async () => (await import('src/ts/process/tests/sendChatTestHarness')).requestModule(mocks.request))
vi.mock('src/ts/tokenizer', async () => (await import('src/ts/process/tests/sendChatTestHarness')).tokenizerModule({
    tokenize: vi.fn(async () => 10), encodeWithTokenizer: vi.fn(async () => new Array(10).fill(0)),
}))
vi.mock('src/ts/alert', async () => (await import('src/ts/process/tests/sendChatTestHarness')).alertModule({ alertConfirm: vi.fn() }))
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('src/ts/process/stableDiff', async () => (await import('src/ts/process/tests/sendChatTestHarness')).stableDiffModule())
vi.mock('src/ts/process/tts', async () => (await import('src/ts/process/tests/sendChatTestHarness')).ttsModule())
vi.mock('src/ts/process/transformers', async () => (await import('src/ts/process/tests/sendChatTestHarness')).transformersModule())
vi.mock('./Chats.svelte', () => ({ default: (_anchor: unknown, props: unknown) => { mocks.chats = props; return {} } }))
vi.mock('src/lib/UI/DeferredMarkdown.svelte', async () => ({ default: (await import('./SuggestionLabel.test.svelte')).default }))

import { language } from 'src/lang'
import { DBState, selectedCharID } from 'src/ts/stores.svelte'
import { doingChat, generationCancellation } from 'src/ts/process/generationState'
import { sendChat } from 'src/ts/process/index.svelte'
import { IndexedDbPersistentDataStore } from 'src/ts/storage/indexedDbPersistentDataStore'
import { capturePersistentRoot, createPersistentDataRuntime, publishPersistentConversationReplacementToWorkingSet } from 'src/ts/storage/persistentDataRuntime'
import DefaultChatScreen from './DefaultChatScreen.svelte'

const chat = (id: string, suggestMessages?: string[]) => ({
    id, name: id, note: '', localLore: [], fmIndex: -1, suggestMessages,
    message: Array.from({ length: 40 }, (_, index): Message => ({ role: index % 2 ? 'char' : 'user', data: `${id} ${index}`, chatId: `${id}-${index}`, time: 1 })),
})

async function openScreen() {
    const seed = {
        username: 'User', userIcon: '', personas: [{ name: 'User', icon: '' }], selectedPersona: 0, plugins: [], botPresets: [], modules: [], enabledModules: [],
        aiModel: 'synthetic', subModel: 'synthetic', maxContext: 200, maxResponse: 0, promptTemplate: [{ type: 'chat', rangeStart: 0, rangeEnd: 'end' }],
        promptSettings: { postEndInnerFormat: '' }, globalChatVariables: {}, statics: { messages: 0 }, bias: [], presetRegex: [], formatingOrder: [],
        streamingDisplayOptimizationMode: 'off', supaModelType: 'none', translator: '', autoSuggestPrompt: '', useAutoSuggestions: true,
        characters: [{
            type: 'character', chaId: 'character', name: 'Synthetic', firstMessage: '', exampleMessage: '', alternateGreetings: [], bias: [], additionalAssets: [], emotionImages: [],
            globalLore: [], chatFolders: [], customscript: [], triggerscript: [], viewScreen: 'none', chatPage: 0, chats: [chat('first', ['former']), chat('second', ['of the second'])],
        }],
    } as unknown as Database
    const store = new IndexedDbPersistentDataStore('suggestions', new IDBFactory(), IDBKeyRange)
    await store.open()
    await store.replaceFromDatabase(structuredClone(seed))
    DBState.db = seed
    selectedCharID.set(0)
    const selected = () => DBState.db.characters[0]
    const state: PersistentDataRuntimeStateAdapter = {
        captureWorkingSetDatabase: () => DBState.db,
        captureRoot: () => capturePersistentRoot(DBState.db),
        captureSelectedCharacter: selected,
        captureCharacter: (id) => DBState.db.characters.find((candidate) => candidate.chaId === id) ?? null,
        getSelectedCharacterId: () => selected().chaId,
        getSelectedConversationId: () => selected().chats[selected().chatPage]?.id,
        replaceDatabase: (next) => { DBState.db = next },
        publishCharacter: (next) => { DBState.db.characters[0] = next },
        publishConversation: (_id, conversation, next) => {
            if (next) DBState.db.characters[0] = next
            else selected().chats[selected().chatPage] = conversation
        },
        publishConversationReplacement: (result) => { publishPersistentConversationReplacementToWorkingSet(DBState.db, result) },
        canUseWindowedSelectedConversation: () => true,
        isConversationOperationActive: () => false,
        conversationViewportRowBudget: 64,
    }
    mocks.store = store
    mocks.runtime = createPersistentDataRuntime({ store, state, onBackgroundError: (error) => { throw error }, prepareDatabase: async (candidate) => candidate })
    await mocks.runtime.initializeActiveWorkingSet(DBState.db)
    await vi.waitFor(() => expect(mocks.runtime.getSelectedConversationMode()).toBe('windowed'))
    const screen = mount(DefaultChatScreen, { target: document.body })
    onTestFinished(() => unmount(screen))
    flushSync()
}

const shown = () => { flushSync(); return [...document.querySelectorAll('[data-label]')].map(label => label.textContent) }
const send = (text: string) => {
    const input = document.querySelector<HTMLTextAreaElement>('textarea.input-text')!
    input.value = text
    input.dispatchEvent(new Event('input', { bubbles: true }))
    document.querySelector<HTMLButtonElement>('.button-icon-send')!.click()
}

let reply: (signal: AbortSignal) => Promise<{ type: string, result: string }>
let asked: string[]
beforeEach(() => {
    asked = []
    mocks.request.mockImplementation(async ({ formated }, model, signal) => {
        if (model !== 'submodel') return await reply(signal)
        asked.push(formated.at(-1).content.split(',').at(-1))
        return { type: 'success', result: `- new ${asked.length}` }
    })
})

it.each([true, false])('asks for suggestions once for each finished reply and for nothing else (loading limit: %s)', async (limited) => {
    mocks.limited = limited
    await openScreen()
    const loads = vi.spyOn(mocks.runtime, 'acquireCompleteConversation')
    const ended = () => vi.waitFor(() => {
        flushSync()
        expect(get(doingChat)).toBe(false)
        expect(document.body.textContent).not.toContain(language.creatingSuggestions)
    })
    expect(shown()).toEqual(['former'])

    reply = async () => ({ type: 'success', result: 'Answer' })
    send('Question')
    await vi.waitFor(() => expect(shown()).toEqual(['new 1']))
    mocks.chats.onReroll()
    await vi.waitFor(() => expect(shown()).toEqual(['new 2']))
    await ended()
    expect(asked).toEqual(['Synthetic:Answer', 'Synthetic:Answer'])
    if (limited) expect(loads).not.toHaveBeenCalled()

    const stopped = vi.fn()
    reply = (signal) => new Promise(resolve => {
        stopped()
        signal.addEventListener('abort', () => resolve({ type: 'fail', result: 'aborted' }))
    })
    send('Stopped')
    await vi.waitFor(() => expect(stopped).toHaveBeenCalled())
    get(generationCancellation)!()
    await ended()
    reply = async () => ({ type: 'fail', result: 'Synthetic failure' })
    send('Failed')
    await ended()
    await sendChat({ previewPrompt: true })
    await ended()

    let leave!: () => void
    const left = new Promise<void>(resolve => { leave = resolve })
    const answering = vi.fn()
    reply = async () => { answering(); await left; return { type: 'success', result: 'Late' } }
    send('Left')
    await vi.waitFor(() => expect(answering).toHaveBeenCalled())
    await mocks.runtime.activateConversation('second')
    leave()
    await ended()
    expect(shown()).toEqual(['of the second'])
    await mocks.runtime.activateConversation('first')
    await ended()
    expect(shown()).toEqual(['new 2'])
    expect(asked).toHaveLength(2)
})

it('leaves the suggestions of a chat alone that is opened while those of the former chat are saved', async () => {
    mocks.limited = true
    await openScreen()
    const loads = vi.spyOn(mocks.runtime, 'acquireCompleteConversation')
    const acquireRevision = mocks.store.acquireRevision.bind(mocks.store)
    let open!: () => void
    const opened = new Promise<void>(resolve => { open = resolve })
    const saving = vi.fn()
    const closed = vi.fn()
    reply = async () => ({ type: 'success', result: 'Answer' })
    const provide = mocks.request.getMockImplementation()!
    mocks.request.mockImplementation(async (...args) => {
        const result = await provide(...args)
        // The next read opens the history window of the write.
        if (args[1] === 'submodel') vi.spyOn(mocks.store, 'acquireRevision').mockImplementationOnce(async (revision) => {
            saving()
            await opened
            const lease = await acquireRevision(revision)
            const release = lease.release.bind(lease)
            lease.release = async () => { await release(); closed() }
            return lease
        })
        return result
    })
    send('Question')
    await vi.waitFor(() => expect(saving).toHaveBeenCalled())
    await mocks.runtime.activateConversation('second')
    open()
    await vi.waitFor(() => expect(closed).toHaveBeenCalled())
    // A write that went on would load the chat that is open now.
    await new Promise(resolve => setTimeout(resolve))
    await Promise.all(loads.mock.results.map(({ value }) => value))
    await new Promise(resolve => setTimeout(resolve))
    expect(shown()).toEqual(['of the second'])
    expect(DBState.db.characters[0].chats[1].suggestMessages).toEqual(['of the second'])
    expect(asked).toEqual(['Synthetic:Answer'])
})
