// @vitest-environment happy-dom

import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest'
import { flushSync, mount, tick, unmount } from 'svelte'
import { get } from 'svelte/store'
import { waitForDisplayRendersIdle } from 'src/ts/process/displayRenderActivity'
import { hiddenImageDataUri, hiddenImageSrc } from 'src/ts/parser/hideImages'
import type { TrimMarkdownRenderContext } from 'src/ts/parser/parser.svelte'

const f = vi.hoisted(() => ({
    fetch: vi.fn(),
    parse: vi.fn(async (value: string) => value),
    trim: vi.fn((value: string, _context?: TrimMarkdownRenderContext) => value),
}))

vi.mock('../../ts/globalApi.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../ts/globalApi.svelte')>(),
    globalFetch: f.fetch,
}))
vi.mock('localforage', async () => (await import('src/ts/plugins/localforage.testSupport')).localforageModule(new Map()))
vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule({
    ParseMarkdown: f.parse,
    addMetadataToElement: (value: string) => value,
    postTranslationParse: (value: string) => value,
    trimMarkdown: f.trim,
    getDistance: () => 0,
}))

let doingChat: typeof import('src/ts/process/generationState').doingChat
let DBState: typeof import('src/ts/stores.svelte').DBState
let alertStore: typeof import('src/ts/stores.svelte').alertStore
let ChatBody: typeof import('./ChatBody.svelte').default

beforeAll(async () => {
    // Vite evaluates cyclic imports asynchronously. Flush root effects only once
    // the graph is initialized, as in the synchronously bundled application.
    vi.useFakeTimers({ toFake: ['queueMicrotask'] })
    ;({ doingChat } = await import('src/ts/process/generationState'))
    // Loaded before ChatBody so the translator binds the mocked fetch.
    await import('src/ts/translator/translator')
    ;({ DBState, alertStore } = await import('src/ts/stores.svelte'))
    ;({ default: ChatBody } = await import('./ChatBody.svelte'))
    vi.runAllTicks()
    vi.useRealTimers()
})

function liveDatabase() {
    const character = {
        type: 'character', name: 'Live Character', chaId: 'live-character', chatPage: 0,
        chats: [{ message: [], note: '', name: '', localLore: [] }], customscript: [],
    }
    return {
        characters: [character], presetRegex: [], modules: [], enabledModules: [], aiModel: 'gpt',
        translator: 'ko', translatorInputLanguage: 'en', translatorType: 'deepl',
        deeplOptions: { freeApi: true, key: 'synthetic' },
        autoTranslate: true, autoTranslateCachedOnly: false, translateBeforeHTMLFormatting: false,
        legacyTranslation: false, showTranslationLoading: false, newImageHandlingBeta: false,
    }
}

function liveProjection(database: ReturnType<typeof liveDatabase>) {
    const character = database.characters[0]
    return {
        kind: 'bounded' as const,
        characterId: character.chaId, conversationId: 'live-conversation', revision: 1,
        totalMessages: 1, chatID: 0, projectedChatID: 0, historyOffset: 0, messages: [],
        context: {
            presetRegex: [], moduleRegexScripts: [], moduleAssets: [], dynamicAssets: false, dynamicAssetsEditDisplay: false,
            parserContext: {
                database, character, userName: 'User', personaPrompt: '', modules: [], moduleLorebooks: [],
                selectedCharID: 0, chatVariables: {}, globalChatVariables: {}, currentTime: 1, historyOffset: 0,
            },
        },
    }
}

