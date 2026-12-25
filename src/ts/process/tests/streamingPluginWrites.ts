import { expect, vi } from 'vitest'
import type { Chat, Database, Message } from '../../storage/database.svelte'
import type { PersistentDataRuntime } from '../../storage/persistentDataRuntime'
import type { IndexedDbPersistentDataStore } from '../../storage/indexedDbPersistentDataStore'
import type { PluginDatabaseAccess } from '../../plugins/pluginDatabaseAccess'
import { DBState } from '../../stores.svelte'
import { beginGenerationEndRun, subscribeGenerationEnd, type GenerationEndRecord } from '../generationEnd'
import { reserveGeneration } from '../generationState'
import { sendChat } from '../index.svelte'
import { requestChatData } from '../request/request'
import { conversationPatchAccess } from '../../plugins/conversationPatchHost'

const target = { characterId: 'character-a', conversationId: 'chat-a' }
const partialText = 'streamed prefix'
export const finalText = 'streamed prefix and final chunk'

function gate() {
    let resolve!: () => void
    const promise = new Promise<void>(done => { resolve = done })
    return { resolve, promise }
}

interface OutputFixture {
    runtime: PersistentDataRuntime
    access: PluginDatabaseAccess
    connect(): Promise<IndexedDbPersistentDataStore>
    length: number
    windowed: boolean
}

export async function liveMessage(runtime: PersistentDataRuntime, index: number) {
    const session = runtime.getActiveConversationSession()
    if (session) return index < session.totalMessages ? session.readMessage(session.locate(index)) : undefined
    const source = runtime.getActiveConversationViewportSource()!
    await source.ensureRange({ startIndex: index, limit: 1, reason: 'viewport' })
    return source.snapshot().rowAt(index)?.message
}

export async function whileStreaming(
    fixture: Pick<OutputFixture, 'runtime' | 'length' | 'windowed'>,
    action: (stream: { reply: Message; signal: AbortSignal; cancel(): void; sending: Promise<boolean>; finishStream(): void; chunk(text: string): void }) => Promise<void>,
    beforeProviderResponse?: () => Promise<void>,
    expectedCompletion: boolean | RegExp = true,
) {
    const { runtime, length, windowed } = fixture
    let stream!: ReadableStreamDefaultController<Record<string, string>>
    let closed = false
    const body = new ReadableStream<Record<string, string>>({
        start(controller) { stream = controller },
        cancel() { closed = true },
    })
    vi.mocked(requestChatData).mockImplementationOnce(async () => {
        await beforeProviderResponse?.()
        return { type: 'streaming', result: body }
    })
    stream.enqueue({ response: partialText })
    const finishStream = () => {
        if (closed) return
        closed = true
        stream.enqueue({ response: finalText })
        stream.close()
    }
    const controller = new AbortController()
    const events: GenerationEndRecord[] = []
    const unsubscribe = subscribeGenerationEnd(event => events.push(event))
    const run = beginGenerationEndRun(target)
    const reservation = reserveGeneration(() => controller.abort())!
    expect(reservation).toBeTruthy()
    let rejection: unknown
    const sending = run.capture(() => sendChat({ historyLimit: windowed, signal: controller.signal }, reservation))
        .catch(error => {
            if (!(expectedCompletion instanceof RegExp)) throw error
            rejection = error
            return false
        }).finally(() => reservation.release())
    try {
        const reply = await vi.waitFor(async () => {
            const row = await liveMessage(runtime, length)
            expect(row?.data).toBe(partialText)
            return row!
        }, { timeout: 5_000 })
        const token = () => runtime.getActiveConversationSession()?.sessionToken ?? runtime.captureSelectedConversationAuthority()?.sessionToken
        const initialToken = token()
        expect(initialToken).toEqual(expect.any(String))
        expect(runtime.getSelectedConversationMode()).toBe(windowed ? 'windowed' : 'complete')
        await action({ reply, signal: controller.signal, cancel: () => controller.abort(), sending, finishStream, chunk: text => stream.enqueue({ response: text }) })
        if (!closed) {
            expect(runtime.getSelectedConversationMode()).toBe(windowed ? 'windowed' : 'complete')
            expect(token()).toBe(initialToken)
        }
        finishStream()
        const completed = await sending
        run.finish(completed ? 'completed' : 'failed')
        if (expectedCompletion instanceof RegExp) expect(String(rejection)).toMatch(expectedCompletion)
        expect(completed).toBe(expectedCompletion === true)
        if (expectedCompletion === true) {
            expect(events).toEqual([expect.objectContaining({ ...target, status: 'completed', messageIds: expect.arrayContaining([reply.chatId]) })])
        } else expect(events).toEqual([expect.objectContaining({ ...target, status: 'failed' })])
        return reply
    } finally {
        finishStream()
        controller.abort()
        try { await sending } finally { unsubscribe() }
    }
}

