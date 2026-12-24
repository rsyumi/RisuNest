// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer } from 'src/ts/model/types'

const mocks = vi.hoisted(() => ({
    db: {
        aiModel: 'pluginmodel:::TestProvider',
        subModel: 'pluginmodel:::TestProvider',
        fallbackModels: {},
        requestRetrys: 2,
        maxResponse: 300,
        temperature: 80,
        useStreaming: false,
        genTime: 1,
    },
    provider: vi.fn(),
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
    requestOpenAI: vi.fn(),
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
        format: LLMFormat.Plugin,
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

import { requestChatData } from '../request'

function request() {
    return requestChatData({
        formated: [{ role: 'user', content: 'hello' }],
        bias: {},
        tools: [],
    }, 'model')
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

    it.each([
        ['text', (text: string) => text],
        ['bytes', (text: string) => new TextEncoder().encode(text)],
    ])('is called once and shows the error streamed as %s', async (_name, chunk) => {
        mocks.provider.mockImplementation(async () => ({
            success: false,
            content: new ReadableStream({
                start(control) {
                    control.enqueue(chunk('invalid '))
                    control.enqueue(chunk('request'))
                    control.close()
                },
            }),
            noRetry: true,
        }))

        const res = await request()

        expect(mocks.provider).toHaveBeenCalledTimes(1)
        expect(res).toMatchObject({ type: 'fail', result: 'invalid request' })
    })

    it('is retried up to requestRetrys when a failed result does not set noRetry', async () => {
        mocks.provider.mockResolvedValue({ success: false, content: 'temporary error' })

        const res = await request()

        expect(mocks.provider).toHaveBeenCalledTimes(mocks.db.requestRetrys + 1)
        expect(res).toMatchObject({ type: 'fail', result: 'temporary error' })
    })
})
