import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { generatingConversations } from '../storage/generatingConversationRegistry'

const harness = vi.hoisted(() => {
    function store<T>(initial: T, onSet?: (value: T) => void) {
        let value = initial
        const subscribers = new Set<(value: T) => void>()
        return {
            subscribe(run: (value: T) => void) {
                run(value)
                subscribers.add(run)
                return () => subscribers.delete(run)
            },
            set(next: T) {
                value = next
                onSet?.(next)
                for (const run of subscribers) run(value)
            },
            update(updater: (value: T) => T) {
                this.set(updater(value))
            },
            value: () => value,
        }
    }

    const events: string[] = []
    const DBState = { db: {} as any }
    const selectedCharID = store(0)
    const CharEmotion = store<Record<string, Array<[string, string, number]>>>({})
    const doingChat = store(false, (value) => events.push(`doing:${value}`))
    const requests: any[] = []
    const characters = new Map<string, any>()
    const acknowledge = vi.fn(async () => {
        events.push('ack')
    })
    const drainDeferredReceives = vi.fn(async () => undefined)
    const requestChatData = vi.fn(async () => {
        events.push('request')
        const next = requests.shift()
        if (next instanceof Error) throw next
        return next
    })
    const tokenize = vi.fn(async () => 8)
    const tokenizeNum = vi.fn(async () => [1])
    const runTrigger = vi.fn(async (_char?: any, _event?: string, _context?: any): Promise<any> => null)
    const processScriptFull = vi.fn(async (_char, data: string, _mode?: string) => ({
        data,
        emoChanged: false,
    }))
    const runInlayScreen = vi.fn((_char: any, text: string): {
        text: string
        promise?: Promise<string>
    } => ({ text }))
    const sayTTS = vi.fn(async () => undefined)
    const stableDiff = vi.fn(async () => undefined)
    const notificationRequest = vi.fn(async () => 'granted')
    const notificationConstruct = vi.fn((_title?: string, _options?: NotificationOptions) => {
        events.push('notification')
    })
    const embeddingAddText = vi.fn(async () => undefined)
    const embeddingSearch = vi.fn(async () => [['happy', 1]])
    const chatOutput = new Set<(arg: any) => void | Promise<void>>()
    const projectChatOutput = vi.fn(async (input: any) => ({
        char: structuredClone(input.liveCharacter),
        chat: structuredClone(input.liveConversation),
    }))
    const resolvePosition = vi.fn(async (_characterId: string, _conversationId: string) => ({
        characterIndex: 0,
        chatIndex: 0,
    }))
    const setChatToIndex = vi.fn(async (chat: any) => structuredClone(chat))
    const flushPendingData = vi.fn(async () => undefined)
    const backgroundSettle = vi.fn()

    return {
        store,
        events,
        DBState,
        selectedCharID,
        CharEmotion,
        doingChat,
        generationReservation: null as symbol | null,
        requests,
        characters,
        acknowledge,
        drainDeferredReceives,
        requestChatData,
        tokenize,
        tokenizeNum,
        runTrigger,
        processScriptFull,
        runInlayScreen,
        sayTTS,
        stableDiff,
        notificationRequest,
        notificationConstruct,
        embeddingAddText,
        embeddingSearch,
        chatOutput,
        projectChatOutput,
        resolvePosition,
        setChatToIndex,
        flushPendingData,
        backgroundSettle,
        isLastCharPunctuation: vi.fn(() => true),
    }
})

vi.mock('../storage/database.svelte', () => ({
    activatePresetOverride: vi.fn(async () => undefined),
    setCurrentChat: vi.fn(),
}))

vi.mock('../stores.svelte', () => ({
    DBState: harness.DBState,
    selectedCharID: harness.selectedCharID,
    CharEmotion: harness.CharEmotion,
}))