describe('live row translation around a generation', () => {
    let mounted: ReturnType<typeof mount> | undefined
    let target: HTMLDivElement

    beforeEach(() => {
        f.fetch.mockReset().mockImplementation(async (_url: string, init: { body: { text: string[] } }) => (
            { ok: true, data: { translations: [{ text: `KO(${init.body.text[0]})` }] } }
        ))
        f.parse.mockReset().mockImplementation(async (value: string) => value)
        f.trim.mockReset().mockImplementation((value: string) => value)
        target = document.createElement('div')
        document.body.append(target)
    })

    afterEach(async () => {
        if (mounted) await unmount(mounted)
        mounted = undefined
        doingChat.set(false)
        alertStore.set({ type: 'none', msg: '' })
        vi.unstubAllGlobals()
        document.body.replaceChildren()
        // A body that is gone holds no reader of the screen.
        expect(await waitForDisplayRendersIdle({ timeoutMs: 1_000 })).toBe(true)
    })

    function mountLiveRow(message: string, settings: Partial<ReturnType<typeof liveDatabase>> = {}) {
        const database = { ...liveDatabase(), ...settings }
        DBState.db = database as unknown as typeof DBState.db
        const props = $state({
            msgDisplay: message,
            renderRevision: 0,
            translated: false,
            idx: 0,
            role: 'char',
            character: database.characters[0] as never,
            translating: false,
            retranslate: false,
            modelShortName: '',
            isStreaming: false,
            parserProjection: liveProjection(database) as never,
        })
        mounted = mount(ChatBody, { target, props })
        return props
    }

    test('translates a streamed reply once, after the generation ends', async () => {
        doingChat.set(true)
        const row = mountLiveRow('A')
        await vi.waitFor(() => expect(target.textContent).toBe('A'))
        for (const snapshot of ['A reply', 'A reply that streams']) {
            row.msgDisplay = snapshot
            await vi.waitFor(() => expect(target.textContent).toBe(snapshot))
        }
        expect(f.fetch).not.toHaveBeenCalled()

        doingChat.set(false)
        await vi.waitFor(() => expect(target.textContent).toBe('KO(A reply that streams)'))
        expect(f.fetch).toHaveBeenCalledOnce()
    })

    test('translates a row once, after its stream ends, although the end changes its text again', async () => {
        const row = mountLiveRow('A')
        row.isStreaming = true
        await vi.waitFor(() => expect(target.textContent).toBe('A'))
        for (const snapshot of ['A reply', 'A reply that streams']) {
            row.msgDisplay = snapshot
            await vi.waitFor(() => expect(target.textContent).toBe(snapshot))
        }
        expect(f.fetch).not.toHaveBeenCalled()

        row.isStreaming = false
        await tick()
        row.msgDisplay = 'A reply that streamed'
        await vi.waitFor(() => expect(target.textContent).toBe('KO(A reply that streamed)'))
        expect(f.fetch).toHaveBeenCalledOnce()
    })

    test('keeps a streamed reply as the user set it during the stream', async () => {
        const row = mountLiveRow('A reply')
        row.isStreaming = true
        await vi.waitFor(() => expect(target.textContent).toBe('A reply'))
        row.translated = true
        flushSync()
        row.translated = false
        flushSync()

        row.isStreaming = false
        row.msgDisplay = 'A reply that streamed'
        await vi.waitFor(() => expect(target.textContent).toBe('A reply that streamed'))
        expect(await waitForDisplayRendersIdle({ timeoutMs: 1_000 })).toBe(true)
        expect(row.translated).toBe(false)
        expect(f.fetch).not.toHaveBeenCalled()
    })

    test('translates a row whose text changes before its first parse applies the automatic translation', async () => {
        const row = mountLiveRow('A reply')
        flushSync()
        // The first parse makes its choice after one task and applies it a few milliseconds later.
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(row.translated).toBe(false)
        row.msgDisplay = 'A reply that changed'
        flushSync()
        await vi.waitFor(() => expect(target.textContent).toBe('KO(A reply that changed)'))
        expect(f.fetch).toHaveBeenCalledOnce()
    })

    test('holds a reader of the screen until the row shows its translation', async () => {
        mountLiveRow('reply shown translated')
        expect(await waitForDisplayRendersIdle({ timeoutMs: 5_000 })).toBe(true)
        expect(target.textContent).toBe('KO(reply shown translated)')
    })

    test('keeps a translated row as it is when a generation it did not render in ends', async () => {
        mountLiveRow('reply before a generation')
        await vi.waitFor(() => expect(target.textContent).toBe('KO(reply before a generation)'))
        const parses = f.parse.mock.calls.length

        doingChat.set(true)
        doingChat.set(false)
        // A parse starts on the next flush and reaches the parser after one task.
        await tick()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(target.textContent).toBe('KO(reply before a generation)')
        expect(f.parse).toHaveBeenCalledTimes(parses)
        expect(f.fetch).toHaveBeenCalledOnce()
    })

    test('shows a row untranslated when its translation request fails', async () => {
        const translationRequests = vi.fn(async (_url: string | URL) => { throw new TypeError('Load failed') })
        vi.stubGlobal('fetch', translationRequests)
        f.parse.mockImplementation(async (value: string) => `rendered ${value}`)
        mountLiveRow('reply the translator cannot reach', { translatorType: 'google' })

        await vi.waitFor(() => expect(target.textContent).toBe('rendered reply the translator cannot reach'))
        expect(get(alertStore)).toMatchObject({ type: 'error', msg: 'Error while parsing chat message: Load failed' })
        // The translator may ask another endpoint, but the row never sends a request again.
        const urls = translationRequests.mock.calls.map(([url]) => String(url))
        expect(urls).not.toHaveLength(0)
        expect(new Set(urls).size).toBe(urls.length)
    })

    test('follows the color scheme with its hidden images only', async () => {
        f.trim.mockImplementation((value, context) => value.replace(hiddenImageSrc, hiddenImageDataUri(context?.hiddenImageColors)))
        mountLiveRow(`<img src="${hiddenImageSrc}">`, { autoTranslate: false })
        const settings = DBState.db as unknown as { hideAllImages: boolean, colorScheme: { darkbg: string } }
        const recolor = async (darkbg: string) => {
            settings.colorScheme = { darkbg }
            await tick()
            expect(await waitForDisplayRendersIdle({ timeoutMs: 5_000 })).toBe(true)
        }
        const shown = () => target.querySelector('img')!.getAttribute('src')
        await recolor('#111111')
        const parses = f.parse.mock.calls.length
        await recolor('#222222')
        expect(f.parse).toHaveBeenCalledTimes(parses)

        settings.hideAllImages = true
        await recolor('#333333')
        expect(shown()).toBe(hiddenImageDataUri({ darkbg: '#333333' }))
        await recolor('#444444')
        expect(shown()).toBe(hiddenImageDataUri({ darkbg: '#444444' }))
    })
})