export const setterCases = [
    'earlier message', 'note only', 'copy predating reply', 'unread copy predating user message', 'character conversation', 'character field',
    'unread character conversation', 'database', 'unread database', 'database lite', 'insert', 'delete', 'reorder', 'move reply', 'reply fields', 'legacy row', 'patch', 'database patch', 'database patch list', 'deleted target',
] as const
export type SetterCase = typeof setterCases[number]

export async function checkStreamingWrite(fixture: OutputFixture, edit: SetterCase) {
    const { access, runtime, length } = fixture
    const context = { pluginName: 'streaming-plugin', signal: new AbortController().signal }
    const original = await fixture.connect()
    const readBeforeReply = edit === 'copy predating reply' || (edit === 'legacy row' && fixture.windowed)
    const before = readBeforeReply
        ? (await access.getChatFromIndex(0, 0, context))!
        : (await original.readConversation(target.characterId, target.conversationId))!.value
    const unreadCharacter = edit === 'unread character conversation' || edit === 'unread database'
        ? { ...(await original.readCharacter(target.characterId))!.value, chats: [before] } : null
    const expected = before.message.map(row => ({ id: row.chatId, data: row.data }))
    if (edit === 'unread copy predating user message') {
        before.message.pop()
        expected.pop()
    }
    const first = expected[0]
    const marker = 'edited by plugin'
    const reply = await whileStreaming(fixture, async ({ reply, signal }) => {
        const call = { ...context, signal }
        if (edit === 'patch') {
            const result = await conversationPatchAccess.patchConversation({
                ...target, mutationId: 'streaming-patch', chatVariables: [],
                messages: [
                    { index: 0, messageId: first.id!, set: { data: marker } },
                    { index: length, messageId: reply.chatId!, set: { data: 'plugin reply text', __public: marker } },
                ],
            }, signal)
            expect(result.status).toBe('applied')
            first.data = marker
        } else if (edit === 'database patch') {
            const chat = ['characters', 0, 'chats', 0]
            await access.patchDatabase([
                { op: 'test', path: [...chat, 'message', 0, 'data'], value: first.data },
                { op: 'test', path: [...chat, 'message', length, 'data'], value: partialText },
                { op: 'replace', path: [...chat, 'message', 0, 'data'], value: marker },
                { op: 'replace', path: [...chat, 'message', length, '__public'], value: marker },
                { op: 'replace', path: [...chat, 'note'], value: marker },
                { op: 'replace', path: ['characters', 0, 'desc'], value: marker },
            ], { allowedKeys: ['characters'], readOnlyPaths: [] }, call)
            first.data = marker
        } else if (edit === 'database patch list') {
            const { message } = (await access.getChatFromIndex(0, 0, call))!
            message[0].data = marker
            // The plugin read the list before the last chunk.
            message.at(-1)!.data = partialText.slice(0, 1)
            await access.patchDatabase([{ op: 'replace', path: ['characters', 0, 'chats', 0, 'message'], value: message }], { allowedKeys: ['characters'], readOnlyPaths: [] }, call)
            first.data = marker
        } else if (edit === 'database' || edit === 'unread database' || edit === 'database lite') {
            const snapshot = unreadCharacter ? { characters: [unreadCharacter] }
                : await access.getDatabaseSnapshot(['characters'], ['characters'])
            const characters = snapshot.characters as Database['characters']
            characters[0].chats[0].message[0].data = marker
            await access[edit === 'database lite' ? 'setDatabaseLite' : 'setDatabase'](snapshot, ['characters'])
            first.data = marker
        } else if (edit === 'character conversation' || edit === 'unread character conversation' || edit === 'character field') {
            const character = unreadCharacter ?? (await access.getCharacterFromIndex(0, call))!
            if (edit !== 'character field') {
                character.chats[0].message[0].data = marker
                first.data = marker
            } else character.desc = marker
            await access.setCharacterToIndex(0, character, call)
        } else {
            const chat = readBeforeReply || edit === 'unread copy predating user message'
                ? before : (await access.getChatFromIndex(0, 0, call))!
            if (edit === 'note only') chat.note = marker
            else if (edit === 'insert') {
                chat.message.splice(1, 0, { role: 'char', data: marker, chatId: 'inserted' })
                expected.splice(1, 0, { data: marker, id: 'inserted' })
            } else if (edit === 'delete') {
                chat.message.splice(1, 1)
                expected.splice(1, 1)
            } else if (edit === 'reorder') {
                chat.message.splice(0, 2, chat.message[1], chat.message[0])
                expected.splice(0, 2, expected[1], expected[0])
            } else if (edit === 'move reply') {
                chat.message.unshift(chat.message.pop()!)
            } else if (edit === 'reply fields') {
                Object.assign(chat.message.at(-1)!, { data: 'plugin reply text', __public: marker })
            } else if (edit === 'deleted target') {
                const remote = await fixture.connect()
                const revision = (await remote.readRoot()).revision
                await remote.commit({ expectedRevision: revision, conversations: [
                    { type: 'replace-range', ...target, start: 0, deleteCount: 1, messages: [] },
                ] })
                chat.message[0].data = marker
                expected.shift()
            } else {
                if (edit === 'legacy row') expect(chat.message[0].chatId).toBeUndefined()
                chat.message[0].data = marker
                first.data = marker
            }
            await access.setChatToIndex(0, 0, chat, call)
        }
        if (edit === 'legacy row') {
            const edited = await liveMessage(runtime, 0)
            expect(edited?.data).toBe(marker)
            if (edited?.chatId) expect(edited.chatId).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i)
            first.id = edited?.chatId
        }
        const currentReply = await liveMessage(runtime, expected.length)
        expect.soft(currentReply?.chatId).toBe(reply.chatId)
        if (edit === 'reply fields' || edit === 'patch') {
            expect(currentReply).toMatchObject({ data: 'plugin reply text', __public: marker })
        } else expect.soft(currentReply?.data).toBe(partialText)
        if (edit === 'database patch') expect(currentReply).toMatchObject({ __public: marker })
    }, edit === 'legacy row' && !fixture.windowed ? async () => {
        // Complete prompt construction assigns IDs. A request-phase plugin can still supply a legacy row.
        const chat = (await access.getChatFromIndex(0, 0, context))!
        delete chat.message[0].chatId
        await access.setChatToIndex(0, 0, chat, context)
    } : undefined)
    expect.soft((await liveMessage(runtime, 0))?.data).toBe(expected[0].data)
    const writesNote = edit === 'note only' || edit === 'database patch', writesCharacter = edit === 'character field' || edit === 'database patch'
    const writesReply = edit === 'patch' || edit === 'reply fields' || edit === 'database patch'
    if (writesNote) expect(DBState.db.characters[0].chats[0].note).toBe(marker)
    if (writesCharacter) expect(DBState.db.characters[0].desc).toBe(marker)
    const completedReply = await liveMessage(runtime, expected.length)
    expect.soft(completedReply).toMatchObject({ chatId: reply.chatId, data: finalText })
    if (writesReply) expect(completedReply).toMatchObject({ __public: marker })
    expected.push({ id: reply.chatId, data: finalText })
    await runtime.flushPendingDataLocally('streaming-plugin-test')
    const reader = await fixture.connect()
    const stored = (await reader.readConversation(target.characterId, target.conversationId))!.value
    expect(stored.message.map(row => ({ id: row.chatId, data: row.data }))).toEqual(expected)
    if (writesNote) expect(stored.note).toBe(marker)
    if (writesReply) expect(stored.message.at(-1)).toMatchObject({ __public: marker })
    if (writesCharacter) expect((await reader.readCharacter(target.characterId))!.value.desc).toBe(marker)
}

