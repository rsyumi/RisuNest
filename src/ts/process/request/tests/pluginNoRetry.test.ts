// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer } from 'src/ts/model/types'

const mocks = vi.hoisted(() => ({
    db: {
        aiModel: 'pluginmodel:::TestProvider',
        subModel: 'pluginmodel:::TestProvider',
        fallbackModels: {} as Record<string, string[]>,
        banCharacterset: [] as string[],
        requestRetrys: 2,
        maxResponse: 300,
        temperature: 80,
        useStreaming: false,
        genTime: 1,
    },
    provider: vi.fn(),
    openAI: vi.fn(),
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
    getCurrentCharacter: () => ({ type: 'character', chaId: 'character' }),
    getCurrentChat: () => ({ id: 'chat' }),
}))
vi.mock('src/ts/globalApi.svelte', () => ({ fetchNative: vi.fn(), globalFetch: vi.fn() }))
vi.mock('src/ts/tokenizer', () => ({ tokenizeNum: vi.fn() }))
vi.mock('src/ts/util', () => ({ sleep: vi.fn() }))
vi.mock('src/ts/process/mcp/mcp', () => ({ getTools: vi.fn() }))
vi.mock('src/ts/process/models/nai', () => ({ NovelAIBadWordIds: [], stringlizeNAIChat: vi.fn() }))
vi.mock('src/ts/process/prompt', () => ({ OobaParams: {} }))
vi.mock('src/ts/process/stringlize', () => ({
    getStopStrings: vi.fn(),
    stringlizeAINChat: vi.fn(),
    unstringlizeAIN: vi.fn(),
    unstringlizeChat: (text: string) => text,
}))
vi.mock('src/ts/process/templates/chatTemplate', () => ({ applyChatTemplate: vi.fn() }))
vi.mock('src/ts/process/transformers', () => ({ runTransformers: vi.fn() }))
vi.mock('src/ts/process/request/anthropic', () => ({ requestClaude: vi.fn() }))
vi.mock('src/ts/process/request/google', () => ({ requestGoogleCloudVertex: vi.fn() }))
vi.mock('src/ts/process/request/openAI/requests', () => ({
    requestOpenAI: mocks.openAI,
    requestOpenAILegacyInstruct: vi.fn(),
    requestOpenAIResponseAPI: vi.fn(),
}))

vi.mock('src/ts/plugins/plugins.svelte', () => ({
    pluginProcess: vi.fn(),
    pluginV2: {
        providers: new Map([['TestProvider', mocks.provider]]),
        replacerbeforeRequest: new Set(),
        replacerafterRequest: new Set(),
    },
}))

vi.mock('src/ts/model/modellist', async () => ({
    ...(await import('src/ts/model/types')),
    getModelInfo: (id: string) => ({
        id,
        name: 'TestProvider',
        internalID: id,
        provider: LLMProvider.AsIs,
        format: id.startsWith('pluginmodel:::') ? LLMFormat.Plugin : LLMFormat.OpenAICompatible,
        flags: [LLMFlags.hasFullSystemPrompt],
        parameters: [],
        tokenizer: LLMTokenizer.Unknown,
    }),
}))

vi.mock('src/ts/process/request/shared', () => ({
    applyParameters: (data: unknown) => data,
    applyAdditionalParameters: vi.fn(),
    getAdditionalParameters: vi.fn(),
}))

vi.mock('src/ts/process/triggers', () => ({ runTrigger: vi.fn() }))

vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule({
    risuEscape: (text: string) => text,
    risuUnescape: (text: string) => text,
}))

import { pluginV2 } from 'src/ts/plugins/plugins.svelte'
import { runTrigger } from 'src/ts/process/triggers'
import { language } from 'src/lang'
import { requestChatData } from '../request'

function request(signal?: AbortSignal) {
    return requestChatData({
        formated: [{ role: 'user', content: 'hello' }],
        bias: {},
        tools: [],
    }, 'model', signal)
}

