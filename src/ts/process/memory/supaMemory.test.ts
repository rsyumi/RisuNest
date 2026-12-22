import { expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
    db: { maxSupaChunkSize: 1200, supaModelType: 'subModel', supaMemoryPrompt: '' },
    requestChatData: vi.fn(async () => ({ type: 'success' as const, result: 'summary' })),
}))
vi.mock('../../storage/database.svelte', () => ({ getDatabase: () => mocks.db }))
vi.mock('../../tokenizer', () => ({ tokenize: async (text: string) => text.length }))
vi.mock('../request/request', () => ({ requestChatData: mocks.requestChatData }))
vi.mock('./hypamemory', () => ({ HypaProcesser: class {} }))
vi.mock('src/ts/globalApi.svelte', () => ({ globalFetch: vi.fn() }))
vi.mock('../transformers', () => ({ runSummarizer: vi.fn() }))
vi.mock('src/ts/parser/chatML', () => ({ parseChatML: () => null }))
vi.mock('src/ts/util', () => ({ getUserName: () => 'User' }))

import type { character } from '../../storage/database.svelte'
import type { OpenAIChat } from '../index.svelte'
import type { ChatTokenizer } from '../../tokenizer'
import { supaMemory } from './supaMemory'

it('reports a system message that is too long to summarize instead of retrying it forever', async () => {
    const chats: OpenAIChat[] = [
        { role: 'system', content: 'x'.repeat(1500), memo: 'note' },
        { role: 'user', content: 'x'.repeat(2000), memo: 'user' },
    ]
    let counted = 0
    const tokenizer = {
        async tokenizeChat(chat: OpenAIChat) {
            if (++counted > 100) throw new Error('retried forever')
            return chat.content.length
        },
    } as ChatTokenizer

    const result = await supaMemory(chats, 3500, 3000, { message: [] } as never, { name: 'Mina' } as character, tokenizer)

    expect(result.error).toBe('Not Enough Tokens to summarize in SupaMemory')
})
