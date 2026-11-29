// @vitest-environment happy-dom

import { afterEach, expect, test, vi } from 'vitest'
import { mount, unmount } from 'svelte'
import type { character, Message } from 'src/ts/storage/database.svelte'
import { ActiveConversationSession } from 'src/ts/storage/activeConversationSession'
import { SynchronousSessionConversationViewportSource } from 'src/ts/conversationViewportSource'
import type { LiveChatParserProjectionResolver } from 'src/ts/selectedConversationLiveParserProjection'

const view = vi.hoisted(() => ({
    database: { characters: [] as character[], templateDefaultVariables: '' },
    session: null as unknown,
    // A setting the shown rows read when they render.
    label: 'before',
    // How long a projection and a parse take, so each re-render stage crosses tasks.
    delayMs: 0,
}))
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

vi.mock('src/ts/storage/persistentDataRuntime.svelte', () => ({
    peekActiveConversationSession: () => view.session,
}))
vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => view.database,
    getCurrentCharacter: () => view.database.characters[0],
    getCurrentChat: () => view.database.characters[0]?.chats[0],
    setDatabase: vi.fn(),
}))
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule({
    hasher: vi.fn(),
    risuChatParser: (value: string) => value,
    ParseMarkdown: async (value: string) => {
        const label = view.label
        await wait(view.delayMs)
        return `${value} [${label}]`
    },
    trimMarkdown: (value: string) => value,
    addMetadataToElement: (value: string) => value,
    postTranslationParse: (value: string) => value,
    getDistance: () => 0,
}))
vi.mock('src/ts/alert', () => ({
    alertConfirm: vi.fn(),
    alertError: vi.fn(),
    alertInput: vi.fn(),
    alertNormal: vi.fn(),
    alertSelect: vi.fn(),
    alertToast: vi.fn(),
}))
vi.mock('src/ts/platform', async () => (await import('src/ts/platform.testSupport')).platformModule({ runtime: 'tauri', os: 'windows' }))
vi.mock('src/ts/tokenizer', () => ({ tokenize: vi.fn() }))
vi.mock('src/ts/util', () => ({
    asBuffer: vi.fn(),
    parseKeyValue: () => [],
    getPersonaPrompt: vi.fn(),
    getUserIcon: vi.fn(),
    getUserName: vi.fn(),
    sleep: () => Promise.resolve(),
}))
vi.mock('src/ts/process/modules', () => ({
    getModuleLorebooks: () => [],
    getModuleTriggers: () => [],
    getModuleAssets: () => [],
}))
vi.mock('src/ts/process/files/inlays', () => ({
    getInlayAsset: vi.fn(),
    writeInlayImage: vi.fn(),
}))
vi.mock('src/ts/process/lorebook.svelte', () => ({
    loadLoreBookV3PromptFromCompatibilitySnapshot: vi.fn(),
}))
vi.mock('src/ts/process/memory/hypamemory', () => ({ HypaProcesser: vi.fn() }))
vi.mock('src/ts/process/request/request', () => ({ requestChatData: vi.fn() }))
vi.mock('src/ts/process/stableDiff', () => ({ generateAIImage: vi.fn() }))
vi.mock('src/ts/translator/translator', () => ({
    getLLMCache: vi.fn(),
    translateHTML: vi.fn(),
}))
vi.mock('src/ts/characters', () => ({
    getCharImage: async (source: string) => source,
}))
vi.mock('src/ts/globalApi.svelte', () => ({
    chatFoldedStateMessageIndex: { index: -1 },
    fetchNative: vi.fn(),
    readImage: vi.fn(),
    getFileSrc: vi.fn(),
}))
vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: {
            get db() {
                return view.database
            },
        },
        selIdState: { selId: 0 },
        selectedCharID: writable(0),
        ReloadChatPointer: writable({}),
        ReloadGUIPointer: writable(0),
        ScriptDisplayRefreshPointer: writable(0),
        ScriptDisplayRebuildPointer: writable(0),
        createSimpleCharacter: (char: character) => ({
            type: 'simple',
            chaId: char.chaId,
            virtualscript: char.virtualscript,
            customscript: char.customscript,
            additionalAssets: char.additionalAssets,
            emotionImages: char.emotionImages,
            triggerscript: char.triggerscript,
        }),
    }
})
vi.mock('./Chat.svelte', async () => ({
    default: (await import('./ChatLuaBodyProbe.test.svelte')).default,
}))
vi.mock('./CreatorQuote.svelte', async () => ({
    default: (await import('./ChatMountProbe.test.svelte')).default,
}))