interface RepeatedSaves {
    chat: Chat
    save(chat?: Chat): Promise<void>
    read(): Promise<Chat>
    row(data: string): Message
    /** Another writer removes the row at this position, or puts others in its place. */
    removeStored(index: number, ...messages: Message[]): Promise<void>
}

/** Each case saves one held conversation more than once, and returns the rows it expects before the reply. */
const repeatedSaves = {
    'two rows': async ({ chat, save, row }) => {
        chat.message.push(row('one'))
        await save()
        chat.message.push(row('two'))
        await save()
        return rows => [...rows, 'one', 'two']
    },
    'a row that grows without waiting': async ({ chat, save, row }) => {
        chat.message.push(row('o'))
        const saves = [save()]
        for (const data of ['on', 'one']) {
            chat.message.at(-1)!.data = data
            saves.push(save())
        }
        await Promise.all(saves)
        return rows => [...rows, 'one']
    },
    'a removed row': async ({ chat, save, row }) => {
        chat.message.push(row('one'), row('two'))
        await save()
        chat.message.splice(-2, 1)
        await save()
        return rows => [...rows, 'two']
    },
    'an edit taken back': async ({ chat, save }) => {
        const { data } = chat.message[0]
        chat.message[0].data = 'edited'
        await save()
        chat.message[0].data = data
        await save()
        return rows => rows
    },
    'copies of the last save': async ({ chat, save, read, row }) => {
        const older = await read()
        const first = { ...chat, message: [...chat.message, row('one'), row('two')] }
        await save(first)
        older.note = 'edited'
        await save(older)
        await save({ ...first, message: [...first.message.filter(message => message.data !== 'one'), row('three')] })
        return rows => [...rows, 'two', 'three']
    },
    'copies of one read': async ({ chat, save }) => {
        const edit = (index: number) => ({ ...chat, message: chat.message.map((message, at) => at === index ? { ...message, data: `edited ${at}` } : { ...message }) })
        await save(edit(0))
        await save(edit(1))
        return rows => ['edited 0', 'edited 1', ...rows.slice(2)]
    },
    'two held reads': async ({ chat, save, read, row }) => {
        const other = await read()
        chat.message[0].data = 'edited 0'
        chat.message.push(row('one'))
        await save()
        other.message[1].data = 'edited 1'
        await save(other)
        chat.message.push(row('two'))
        await save()
        return rows => ['edited 0', 'edited 1', ...rows.slice(2), 'one', 'two']
    },
    'a row of each of two reads': async ({ chat, save, read, row }) => {
        const other = await read()
        other.message.splice(chat.message.length, 0, row('two'))
        chat.message.push(row('one'))
        await Promise.all([save(), save(other)])
        return rows => [...rows, 'two', 'one']
    },
    'a row of each of three copies': async ({ chat, save, row }) => {
        for (const added of [row('one'), row('two'), { ...row('two more'), role: 'char' as const }]) {
            await save({ ...chat, message: [...chat.message, added] })
        }
        return rows => [...rows, 'two more', 'two', 'one']
    },
    'copies with a row that grows': async ({ chat, save, row }) => {
        for (const data of ['o', 'on', 'one']) await save({ ...chat, message: [...chat.message, row(data)] })
        return rows => [...rows, 'one']
    },
    'an edit of a row that another writer replaced': async ({ chat, save, row, removeStored }) => {
        await removeStored(0, { ...row('foreign'), chatId: 'foreign' })
        chat.message[0].data = 'edited'
        await expect(save()).rejects.toThrow('stale read baseline')
        return rows => ['foreign', ...rows.slice(1)]
    },
    'a row behind a removed one': async ({ chat, save, row, removeStored }) => {
        chat.message.splice(1, 0, row('one'))
        await save()
        await removeStored(0)
        chat.message.splice(1, 0, row('two'))
        await save()
        return rows => ['two', 'one', ...rows.slice(1)]
    },
} satisfies Record<string, (saves: RepeatedSaves) => Promise<(rows: string[]) => string[]>>