describe('plugin provider failures', () => {
    beforeEach(() => {
        mocks.provider.mockReset()
    })

    it('is called once when a failed result sets noRetry', async () => {
        mocks.provider.mockResolvedValue({ success: false, content: 'invalid request', noRetry: true })

        const res = await request()

        expect(mocks.provider).toHaveBeenCalledTimes(1)
        expect(res).toMatchObject({ type: 'fail', result: 'invalid request' })
    })

    // Both halves of the emoji and of its bytes arrive in different chunks.
    const text = ['invalid \ud83d', '\ude00 request'], bytes = new TextEncoder().encode(text.join(''))
    it.each([
        ['text', text, false, 'invalid 😀 request'],
        ['bytes', [bytes.slice(0, 10), bytes.slice(10)], false, 'invalid 😀 request'],
        ['text that breaks off', ['invalid '], true, 'invalid '],
        ['nothing before it breaks off', [], true, 'Error: connection lost'],
    ])('is called once and shows the error streamed as %s', async (_name, chunks, breaks, shown) => {
        vi.spyOn(console, 'error').mockImplementation(() => undefined)
        mocks.provider.mockImplementation(async () => {
            const left = [...chunks]
            return {
                success: false,
                content: new ReadableStream({
                    pull(control) {
                        if (left.length) control.enqueue(left.shift())
                        else if (breaks) control.error(new Error('connection lost'))
                        else control.close()
                    },
                }),
                noRetry: true,
            }
        })

        const res = await request()

        expect(mocks.provider).toHaveBeenCalledTimes(1)
        expect(res).toMatchObject({ type: 'fail', result: shown })
    })

    it('stops reading an error that is still streamed when the user cancels', async () => {
        const abort = new AbortController(), cancel = vi.fn()
        mocks.provider.mockImplementation(async () => ({
            success: false,
            content: new ReadableStream({ start: (control) => control.enqueue('invalid '), cancel }),
        }))
        vi.spyOn(console, 'error').mockImplementation(() => undefined)

        const res = request(abort.signal)
        await vi.waitFor(() => expect(mocks.provider).toHaveBeenCalled())
        abort.abort()

        expect(await res).toEqual({ type: 'fail', result: 'Aborted' })
        expect(cancel).toHaveBeenCalled()
    })

    it('is retried up to requestRetrys when a failed result does not set noRetry', async () => {
        mocks.provider.mockResolvedValue({ success: false, content: 'temporary error' })

        const res = await request()

        expect(mocks.provider).toHaveBeenCalledTimes(mocks.db.requestRetrys + 1)
        expect(res).toMatchObject({ type: 'fail', result: 'temporary error' })
    })
})

describe('retries of a request', () => {
    const banned = { success: true, content: 'привет' }

    beforeEach(() => {
        mocks.provider.mockReset()
        mocks.openAI.mockReset()
        vi.mocked(runTrigger).mockReset()
        pluginV2.replacerbeforeRequest.clear()
        Object.assign(mocks.db, { requestRetrys: 2, fallbackModels: {}, banCharacterset: [] })
    })

    it.each(['plugin', 'trigger'])('send the prompt a %s edited once, not again on top of the last attempt', async (editor) => {
        const added = { role: 'system' as const, content: 'added' }
        if (editor === 'plugin') {
            pluginV2.replacerbeforeRequest.add(async (messages) => {
                messages[0].content += ' edited'
                return [...messages, added]
            })
        } else {
            vi.mocked(runTrigger).mockImplementation(async (_char, _mode, arg) => {
                const [first, ...rest] = JSON.parse(arg.displayData)
                return { displayData: JSON.stringify([{ ...first, content: `${first.content} edited` }, ...rest, added]) } as Awaited<ReturnType<typeof runTrigger>>
            })
        }
        mocks.provider.mockResolvedValue({ success: false, content: 'temporary error' })

        await request()

        const sent = mocks.provider.mock.calls.map(([arg]) => arg.prompt_chat)
        expect(sent).toEqual(Array(3).fill([{ role: 'user', content: 'hello edited' }, added]))
    })

    it.each([0, 2])('stop after requestRetrys (%i) when every reply has a banned character', async (requestRetrys) => {
        Object.assign(mocks.db, { requestRetrys, banCharacterset: ['Cyrl'] })
        const abort = new AbortController()
        mocks.provider.mockImplementation(async () => {
            if (mocks.provider.mock.calls.length > 10) abort.abort()
            return banned
        })

        const systemLanguage = vi.spyOn(navigator, 'language', 'get').mockReturnValue('ko-KR')

        const res = await request(abort.signal).finally(() => systemLanguage.mockRestore())

        expect(mocks.provider).toHaveBeenCalledTimes(requestRetrys + 1)
        expect(res).toMatchObject({ type: 'fail', result: language.bannedCharacterset('Cyrillic') })
    })

    it('move on to the next fallback model when a model keeps replying with a banned character', async () => {
        Object.assign(mocks.db, { requestRetrys: 1, banCharacterset: ['Cyrl'], fallbackModels: { model: ['first', 'second'] } })
        const abort = new AbortController(), models: string[] = []
        mocks.openAI.mockImplementation(async ({ aiModel }: { aiModel: string }) => {
            models.push(aiModel)
            if (models.length > 10) abort.abort()
            return { type: 'success', result: aiModel === 'second' ? 'hello' : 'привет' }
        })

        const res = await request(abort.signal)

        expect(models).toEqual(['first', 'first', 'second'])
        expect(res).toMatchObject({ type: 'success', result: 'hello', model: 'second' })
    })
})
