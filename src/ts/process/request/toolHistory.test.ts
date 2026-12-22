import { beforeEach, expect, it, vi } from 'vitest'
import { LLMFormat } from 'src/ts/model/types'
import { decodeToolCall } from '../mcp/mcp'
import { requestClaude } from './anthropic'
import { requestGoogleCloudVertex } from './google'

vi.mock('src/ts/globalApi.svelte', () => ({ addFetchLog: vi.fn(), fetchNative: vi.fn(), globalFetch: vi.fn(), textifyReadableStream: vi.fn() }))
vi.mock('src/ts/model/modellist', async () => ({ ...(await import('src/ts/model/types')) }))
vi.mock('src/ts/observer.svelte', () => ({ registerClaudeObserver: vi.fn() }))
vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => ({ additionalParams: [], customModels: [], google: {} }),
    setDatabase: vi.fn(),
}))
vi.mock('src/ts/stores.svelte', () => ({ bodyIntercepterStore: [] }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }))
vi.mock('src/ts/util', () => ({
    base64url: vi.fn(),
    simplifySchema: vi.fn(),
    sleep: vi.fn(),
    async replaceAsync(text: string, pattern: RegExp, replacer: (match: string, inner: string) => Promise<string>) {
        for (const [match, inner] of text.matchAll(pattern)) text = text.replace(match, await replacer(match, inner))
        return text
    },
}))
vi.mock('../files/inlays', () => ({ newInlayMetadata: () => ({}), saveInlayedSignature: vi.fn(), setInlayAsset: vi.fn(), writeInlayImage: vi.fn() }))
vi.mock('../templates/jsonSchema', () => ({ extractJSON: vi.fn(), getGeneralJSONSchema: vi.fn() }))
vi.mock('../mcp/mcp', () => ({ callTool: vi.fn(), decodeToolCall: vi.fn(), encodeToolCall: vi.fn() }))

const request = (format: LLMFormat) => ({
    formated: [
        { role: 'user', content: 'Find it.' },
        { role: 'assistant', content: '<tool_call>call-1\uf100lookup</tool_call>\n\nFound it.' },
        { role: 'user', content: 'Again.' },
    ],
    bias: {},
    aiModel: 'synthetic',
    key: 'synthetic-key',
    maxTokens: 16,
    mode: 'model',
    previewBody: true,
    useStreaming: false,
    tools: [{ name: 'lookup', description: '', inputSchema: {} }],
    modelInfo: { id: 'synthetic', format, flags: [], parameters: [], internalID: 'synthetic-model' },
}) as never

beforeEach(() => { vi.spyOn(console, 'log').mockImplementation(() => undefined) })

const sentToClaude = (body: any) => body.messages.flatMap((message: any) => message.content).find((part: any) => part.type === 'tool_use').input
const sentToGoogle = (body: any) => body.contents.flatMap((content: any) => content.parts).find((part: any) => part.functionCall).functionCall.args

// OpenAI models store the arguments of a call as JSON text, Claude and Gemini as an object.
it.each([
    ['Claude', () => requestClaude(request(LLMFormat.Anthropic)), sentToClaude],
    ['Gemini', () => requestGoogleCloudVertex(request(LLMFormat.GoogleCloud)), sentToGoogle],
])('sends %s the arguments of an earlier call as an object', async (_name, send, read) => {
    for (const arg of ['{"query":"old"}', { query: 'old' }]) {
        vi.mocked(decodeToolCall).mockResolvedValue({
            call: { id: 'call-1', name: 'lookup', arg },
            response: [{ type: 'text', text: 'Old fact.' }],
        })
        const response = await send()

        expect(read(JSON.parse(response.result as string).body)).toEqual({ query: 'old' })
    }
})
