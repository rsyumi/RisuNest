import { expect, it, vi } from 'vitest'
import type { Chat, Database } from '../../storage/database.svelte'
import { ActiveConversationSession } from '../../storage/activeConversationSession'

const live = vi.hoisted(() => ({
    database: {} as Database,
    session: null as ActiveConversationSession | null,
}))

vi.mock('../../storage/database.svelte', () => ({
    getDatabase: () => live.database,
    getCurrentChat: () => live.database.characters[0].chats[0],
}))
vi.mock('../../storage/persistentDataRuntime.svelte', async (importOriginal) => ({
    ...await importOriginal<typeof import('../../storage/persistentDataRuntime.svelte')>(),
    peekActiveConversationSession: () => live.session,
}))
vi.mock('../../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { get db() { return live.database } },
        selIdState: { selId: 0 },
        selectedCharID: writable(0),
        ReloadChatPointer: writable({}),
        ScriptDisplayRefreshPointer: writable(0),
    }
})
vi.mock('../memory/hypamemory', () => ({
    HypaProcesser: class {
        texts: string[] = []
        async embedDocuments(texts: string[]) { return texts.map(() => [1]) }
        async addText(texts: string[]) { this.texts.push(...texts) }
        async similaritySearch(query: string) { return this.texts.filter(text => text.includes(query)) }
    },
}))

import { GraphMemClient } from './graphmem'

const existingMemory = { name: 'existing', summary: 'preserved summary', connections: ['related'] }
it.each([undefined, 'null', '{}', '1', '[]', JSON.stringify([existingMemory])])('appends memory while preserving valid existing entries for %s', async (stored) => {
    const conversation = {
        id: 'conversation',
        message: [],
        scriptstate: stored === undefined ? {} : { $graphmem_graph: stored },
    } as unknown as Chat
    live.database = {
        characters: [{ chaId: 'character', chatPage: 0, chats: [conversation], defaultVariables: '' }],
        templateDefaultVariables: '',
    } as unknown as Database
    const session = new ActiveConversationSession({
        characterId: 'character',
        conversationId: 'conversation',
        conversation,
        storeRevision: 0,
    })
    live.session = session

    await expect(new GraphMemClient().callTool('writeMemory', { name: 'place', summary: 'synthetic' }))
        .resolves.toEqual([{ type: 'text', text: 'Memory entry "place" written successfully.' }])

    expect(session.version).toBe(1)
    expect(JSON.parse(session.readChatVariable('graphmem_graph') as string)).toEqual([
        ...(stored === JSON.stringify([existingMemory]) ? [existingMemory] : []),
        { name: 'place', summary: 'synthetic', connections: [] },
    ])
})

it('reads the entries that match a query and the entries they connect to', async () => {
    const harbor = { name: 'old harbor', summary: 'closed at night', connections: ['lighthouse'] }
    const lighthouse = { name: 'lighthouse', summary: 'has a broken lamp', connections: [] as string[] }
    const market = { name: 'market', summary: 'opens at dawn', connections: [] as string[] }
    const conversation = {
        id: 'conversation', message: [],
        scriptstate: { $graphmem_graph: JSON.stringify([harbor, lighthouse, market]) },
    } as unknown as Chat
    live.database = {
        characters: [{ chaId: 'character', chatPage: 0, chats: [conversation], defaultVariables: '' }],
        templateDefaultVariables: '',
    } as unknown as Database
    live.session = new ActiveConversationSession({
        characterId: 'character', conversationId: 'conversation', conversation, storeRevision: 0,
    })

    const [content] = await new GraphMemClient().callTool('readMemory', { query: ['harbor'] })

    expect(JSON.parse((content as { text: string }).text)).toEqual([
        { queryTerm: 'harbor', entries: [harbor, lighthouse] },
    ])
})