interface RepeatedSaveCase {
    name: keyof typeof repeatedSaves
    /** What the plugin reads and saves. */
    through?: 'conversation' | 'character' | 'database' | 'database lite'
    /** Whether the plugin gives its own rows an ID. */
    withIds?: boolean
    /** A stored row had no ID when the plugin read the conversation. */
    legacy?: boolean
    /** The plugin also saved the object while the request waited for its reply. */
    early?: boolean
}

export const repeatedSaveCases: Required<RepeatedSaveCase>[] = ([
    ...(['two rows', 'a row that grows without waiting', 'a removed row', 'an edit taken back'] as const)
        .flatMap(name => [true, false].flatMap(withIds => [false, true].map(legacy => ({ name, withIds, legacy })))),
    ...(['copies of the last save', 'copies of one read', 'two held reads', 'a row of each of two reads', 'a row of each of three copies',
        'copies with a row that grows', 'an edit of a row that another writer replaced', 'a row behind a removed one'] as const)
        .map(name => ({ name, legacy: true })),
    ...(['character', 'database', 'database lite'] as const).map(through => ({ name: 'two rows' as const, through, legacy: true })),
    { name: 'two rows', early: true },
] as RepeatedSaveCase[]).map(edit => ({ through: 'conversation', withIds: false, legacy: false, early: false, ...edit }))