vi.mock('../tokenizer', async () => (await import('./tests/sendChatTestHarness')).tokenizerModule({
    tokenize: harness.tokenize,
    tokenizeNum: harness.tokenizeNum,
}))
vi.mock('../alert', async () => (await import('./tests/sendChatTestHarness')).alertModule())
vi.mock('../parser/chatML', async () => (await import('./tests/sendChatTestHarness')).chatMLModule({
    parseChatML: vi.fn(() => []),
}))
vi.mock('./lorebook.svelte', async () => (await import('./tests/sendChatTestHarness')).lorebookModule())
vi.mock('../util', async () => (await import('./tests/sendChatTestHarness')).utilModule({
    findCharacterbyId: vi.fn((id: string) => harness.characters.get(id)),
    isLastCharPunctuation: harness.isLastCharPunctuation,
}))
vi.mock('./request/request', async () => (await import('./tests/sendChatTestHarness')).requestModule(harness.requestChatData))
vi.mock('./stableDiff', async () => (await import('./tests/sendChatTestHarness')).stableDiffModule({
    stableDiff: harness.stableDiff,
}))
vi.mock('./scripts', async () => (await import('./tests/sendChatTestHarness')).scriptsModule({
    processScriptFull: harness.processScriptFull,
}))
vi.mock('./exampleMessages', async () => (await import('./tests/sendChatTestHarness')).exampleMessagesModule())
vi.mock('./tts', async () => (await import('./tests/sendChatTestHarness')).ttsModule({
    sayTTS: harness.sayTTS,
}))
vi.mock('./memory/supaMemory', async () => (await import('./tests/sendChatTestHarness')).supaMemoryModule())
vi.mock('uuid', () => ({ v4: vi.fn(() => `id-${Math.random()}`) }))
vi.mock('./triggers', () => ({ runTrigger: harness.runTrigger }))
vi.mock('./memory/hypamemory', () => ({
    HypaProcesser: class {
        addText = harness.embeddingAddText
        similaritySearchScored = harness.embeddingSearch
    },
}))
vi.mock('./embedding/addinfo', async () => (await import('./tests/sendChatTestHarness')).addinfoModule())
vi.mock('./files/inlays', async () => (await import('./tests/sendChatTestHarness')).inlaysModule())
vi.mock('./models/modelString', async () => (await import('./tests/sendChatTestHarness')).modelStringModule())
vi.mock('./inlayScreen', async () => (await import('./tests/sendChatTestHarness')).inlayScreenModule({
    runInlayScreen: harness.runInlayScreen,
}))
vi.mock('./transformers', async () => (await import('./tests/sendChatTestHarness')).transformersModule())
vi.mock('./memory/hanuraiMemory', async () => (await import('./tests/sendChatTestHarness')).hanuraiMemoryModule())
vi.mock('./memory/hypav2', async () => (await import('./tests/sendChatTestHarness')).hypav2Module())
vi.mock('./scriptings', async () => (await import('./tests/sendChatTestHarness')).scriptingsModule())
vi.mock('../model/modellist', async () => (await import('./tests/sendChatTestHarness')).modellistModule())
vi.mock('./memory/hypav3', async () => (await import('./tests/sendChatTestHarness')).hypav3Module())
vi.mock('./modules', async () => (await import('./tests/sendChatTestHarness')).modulesModule())
vi.mock('../globalApi.svelte', async () => (await import('./tests/sendChatTestHarness')).globalApiModule())
vi.mock('../plugins/plugins.svelte', async () => (await import('./tests/sendChatTestHarness')).pluginsModule({ chatOutput: harness.chatOutput }))
vi.mock('../plugins/pluginDatabaseAccess', () => ({
    createProductionPluginChatOutputProjector: () => harness.projectChatOutput,
}))
vi.mock('../plugins/pinnedConversationPosition', async () => (await import('./tests/sendChatTestHarness')).pinnedConversationPositionModule(harness.resolvePosition))
vi.mock('./presetChain', async () => (await import('./tests/sendChatTestHarness')).presetChainModule())
vi.mock('./generationState', async importOriginal => ({
    ...await importOriginal<typeof import('./generationState')>(),
    doingChat: harness.doingChat,
    reserveGeneration: () => {
        if (harness.generationReservation || harness.doingChat.value()) return null
        const token = Symbol('generation-reservation')
        harness.generationReservation = token
        harness.doingChat.set(true)
        let released = false
        return {
            background: { signal: new AbortController().signal, progress() {}, settle: harness.backgroundSettle, takeExpiry: () => false, async end() {} },
            isCurrent: () => !released && harness.generationReservation === token,
            release: (options?: { preserveBusy?: boolean }) => {
                if (released) return
                released = true
                if (harness.generationReservation !== token) return
                harness.generationReservation = null
                if (!options?.preserveBusy) harness.doingChat.set(false)
            },
        }
    },
}))
vi.mock('../storage/persistentDataRuntime.svelte', async () => (await import('./tests/sendChatTestHarness')).persistentRuntimeModule({
    acknowledgeGenerationCompletion: harness.acknowledge,
    drainDeferredLwwReceives: harness.drainDeferredReceives,
    flushPendingData: harness.flushPendingData,
}))

