import { beforeEach, describe, expect, it, vi } from 'vitest'

import { LLMFormat } from 'src/ts/model/types'
import { callTool } from '../mcp/mcp'
import { requestGoogleCloudVertex } from './google'

const mocks = vi.hoisted(() => ({
    db: { additionalParams: [], customModels: [], google: {}, requestRetrys: 0 },
    fetchNative: vi.fn(),
    saveInlayedSignature: vi.fn(),
    bodyIntercepterStore: [] as { callback: (body: any, type: string) => void }[],
    v4: vi.fn(),
}))

vi.mock('src/ts/globalApi.svelte', () => ({
    addFetchLog: vi.fn(),
    fetchNative: mocks.fetchNative,
    textifyReadableStream: vi.fn(),
}))

vi.mock('src/ts/model/modellist', async () => ({
    ...(await import('src/ts/model/types')),
}))

vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
    setDatabase: vi.fn(),
}))

vi.mock('src/ts/util', () => ({
    base64url: (data: string) => data,
    simplifySchema: (schema: unknown) => schema,
}))

vi.mock('../files/inlays', () => ({
    newInlayMetadata: () => ({}),
    saveInlayedSignature: mocks.saveInlayedSignature,
    setInlayAsset: vi.fn(),
    writeInlayImage: vi.fn(),
}))

vi.mock('../templates/jsonSchema', () => ({
    extractJSON: (data: string) => data,
    getGeneralJSONSchema: () => ({}),
}))

vi.mock('../mcp/mcp', () => ({
    callTool: vi.fn(),
    decodeToolCall: vi.fn(),
    encodeToolCall: vi.fn(),
}))

vi.mock('src/ts/alert', () => ({
    alertError: vi.fn(),
}))

vi.mock('src/ts/stores.svelte', () => ({
    bodyIntercepterStore: mocks.bodyIntercepterStore,
}))

vi.mock('uuid', () => ({
    v4: mocks.v4,
}))

const eventStream = (events: string[]) => new Response(new ReadableStream<Uint8Array>({
    start(controller) {
        const encoder = new TextEncoder()
        for(const event of events){
            controller.enqueue(encoder.encode(event))
        }
        controller.close()
    },
}))

async function streamChat(events: string[], overrides: Record<string, any> = {}) {
    mocks.fetchNative.mockResolvedValueOnce(eventStream(events))
    const response = await requestGoogleCloudVertex({
        formated: [{ role: 'user', content: 'synthetic' }],
        bias: {},
        aiModel: 'gemini-test',
        key: 'synthetic-key',
        maxTokens: 16,
        mode: 'model',
        useStreaming: true,
        modelInfo: {
            id: 'gemini-test',
            internalID: 'gemini-test',
            format: LLMFormat.GoogleCloud,
            flags: [],
            parameters: [],
        },
        ...overrides,
    } as any)
    expect(response.type).toBe('streaming')
    const reader = (response.result as ReadableStream<Record<string, string>>).getReader()
    const texts: string[] = []
    while(true){
        const { done, value } = await reader.read()
        if(done){
            return texts
        }
        texts.push(value['0'])
    }
}

