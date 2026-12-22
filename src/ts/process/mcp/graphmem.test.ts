import { expect, it, vi } from 'vitest'
import type { Chat, Database } from '../../storage/database.svelte'
import { ActiveConversationSession } from '../../storage/activeConversationSession'

const live = vi.hoisted(() => ({
    database: {} as Database,
    session: null as ActiveConversationSession | null,
    embedded: [] as string[],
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
        async addText(texts: string[]) { this.texts.push(...texts); live.embedded.push(...texts) }
        async similaritySearch(query: string) {
            live.embedded.push(query)
            const shared = (text: string) => query.split(' ').filter(word => text.split(' ').includes(word)).length
            return this.texts.toSorted((a, b) => shared(b) - shared(a))
        }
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

it.each([
    [1, ['old harbor', 'harbor master', 'harbor gate']],
    [2, ['old harbor', 'harbor master', 'harbor gate', 'lighthouse', 'lighthouse', 'red lamp', 'red door', 'red boat']],
    [3, ['old harbor', 'harbor master', 'harbor gate', 'lighthouse', 'lighthouse', 'red lamp', 'red door', 'red boat', 'keeper']],
])('reads the closest entries and those they connect to down to depth %i', async (search_depth, expected) => {
    const entry = (name: string, connections: string[] = [], summary = 'synthetic') => ({ name, summary, connections })
    const graph = [
        ...Array.from({ length: 30 }, (_, i) => entry(`market ${i}`, ['old harbor'])),
        entry('old harbor', ['lighthouse', 'red']), entry('harbor master', ['lighthouse']), entry('harbor gate', ['old harbor']),
        entry('harbor fourth'),
        entry('lighthouse', ['keeper'], 'has a broken lamp'), entry('keeper', ['old harbor']), entry('red lamp'), entry('red door'), entry('red boat'),
        entry('lighthouse', [], 'the lamp is repaired'),
    ]
    live.embedded = []
    const conversation = {
        id: 'conversation', message: [],
        scriptstate: { $graphmem_graph: JSON.stringify(graph) },
    } as unknown as Chat
    live.database = {
        characters: [{ chaId: 'character', chatPage: 0, chats: [conversation], defaultVariables: '' }],
        templateDefaultVariables: '',
    } as unknown as Database
    live.session = new ActiveConversationSession({
        characterId: 'character', conversationId: 'conversation', conversation, storeRevision: 0,
    })

    const [content] = await new GraphMemClient().callTool('readMemory', { query: ['harbor', 'harbor'], search_depth })

    const results: { queryTerm: string, entries: typeof graph }[] = JSON.parse((content as { text: string }).text)
    expect(results.map(result => result.entries.map(({ name }) => name))).toEqual([expected, expected])
    expect(results[0].entries.filter(({ name }) => name === 'lighthouse').map(({ summary }) => summary))
        .toEqual(search_depth > 1 ? ['has a broken lamp', 'the lamp is repaired'] : [])
    // Every embedded text is paid for.
    expect(live.embedded).toHaveLength(new Set(live.embedded).size)
})

it('keeps the closest entries of a term whose connections reach far', async () => {
    const graph = [
        ...Array.from({ length: 60 }, (_, i) => ({ name: `ship ${i}`, summary: 'synthetic', connections: [] })),
        { name: 'harbor', summary: 'synthetic', connections: Array.from({ length: 60 }, (_, i) => `ship ${i}`) },
    ]
    const conversation = {
        id: 'conversation', message: [],
        scriptstate: { $graphmem_graph: JSON.stringify(graph) },
    } as unknown as Chat
    live.database = {
        characters: [{ chaId: 'character', chatPage: 0, chats: [conversation], defaultVariables: '' }],
        templateDefaultVariables: '',
    } as unknown as Database
    live.session = new ActiveConversationSession({
        characterId: 'character', conversationId: 'conversation', conversation, storeRevision: 0,
    })

    const [content] = await new GraphMemClient().callTool('readMemory', { query: ['harbor'] })

    const [{ entries }]: { entries: typeof graph }[] = JSON.parse((content as { text: string }).text)
    expect(entries).toHaveLength(30)
    expect(entries.slice(0, 3).map(({ name }) => name)).toEqual(['harbor', 'ship 0', 'ship 1'])
})