import { sendChat } from './index.svelte'

function makeCharacter(id = 'char-a') {
    return {
        type: 'character',
        chaId: id,
        name: id,
        desc: '',
        firstMessage: 'Hello',
        alternateGreetings: [],
        bias: [],
        chats: [{
            id: `chat-${id}`,
            name: 'Chat',
            note: '',
            fmIndex: -1,
            localLore: [],
            message: [{ role: 'user', data: 'Hi', chatId: `user-${id}` }],
        }],
        chatPage: 0,
        reloadKeys: 0,
        emotionImages: [],
        viewScreen: 'none',
        inlayViewScreen: false,
        utilityBot: false,
        supaMemory: false,
        additionalAssets: [],
    }
}

function makeDatabase(character = makeCharacter()) {
    return {
        characters: [character],
        statics: { messages: 0 },
        botPresets: [],
        botPresetsId: 0,
        globalChatVariables: {},
        promptInfoInsideChat: false,
        promptTextInfoInsideChat: false,
        aiModel: 'gpt-test',
        maxContext: 4096,
        maxResponse: 128,
        promptTemplate: null,
        promptSettings: { trimStartNewChat: false },
        mainPrompt: '@@system\nMain',
        additionalPrompt: '',
        promptPreprocess: false,
        jailbreakToggle: false,
        jailbreak: '',
        globalNote: '',
        chainOfThought: false,
        formatingOrder: ['main', 'description', 'chats', 'lastChat'],
        bias: [],
        outputImageModal: false,
        rememberToolUsage: false,
        removeIncompleteResponse: false,
        autoContinueMinTokens: 0,
        autoContinueChat: false,
        igpPrompt: '',
        ttsAutoSpeech: false,
        notification: false,
        streamingDisplayOptimizationMode: 'off',
    }
}

function success(result: string) {
    return { type: 'success', result }
}

function streaming(result: string) {
    return {
        type: 'streaming',
        result: new ReadableStream({
            start(controller) {
                controller.enqueue({ 0: result })
                controller.close()
            },
        }),
    }
}

function streamingSnapshots(...results: string[]) {
    return {
        type: 'streaming',
        result: new ReadableStream({
            start(controller) {
                for (const result of results) controller.enqueue({ 0: result })
                controller.close()
            },
        }),
    }
}

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

let consoleLog: ReturnType<typeof vi.spyOn>

beforeAll(() => {
    consoleLog = vi.spyOn(console, 'log').mockImplementation(() => undefined)
})

afterAll(() => {
    consoleLog.mockRestore()
    vi.unstubAllGlobals()
})