export async function checkRepeatedSaves(fixture: OutputFixture, { name, through, withIds, legacy, early }: Required<RepeatedSaveCase>) {
    const context = { pluginName: 'streaming-plugin', signal: new AbortController().signal }
    const { access, runtime } = fixture
    const read = async () => (await access.getChatFromIndex(0, 0, context))!
    const character = through === 'character' && (await access.getCharacterFromIndex(0, context))!
    const database = through.startsWith('database') && await access.getDatabaseSnapshot(['characters'], ['characters'])
    const chat: Chat = character ? character.chats[0] : database ? (database.characters as Database['characters'])[0].chats[0] : await read()
    const save = (saved = chat, call = context) => character ? access.setCharacterToIndex(0, character, call)
        : database ? access[through === 'database' ? 'setDatabase' : 'setDatabaseLite'](database, ['characters'])
            : access.setChatToIndex(0, 0, saved, call)
    const rows = chat.message.map(row => row.data)
    if (legacy) expect(chat.message[0].chatId).toBeUndefined()
    let added = 0
    const row = (data: string): Message => ({ role: 'user', data, ...(withIds && { chatId: `added-${added++}` }) })
    if (early) rows.push('early')
    let expected: string[] = []
    const reply = await whileStreaming({ ...fixture, length: rows.length }, async ({ reply, signal }) => {
        const target = await repeatedSaves[name]({
            chat, read, row,
            save: async saved => { await save(saved, { ...context, signal }) },
            async removeStored(index, ...messages) {
                await runtime.flushPendingDataLocally('before-removal')
                const remote = await fixture.connect()
                const { revision } = await remote.readRoot()
                const { revision: durable } = await remote.commit({ expectedRevision: revision, conversations: [
                    { type: 'replace-range', characterId: 'character-a', conversationId: 'chat-a', start: index, deleteCount: 1, messages },
                ] })
                await runtime.adoptObservedRevision(durable)
            },
        })
        expected = target(rows)
        expect((await liveMessage(runtime, expected.length))?.chatId).toBe(reply.chatId)
    }, early ? async () => {
        chat.message.push(row('early'))
        await save()
    } : undefined)
    await runtime.flushPendingDataLocally('streaming-plugin-test')
    const stored = (await (await fixture.connect()).readConversation('character-a', 'chat-a'))!.value
    expect(stored.message.map(row => row.data)).toEqual([...expected, finalText])
    expect(stored.message.at(-1)!.chatId).toBe(reply.chatId)
    expect(new Set(stored.message.map(row => row.chatId)).size).toBe(stored.message.length)
}

