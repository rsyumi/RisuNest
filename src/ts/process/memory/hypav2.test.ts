import { beforeEach, expect, it, vi } from 'vitest'

const requests = vi.hoisted(() => [] as string[])

vi.mock('src/ts/parser/parser.svelte', async () => (await import('src/ts/parser/parser.testSupport')).parserStubModule())
vi.mock('../transformers', () => ({
    runEmbedding: vi.fn(async (texts: string[]) => texts.map(() => new Float32Array([1, 0]))),
}))
vi.mock('../modules', async () =>
    (await import('../tests/sendChatTestHarness')).modulesModule())
vi.mock('../request/request', () => ({
    requestChatData: vi.fn(async ({ formated }: { formated: { content: string }[] }) => {
        requests.push(formated.map((message) => message.content).join('\n'))
        return { type: 'success', result: `Summary ${requests.length}` }
    }),
}))

import type { OpenAIChat } from '../index.svelte'
import { setDatabaseLite, type Chat, type character } from 'src/ts/storage/database.svelte'
import { hypaMemoryV2 } from './hypav2'

const tokenizer = {
    tokenizeChat: async (chat: { content: string }) => chat.content.length,
} as Parameters<typeof hypaMemoryV2>[5]

beforeEach(() => {
    requests.length = 0
    vi.spyOn(console, 'log').mockImplementation(() => undefined)
    setDatabaseLite({
        maxResponse: 0,
        hypaAllocatedTokens: 0,
        hypaChunkSize: 250,
        hypaModel: 'MiniLM',
        supaModelType: 'subModel',
        supaMemoryPrompt: '',
    } as never)
})

it('keeps a stored summary that covers the greeting', async () => {
    const owner = { type: 'character', chaId: 'owner', name: 'Owner' } as character
    const chats: OpenAIChat[] = Array.from({ length: 10 }, (_, index) => ({
        role: index % 2 ? 'user' : 'assistant',
        content: String(index).repeat(100),
        // The greeting follows the new chat marker. It is not a stored message, so it has no ID.
        memo: index === 0 ? 'NewChat' : index === 1 ? undefined : `m${index}`,
    }))
    const run = (hypaV2Data?: Chat['hypaV2Data']) => hypaMemoryV2(
        structuredClone(chats), 1000, 800,
        { id: 'chat', message: [], hypaV2Data } as unknown as Chat, owner, tokenizer,
    )

    const first = await run()
    expect(first.error).toBeUndefined()
    expect(first.memory!.mainChunks.map((chunk) => chunk.text)).toEqual(['Summary 1'])
    expect(requests).toHaveLength(1)

    const reopened = await run(JSON.parse(JSON.stringify(first.memory)))
    expect(reopened.memory!.mainChunks.map((chunk) => chunk.text)).toEqual(['Summary 1'])
    expect(requests).toHaveLength(1)
})