beforeEach(() => {
    vi.clearAllMocks()
    harness.events.length = 0
    harness.requests.length = 0
    harness.characters.clear()
    harness.chatOutput.clear()
    const character = makeCharacter()
    harness.characters.set(character.chaId, character)
    harness.DBState.db = makeDatabase(character)
    harness.selectedCharID.set(0)
    harness.CharEmotion.set({})
    harness.generationReservation = null
    harness.doingChat.set(false)
    harness.events.length = 0
    harness.tokenize.mockResolvedValue(8)
    harness.drainDeferredReceives.mockResolvedValue(undefined)
    harness.isLastCharPunctuation.mockReturnValue(true)
    harness.acknowledge.mockImplementation(async () => {
        harness.events.push('ack')
    })
    harness.requestChatData.mockImplementation(async () => {
        harness.events.push('request')
        const next = harness.requests.shift()
        if (next instanceof Error) throw next
        return next
    })
    harness.runTrigger.mockResolvedValue(null)
    harness.processScriptFull.mockImplementation(async (_char, data: string, _mode?: string) => ({
        data,
        emoChanged: false,
    }))
    harness.runInlayScreen.mockImplementation((_char, text: string) => ({ text }))
    harness.sayTTS.mockResolvedValue(undefined)
    harness.stableDiff.mockResolvedValue(undefined)
    harness.embeddingAddText.mockResolvedValue(undefined)
    harness.embeddingSearch.mockResolvedValue([['happy', 1]])
    harness.notificationRequest.mockResolvedValue('granted')
    harness.projectChatOutput.mockImplementation(async (input: any) => ({
        char: structuredClone(input.liveCharacter),
        chat: structuredClone(input.liveConversation),
    }))
    harness.setChatToIndex.mockImplementation(async (chat: any) => structuredClone(chat))

    class TestNotification {
        static permission: NotificationPermission = 'granted'
        static requestPermission = harness.notificationRequest
        onclick: (() => void) | null = null
        constructor(title: string, options?: NotificationOptions) {
            harness.notificationConstruct(title, options)
        }
    }
    vi.stubGlobal('Notification', TestNotification)
})