import ChatsHarness from './ChatsHarness.test.svelte'
import { ReloadChatPointer } from 'src/ts/stores.svelte'
import { requestScriptDisplayRefresh } from 'src/ts/process/scriptDisplayRefresh'
import { registerDisplayRow } from 'src/ts/process/scriptVariableReads'
import { waitForDisplayRendersIdle } from 'src/ts/process/displayRenderActivity'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    view.label = 'before'
    view.delayMs = 0
    view.session = null
    ReloadChatPointer.set({})
})

function openConversation(count: number) {
    const messages: Message[] = Array.from({ length: count }, (_, index) => ({
        role: 'char',
        data: `message ${index}`,
        chatId: `message-${index}`,
    }))
    const character = {
        type: 'character',
        name: 'Character',
        image: 'character.png',
        chaId: 'character-id',
        chatPage: 0,
        chats: [{ id: 'chat-room-id', message: messages, isStreaming: false, activeStreamingDisplayOptimizationMode: 'balanced' }],
        firstMessage: 'first greeting',
        alternateGreetings: [],
        creatorNotes: '',
        removedQuotes: false,
        customscript: [],
        additionalAssets: [],
        emotionImages: [],
        triggerscript: [],
    } as unknown as character
    const conversation = character.chats[0]
    const session = new ActiveConversationSession({
        characterId: character.chaId,
        conversationId: conversation.id!,
        conversation,
        storeRevision: 1,
    })
    view.database = { characters: [character], templateDefaultVariables: '' }
    view.session = session
    const source = new SynchronousSessionConversationViewportSource({
        session,
        captureCurrent: () => ({ character, conversation }),
    })
    const resolver: LiveChatParserProjectionResolver = {
        resolve: async ({ row, totalMessages }) => {
            await wait(view.delayMs)
            return {
                kind: 'complete',
                characterId: character.chaId,
                conversationId: conversation.id!,
                revision: session.version,
                totalMessages,
                chatID: row.absoluteIndex,
                projectedChatID: row.absoluteIndex,
                historyOffset: 0,
                reasons: ['projection-budget'],
                release: () => {},
            }
        },
    }
    const target = document.createElement('div')
    document.body.append(target)
    let mounted: ReturnType<typeof mount> | null = mount(ChatsHarness, {
        target,
        props: { initialCharacter: character, initialViewportSource: source, parserProjectionResolver: resolver },
    })
    // The rows Chat registers in the app, which a stored change of what rows read re-renders.
    const rows = [-1, ...messages.keys()].map((index) => registerDisplayRow(() => index))
    const close = async () => {
        if (mounted) await unmount(mounted)
        mounted = null
    }
    cleanups.push(() => {
        for (const row of rows) row.dispose()
        source.dispose()
        target.remove()
    }, close)
    const shown = () => Object.fromEntries(
        [...target.querySelectorAll<HTMLElement>('[data-lua-body]')].map((node) => [node.dataset.index, node.textContent?.trim()]),
    )
    return { shown, close }
}

const everyRow = (count: number, label: string) => ({
    '-1': `first greeting [${label}]`,
    ...Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index), `message ${index} [${label}]`])),
})

test('a reader waits until the shown rows re-render after a stored change of what they read', async () => {
    const { shown } = openConversation(3)
    await vi.waitFor(() => expect(shown()).toEqual(everyRow(3, 'before')), { timeout: 10_000 })
    expect(await waitForDisplayRendersIdle({ timeoutMs: 5_000 })).toBe(true)

    view.delayMs = 30
    view.label = 'after'
    // What a stored change of settings or the open character asks for.
    requestScriptDisplayRefresh({ data: true })
    expect(await waitForDisplayRendersIdle({ timeoutMs: 5_000 })).toBe(true)
    expect(shown()).toEqual(everyRow(3, 'after'))
    // Nothing keeps counting once the rows show it.
    expect(await waitForDisplayRendersIdle({ timeoutMs: 1_000 })).toBe(true)
}, 30_000)

test('a reader is not held by rows closed while their re-render is queued', async () => {
    const { shown, close } = openConversation(3)
    await vi.waitFor(() => expect(shown()).toEqual(everyRow(3, 'before')), { timeout: 10_000 })

    view.delayMs = 30
    view.label = 'after'
    requestScriptDisplayRefresh({ data: true })
    const idle = waitForDisplayRendersIdle({ timeoutMs: 2_000 })
    await wait(5)
    await close()
    expect(await idle).toBe(true)
}, 30_000)