describe('Google/Gemini stream parser', () => {
    beforeEach(() => {
        mocks.fetchNative.mockReset()
        mocks.saveInlayedSignature.mockReset()
        mocks.v4.mockReset()
        mocks.bodyIntercepterStore.length = 0
        vi.mocked(callTool).mockReset()
        vi.spyOn(console, 'log').mockImplementation(() => undefined)
    })

    it('keeps only unfinished event text buffered and parses each completed SSE event once', async () => {
        const parseSpy = vi.spyOn(JSON, 'parse')

        try{
            const texts = await streamChat([
                'data: {"candidates":[{"content":{"parts":[{"text":"Hel"}]}}]}\n\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"lo"}]}}]}\n\n',
                'data: {"candidates":[{"content":{"parts":[{"text":"!"}]}}]}\n\n',
                'data: [DONE]\n\n',
            ])

            expect(texts.at(-1)).toBe('Hello!')
            expect(parseSpy.mock.calls.filter(([text]) => String(text).includes('"candidates"'))).toHaveLength(3)
        }
        finally{
            parseSpy.mockRestore()
        }
    })

    it('joins multiple data lines in one SSE event', async () => {
        const texts = await streamChat([
            'data: {"candidates":\ndata: [{"content":{"parts":[{"text":"Hi"}]}}]}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":" there"}]}}]\ndata: }\n\n',
        ])

        expect(texts.at(-1)).toBe('Hi there')
    })

    it.each([
        ['a line in each chunk', '\n', /.*\n/g],
        ['lines split between chunks', '\n', /[^]{1,7}/g],
        ['CRLF lines split between chunks', '\r\n', /[^]{1,7}/g],
    ])('streams events separated by a single newline, with %s', async (_name, newline, chunk) => {
        const lines = ['ping', ...['Hel', 'lo', '!'].map((text) => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })), '[DONE]']
        const texts = await streamChat(lines.map((line) => `data: ${line}${newline}`).join('').match(chunk)!)

        expect([...new Set(texts)]).toEqual(['Hel', 'Hello', 'Hello!'])
    })

    it('parses split lines, stores each signature once and runs the call once', async () => {
        mocks.v4.mockReturnValueOnce('sig-text-id').mockReturnValueOnce('sig-fn-id')
        vi.mocked(callTool).mockResolvedValueOnce([{ type: 'text', text: 'tool result' }] as any)
        const signedCallEvent = 'data: {"candidates":[{"content":{"parts":[{"text":"Thinking","thought":true,"thoughtSignature":"sig-text"},{"functionCall":{"name":"lookup","args":{"q":"x"}},"thoughtSignature":"sig-fn"}]}}]}\n\n'
        // The answer after the tool ends without an event, which must not bring the call back.
        mocks.fetchNative.mockImplementation(async () => eventStream([]))

        const texts = await streamChat([
            signedCallEvent.slice(0, 72),
            signedCallEvent.slice(72),
            'data: {"candidates":[{"content":{"parts":[{"text":"Answer"}]}}]}\n\n',
        ], {
            saveSignatures: true,
            tools: [{ name: 'lookup', description: 'Lookup data', inputSchema: {} }],
        })

        expect(texts).toContain('<Thoughts>\n\nThinking\n\n</Thoughts>\n\n{{inlayeddata::sig-text-id}}{{inlayeddata::sig-fn-id}}Answer')
        expect(mocks.saveInlayedSignature).toHaveBeenCalledTimes(2)
        expect(callTool).toHaveBeenCalledTimes(1)
        expect(mocks.fetchNative).toHaveBeenCalledTimes(2)
        expect(JSON.parse(mocks.fetchNative.mock.calls[1][1].body).contents).toContainEqual({
            role: 'model',
            parts: [
                { text: '{{inlayeddata::sig-text-id}}{{inlayeddata::sig-fn-id}}Answer', thoughtSignature: 'sig-text' },
                { functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'sig-fn' },
            ],
        })
    })

    it('hands the usage and the model status of the whole stream to body interceptors', async () => {
        const seen: any[] = []
        mocks.bodyIntercepterStore.push({ callback: (body, type) => { seen.push({ type, body }) } })

        await streamChat([
            'data: {"candidates":[{"content":{"parts":[{"text":"Answer"}]}}],"usageMetadata":{"totalTokenCount":9},"modelStatus":{"status":"ok"}}\n\n',
            'data: {"candidates":[{"content":{"parts":[{"text":"."}]}}]}\n\n',
        ])

        expect(seen).toHaveLength(1)
        expect(seen[0]).toMatchObject({
            type: 'meta_gemini_stream',
            body: {
                '0': 'Answer.',
                __usageMetadata: JSON.stringify({ totalTokenCount: 9 }),
                __modelStatus: JSON.stringify({ status: 'ok' }),
            },
        })
    })
})