/** With `replacesList`, the trigger also replaces the message list (by the same messages) before its request. */
export function installOutputTrigger(db: Database, replacesList = false) {
    const character = db.characters[0]
    character.lowLevelAccess = true
    const index = character.chats[0].message.length
    character.triggerscript = [{ type: 'output', comment: '', conditions: [], effect: [
        { type: 'modifychat', index: String(index), value: 'reply edited by trigger' },
        ...(replacesList ? [{ type: 'cutchat' as const, start: '0', end: String(index + 1) }] : []),
        { type: 'runLLM', value: 'synthetic trigger request', inputVar: 'result' },
    ] }]
}

/**
 * A setter and a patch that arrive while an output trigger waits for its request. They apply
 * at once, and the trigger's field edit then follows the reply that the setter's insert moved.
 * They wait only for a trigger that replaced the list.
 */
export async function checkOutputProcessing(fixture: OutputFixture, replacesList: boolean) {
    const { access, runtime } = fixture
    let entered = false
    const release = gate()
    const patch = { ...target, mutationId: 'processing-patch', messages: [
        { index: 0, messageId: null as string | null, set: { __patch: 'applied' } },
    ], chatVariables: [] }
    let writing: Promise<void> | undefined
    try {
        await whileStreaming(fixture, async ({ signal, finishStream }) => {
            const context = { pluginName: 'streaming-plugin', signal }
            const owner = runtime.getActiveConversationSession() ?? runtime.getActiveConversationViewportSource()
            const chat = (await access.getChatFromIndex(0, 0, context))!
            patch.messages[0].messageId = chat.message[0].chatId!
            chat.message[0].data = 'setter during script'
            chat.message.splice(1, 0, { role: 'user', data: 'inserted by setter', chatId: 'setter-insert' })
            vi.mocked(requestChatData).mockImplementationOnce(async () => {
                entered = true
                await release.promise
                return { type: 'success', result: 'trigger result' }
            })
            finishStream()
            try {
                await vi.waitFor(() => expect(entered).toBe(true), { timeout: 3_000 })
                let settled = false
                writing = access.setChatToIndex(0, 0, chat, context).then(async () => {
                    settled = true
                    // A setter that waited applies after the trigger's commit.
                    if (replacesList) expect((await liveMessage(runtime, fixture.length + 1))?.data).toBe('reply edited by trigger')
                })
                void writing.catch(() => {})
                if (!replacesList) await writing
                expect((await conversationPatchAccess.patchConversation(patch, signal)).status).toBe(replacesList ? 'busy' : 'applied')
                await new Promise<void>(done => setImmediate(done))
                expect(settled).toBe(!replacesList)
                // The trigger is still waiting for its request and has not committed.
                expect((await liveMessage(runtime, fixture.length + (replacesList ? 0 : 1)))?.data).toBe(finalText)
                expect(runtime.getActiveConversationSession() ?? runtime.getActiveConversationViewportSource()).toBe(owner)
            } finally { release.resolve() }
            await writing
        })
        if (replacesList) expect((await conversationPatchAccess.patchConversation(patch)).status).toBe('applied')
        await runtime.flushPendingDataLocally('output-trigger-test')
        const reader = await fixture.connect()
        const stored = (await reader.readConversation(target.characterId, target.conversationId))!.value
        expect(stored.message[0]).toMatchObject({ data: 'setter during script', __patch: 'applied' })
        expect(stored.message[1].data).toBe('inserted by setter')
        expect(stored.message).toHaveLength(fixture.length + 2)
        expect(stored.message.at(-1)?.data).toBe('reply edited by trigger')
        expect(stored.scriptstate?.$result).toBe('trigger result')
    } finally {
        release.resolve()
        await writing
    }
}