describe('sendChat generation durability control flow', () => {
    it('dispatches final transformed output sequentially before persistence acknowledgement', async () => {
        const firstListener = deferred()
        const firstStarted = deferred()
        const listenerEvents: string[] = []
        let durableChat: any
        const first = vi.fn(async (arg: any) => {
            listenerEvents.push(`first:${arg.chat.message.at(-1).data}`)
            firstStarted.resolve()
            await firstListener.promise
        })
        const second = vi.fn(async (arg: any) => {
            listenerEvents.push(`second:${arg.chat.message.at(-1).data}`)
            const replacement = structuredClone(arg.chat)
            replacement.note = 'persisted by targeted setter'
            durableChat = await harness.setChatToIndex(replacement)
        })
        harness.chatOutput.add(first)
        harness.chatOutput.add(second)
        harness.runTrigger.mockImplementation(async (_char, event, context) => {
            if (event !== 'output') return null
            const chat = structuredClone(context.chat)
            chat.message.at(-1).data = 'trigger transformed'
            return { chat }
        })
        harness.runInlayScreen.mockImplementation((_char, text: string) => ({
            text: text === 'trigger transformed' ? 'inlay transformed' : text,
        }))
        harness.requests.push(streaming('provider output'))

        const sending = sendChat()
        await firstStarted.promise

        expect(first).toHaveBeenCalledOnce()
        expect(second).not.toHaveBeenCalled()
        expect(harness.acknowledge).not.toHaveBeenCalled()
        firstListener.resolve()
        await expect(sending).resolves.toBe(true)

        expect(listenerEvents).toEqual([
            'first:inlay transformed',
            'second:inlay transformed',
        ])
        expect(durableChat).toMatchObject({
            note: 'persisted by targeted setter',
            message: [expect.anything(), expect.objectContaining({ data: 'inlay transformed' })],
        })
        expect(harness.setChatToIndex).toHaveBeenCalledOnce()
        expect(harness.events.indexOf('ack')).toBeGreaterThan(-1)
        expect(harness.flushPendingData).not.toHaveBeenCalled()
        expect(harness.projectChatOutput).toHaveBeenCalledOnce()
        const character = harness.DBState.db.characters[0]
        expect(harness.resolvePosition).toHaveBeenCalledExactlyOnceWith(character.chaId, character.chats[0].id)
        expect(first).toHaveBeenCalledWith(expect.objectContaining({ characterIndex: 0, chatIndex: 0 }))
        expect(second).toHaveBeenCalledWith(expect.objectContaining({ characterIndex: 0, chatIndex: 0 }))
    })

    it('keeps the provider identity on the response without storing the request body', async () => {
        const provider = { name: 'Registered', plugin: 'Example', modelId: 'actual', reportsRequests: true }
        harness.requestChatData.mockImplementationOnce(async (...args) => {
            const request = (args as unknown[])[0] as { providerLog: import('../network/generationRequests').ProviderLogContext }
            request.providerLog.provider = provider
            const { rememberRequestBody } = await import('../network/generationRequests')
            rememberRequestBody(request.providerLog.generationId, '{"prompt":"transient input"}')
            return success('Response')
        })
        await expect(sendChat()).resolves.toBe(true)
        const message = harness.DBState.db.characters[0].chats[0].message.at(-1)
        expect(message.generationInfo.pluginProvider).toEqual(provider)
        expect(JSON.stringify(message)).not.toContain('transient input')
        const { requestsForGeneration } = await import('../network/generationRequests')
        expect(requestsForGeneration(message.generationInfo.generationId)[0].body).toContain('transient input')
    })

    it('acknowledges a non-streaming response before notification', async () => {
        const acknowledgement = deferred()
        harness.acknowledge.mockImplementationOnce(async () => {
            harness.events.push('ack:start')
            await acknowledgement.promise
            harness.events.push('ack:done')
        })
        harness.DBState.db.notification = true
        harness.requests.push(success('Response'))

        const sending = sendChat()
        await vi.waitFor(() => expect(harness.acknowledge).toHaveBeenCalledOnce())

        expect(harness.notificationConstruct).not.toHaveBeenCalled()
        acknowledgement.resolve()
        await expect(sending).resolves.toBe(true)

        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toBe('Response')
        expect(harness.events.indexOf('ack:done')).toBeLessThan(harness.events.indexOf('notification'))
    })

    it.each([
        ['streaming', streaming('Stream response'), {}],
        ['non-streaming continue', success(' continued'), { continue: true }],
    ])('acknowledges %s completion after applying the response', async (_name, response, arg) => {
        if ('continue' in arg) {
            harness.DBState.db.characters[0].chats[0].message.push({
                role: 'char',
                data: 'Existing',
                chatId: 'existing-response',
            })
        }
        harness.requests.push(response)

        await expect(sendChat(arg)).resolves.toBe(true)

        expect(harness.acknowledge).toHaveBeenCalledOnce()
        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toContain(
            'continue' in arg ? 'Existing' : 'Stream response',
        )
    })

    it('does not acknowledge preview, abort, or provider failure paths', async () => {
        const drained: unknown[] = []
        harness.drainDeferredReceives.mockImplementation(async (epoch?: number) => {
            drained.push({ epoch, registered: generatingConversations.snapshot() })
        })
        await expect(sendChat({ preview: true })).resolves.toBe(true)

        harness.doingChat.set(false)
        harness.events.length = 0
        harness.requests.push(success('Ignored'))
        const controller = new AbortController()
        controller.abort()
        await expect(sendChat({ signal: controller.signal })).resolves.toBe(false)

        harness.doingChat.set(false)
        harness.events.length = 0
        harness.requests.push({ type: 'fail', result: 'provider failed' })
        await expect(sendChat()).resolves.toBe(false)

        expect(harness.acknowledge).not.toHaveBeenCalled()
        expect(harness.drainDeferredReceives.mock.calls).toEqual([[0], [0], [0]])
        expect(drained).toEqual(Array(3).fill({ epoch: 0, registered: [] }))
    })

    it('drains deferred receives for the generated conversation after the selection moves away', async () => {
        const response = deferred<ReturnType<typeof success>>()
        const character = harness.DBState.db.characters[0]
        character.chats.push({ ...structuredClone(character.chats[0]), id: 'chat-other' })
        harness.requests.push(response.promise)
        const drained: unknown[] = []
        harness.drainDeferredReceives.mockImplementation(async (epoch?: number) => {
            drained.push({ epoch, registered: generatingConversations.snapshot() })
        })

        const sending = sendChat()
        await vi.waitFor(() => expect(harness.requestChatData).toHaveBeenCalledOnce())
        expect(generatingConversations.snapshot()).toEqual([{ characterId: 'char-a', conversationId: 'chat-char-a' }])
        character.chatPage = 1
        response.resolve(success('Late response'))

        await expect(sending).resolves.toBe(false)
        expect(harness.acknowledge).not.toHaveBeenCalled()
        expect(harness.drainDeferredReceives).toHaveBeenCalledExactlyOnceWith(0)
        expect(drained).toEqual([{ epoch: 0, registered: [] }])
        expect(generatingConversations.snapshot()).toEqual([])
    })

    it('acknowledges an applied response for the generated conversation after the selection moves away', async () => {
        const character = harness.DBState.db.characters[0]
        character.chats.push({ ...structuredClone(character.chats[0]), id: 'chat-other' })
        harness.requests.push(success('Applied response'))
        // Snapshots are compared afterwards because the finally branch logs acknowledgement errors.
        const registered: unknown[] = []
        harness.runTrigger.mockImplementation(async (_char, event) => {
            if (event !== 'output') return null
            registered.push(generatingConversations.snapshot())
            character.chatPage = 1
            return null
        })
        harness.acknowledge.mockImplementation(async () => {
            registered.push(generatingConversations.snapshot())
            harness.events.push('ack')
        })

        await expect(sendChat()).resolves.toBe(false)

        expect(character.chats[0].message.at(-1)).toMatchObject({ role: 'char', data: 'Applied response' })
        expect(character.chats[1].message.at(-1)).toMatchObject({ role: 'user' })
        expect(registered).toEqual([[{ characterId: 'char-a', conversationId: 'chat-char-a' }], []])
        expect(harness.acknowledge).toHaveBeenCalledExactlyOnceWith(0)
        expect(harness.drainDeferredReceives).not.toHaveBeenCalled()
        expect(generatingConversations.snapshot()).toEqual([])
    })

    it('acknowledges a partially committed streaming response when the stream is aborted', async () => {
        const controller = new AbortController()
        const committed = deferred()
        let pushed = false
        harness.requests.push({
            type: 'streaming',
            result: new ReadableStream({
                async pull(streamController) {
                    if (!pushed) {
                        pushed = true
                        streamController.enqueue({ 0: 'Partial response' })
                        return
                    }
                    await committed.promise
                    controller.abort()
                    streamController.close()
                },
            }),
        })

        const sending = sendChat({ signal: controller.signal })
        await vi.waitFor(() => expect(
            harness.DBState.db.characters[0].chats[0].message.at(-1).data,
        ).toBe('Partial response'))
        committed.resolve()

        await expect(sending).resolves.toBe(false)
        expect(harness.acknowledge).toHaveBeenCalledOnce()
    })

    it('durably acknowledges a live response before propagating tokenization failure', async () => {
        const failure = new Error('tokenization failed')
        harness.requests.push(success('Kept response'))
        harness.tokenize.mockRejectedValueOnce(failure)

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toBe('Kept response')
        expect(harness.acknowledge).toHaveBeenCalledOnce()
    })

    it('stages the first raw provider result when its semantic output pass fails', async () => {
        const failure = new Error('first semantic output pass failed')
        const acknowledgement = deferred()
        harness.requests.push(success('Raw provider response'))
        harness.processScriptFull.mockImplementation(async (_char, data: string, mode?: string) => {
            if (mode === 'editoutput') throw failure
            return { data, emoChanged: false }
        })
        harness.acknowledge.mockImplementationOnce(async () => {
            await acknowledgement.promise
        })

        const sending = sendChat()
        await vi.waitFor(() => expect(harness.acknowledge).toHaveBeenCalledOnce())

        const output = harness.DBState.db.characters[0].chats[0].message.at(-1)
        expect(output).toMatchObject({
            role: 'char',
            data: 'Raw provider response',
            generationInfo: expect.objectContaining({ generationId: expect.any(String) }),
        })
        const state = await Promise.race([
            sending.then(() => 'resolved', () => 'rejected'),
            new Promise<string>((resolve) => setTimeout(() => resolve('pending'), 0)),
        ])
        expect(state).toBe('pending')

        acknowledgement.resolve()
        await expect(sending).rejects.toBe(failure)
    })

    it('stages the latest multiline raw result when a middle semantic pass fails', async () => {
        const failure = new Error('middle multiline semantic pass failed')
        let outputPass = 0
        harness.requests.push({
            type: 'multiline',
            result: [
                ['char', 'First choice'],
                ['char', 'Raw second choice'],
                ['char', 'Unreached third choice'],
            ],
        })
        harness.processScriptFull.mockImplementation(async (_char, data: string, mode?: string) => {
            if (mode === 'editoutput' && ++outputPass === 2) throw failure
            return { data, emoChanged: false }
        })

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toBe(
            'Raw second choice',
        )
        expect(harness.acknowledge).toHaveBeenCalledOnce()
    })

    it('stages the latest streaming snapshot when an intermediate semantic pass fails', async () => {
        const failure = new Error('streaming semantic pass failed')
        let outputPass = 0
        harness.requests.push(streamingSnapshots('First snapshot', 'Latest raw snapshot'))
        harness.processScriptFull.mockImplementation(async (_char, data: string, mode?: string) => {
            if (mode === 'editoutput' && ++outputPass === 2) throw failure
            return { data, emoChanged: false }
        })

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toBe(
            'Latest raw snapshot',
        )
        expect(harness.acknowledge).toHaveBeenCalledOnce()
    })

    it.each([
        ['inlay processing', (failure: Error) => {
            harness.runInlayScreen.mockReturnValueOnce({
                text: 'Kept response',
                promise: Promise.reject(failure),
            })
        }],
        ['TTS', (failure: Error) => {
            harness.DBState.db.ttsAutoSpeech = true
            harness.sayTTS.mockRejectedValueOnce(failure)
        }],
        ['IGP', (failure: Error) => {
            harness.DBState.db.igpPrompt = 'IGP prompt'
            harness.requests.push(failure)
        }],
        ['emotion embedding', (failure: Error) => {
            const character = harness.DBState.db.characters[0]
            character.viewScreen = 'emotion'
            character.emotionImages = [['happy', 'asset']]
            harness.DBState.db.emotionProcesser = 'embedding'
            harness.embeddingAddText.mockRejectedValueOnce(failure)
        }],
        ['image generation', (failure: Error) => {
            harness.DBState.db.characters[0].viewScreen = 'imggen'
            harness.stableDiff.mockRejectedValueOnce(failure)
        }],
    ])('acknowledges before propagating %s failure after a response is live', async (_name, configure) => {
        const failure = new Error(`${_name} failed`)
        harness.requests.push(success('Kept response'))
        configure(failure)

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.DBState.db.characters[0].chats[0].message.at(-1).data).toContain('Kept response')
        expect(harness.acknowledge).toHaveBeenCalledOnce()
    })

    it('acknowledges an emotion embedding early return', async () => {
        const character = harness.DBState.db.characters[0]
        character.viewScreen = 'emotion'
        character.emotionImages = [['happy', 'asset']]
        harness.DBState.db.emotionProcesser = 'embedding'
        harness.requests.push(success('Emotion response'))

        await expect(sendChat()).resolves.toBe(true)

        expect(harness.acknowledge).toHaveBeenCalledOnce()
        expect(harness.CharEmotion.value()[character.chaId]?.at(-1)?.[0]).toBe('happy')
    })

    it.each([['joy', ' joy\n'], ['Big Smile', ' Big Smile\n'], ['joy', 'joy.']])('picks the emotion %s from the one reply %j of the auxiliary model', async (name, reply) => {
        const character = harness.DBState.db.characters[0]
        character.viewScreen = 'emotion'
        character.emotionImages = [[' ', 'asset-blank'], ['other', 'asset-a'], [name, 'asset-b']]
        harness.requestChatData.mockImplementationOnce(async () => success('Kept response'))
            .mockImplementationOnce(async (...[request]: { noMultiGen?: boolean }[]) => request.noMultiGen
                ? success(reply)
                : { type: 'multiline', result: [['char', name], ['char', 'other']] })

        await expect(sendChat()).resolves.toBe(true)

        expect(harness.CharEmotion.value()[character.chaId]?.at(-1)?.[0]).toBe(name)
    })

    it('acknowledges before auto-continue recursion and before releasing doingChat', async () => {
        const firstAcknowledgement = deferred()
        harness.DBState.db.autoContinueMinTokens = 2
        harness.tokenize.mockResolvedValue(1)
        harness.requests.push(success('First part'), success('Second part'))
        harness.acknowledge
            .mockImplementationOnce(async () => {
                harness.events.push('ack:first:start')
                await firstAcknowledgement.promise
                harness.events.push('ack:first:done')
            })
            .mockImplementationOnce(async () => {
                harness.events.push('ack:second')
            })

        const sending = sendChat()
        await vi.waitFor(() => expect(harness.acknowledge).toHaveBeenCalledTimes(1))

        expect(harness.requestChatData).toHaveBeenCalledOnce()
        expect(harness.events).not.toContain('doing:false')
        firstAcknowledgement.resolve()
        await expect(sending).resolves.toBe(true)

        expect(harness.requestChatData).toHaveBeenCalledTimes(2)
        expect(harness.acknowledge).toHaveBeenCalledTimes(2)
        expect(harness.events.indexOf('ack:first:done')).toBeLessThan(
            harness.events.indexOf('doing:false'),
        )
    })

    it('does not recurse or release doingChat when auto-continue acknowledgement fails', async () => {
        const failure = new Error('local commit failed')
        harness.DBState.db.autoContinueMinTokens = 2
        harness.tokenize.mockResolvedValue(1)
        harness.requests.push(success('First part'), success('Must not run'))
        harness.acknowledge.mockRejectedValueOnce(failure)

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.requestChatData).toHaveBeenCalledOnce()
        expect(harness.acknowledge).toHaveBeenCalledOnce()
        expect(harness.events).not.toContain('doing:false')
    })

    it('acknowledges before output-trigger resend recursion', async () => {
        let outputCount = 0
        harness.runTrigger.mockImplementation(async (_char, event, context) => {
            if (event !== 'output') return null
            outputCount++
            return outputCount === 1
                ? { chat: context.chat, sendAIprompt: true }
                : { chat: context.chat }
        })
        harness.requests.push(success('First response'), success('Resent response'))

        await expect(sendChat()).resolves.toBe(true)

        expect(harness.requestChatData).toHaveBeenCalledTimes(2)
        expect(harness.acknowledge).toHaveBeenCalledTimes(2)
        const firstAck = harness.events.indexOf('ack')
        expect(firstAck).toBeGreaterThan(-1)
        expect(firstAck).toBeLessThan(harness.events.indexOf('doing:false'))
    })

    it('does not resend when output-trigger acknowledgement fails', async () => {
        const failure = new Error('local commit failed')
        harness.runTrigger.mockImplementation(async (_char, event, context) =>
            event === 'output'
                ? { chat: context.chat, sendAIprompt: true }
                : null,
        )
        harness.requests.push(success('First response'), success('Must not run'))
        harness.acknowledge.mockRejectedValueOnce(failure)

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.requestChatData).toHaveBeenCalledOnce()
        expect(harness.acknowledge).toHaveBeenCalledOnce()
        expect(harness.events).not.toContain('doing:false')
    })

    it('does not publish terminal side effects when local acknowledgement fails', async () => {
        const failure = new Error('local PDS failed')
        harness.DBState.db.notification = true
        harness.requests.push(success('Locally dirty response'))
        harness.acknowledge.mockRejectedValueOnce(failure)

        await expect(sendChat()).rejects.toBe(failure)

        expect(harness.acknowledge).toHaveBeenCalledOnce()
        expect(harness.notificationConstruct).not.toHaveBeenCalled()
    })

    it('settles the generation background once with the outcome of success, exception, and early return', async () => {
        harness.requests.push(success('Kept alive'))
        await expect(sendChat()).resolves.toBe(true)

        harness.requests.push(new Error('request failed'))
        await expect(sendChat()).rejects.toThrow('request failed')

        harness.doingChat.set(false)
        await expect(sendChat({ preview: true })).resolves.toBe(true)

        expect(harness.backgroundSettle.mock.calls).toEqual([[true], [false], [false]])
    })
})
