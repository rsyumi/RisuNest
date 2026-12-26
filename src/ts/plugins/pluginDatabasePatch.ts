import isEqual from 'lodash/isEqual'
import type { Chat, Database, Message } from '../storage/database.svelte'
import type { ConversationMutation } from '../storage/persistentDataStore'
import type { CharacterOrder } from '../storage/characterOrderMutation'
import { assertPinnedRevision, iterateUnarchivedPinnedCharacterSummaries } from '../storage/persistentRecordIterator'
import { selectRemainingPersona } from '../storage/personaRemoval'
import { canonicalClone } from '../storage/saveCoordinatorHelpers'
import type { ScopedRevisionReader } from '../storage/storeSelectors'
import { applyDatabasePatch, type DatabasePatchOptions, type DbPath } from './apiV3/databaseFieldAccess'
import { capturePluginReadDiff, copyPluginAdmissionPositions, type PluginFieldIntent } from './pluginReadBaselines'
import { isPlainObject, PLUGIN_MESSAGE_QUERY_MAX_LIMIT } from './pluginQueryInput'
import { toPluginStorageJsonValue } from './pluginStorageStore'
import { pluginUnitIntents, type PluginUnitMutation, type PluginWholeMessageIntent } from './pluginUnitIntents'

type PatchedCharacter = Database['characters'][number]
type Paths = readonly DbPath[]

export interface PluginDatabasePatchSource {
    reader: ScopedRevisionReader
    owner: string
    options: DatabasePatchOptions
    readCompleteCharacter(id: string): Promise<PatchedCharacter | null>
    /** The conversation a response is being written to, as the page holds it. */
    readLiveConversation(characterId: string, conversationId: string): Promise<Chat> | null
    readStorage(key?: string): Promise<Record<string, unknown>>
    readSetting(key: string): unknown
    snapshot<T>(value: T): T
    validateCharacters(characters: unknown): void
}

export interface PluginDatabasePatchPlan {
    units: PluginUnitMutation[]
    wholeMessages: PluginWholeMessageIntent[]
    /** Whether the patch wrote only into single rows of the message list. */
    writesRows(intent: PluginWholeMessageIntent): boolean
    /** The stored form of a message list: only the rows the patch wrote into, or the whole list. */
    messageRanges(intent: PluginWholeMessageIntent): ConversationMutation[]
    /** The indexes the operations use for a conversation. */
    positionOf(characterId: string, conversationId: string): readonly [character: number, conversation: number]
}

/** Stands for a message that no operation addresses. */
const UNREAD_MESSAGE = {}

const recordIds = { characters: 'chaId', modules: 'id', personas: 'id' } as const
type RecordKey = keyof typeof recordIds
const isRecordKey = (key: unknown): key is RecordKey => typeof key === 'string' && Object.hasOwn(recordIds, key)

const conversationKey = (characterId: string, conversationId: string) => JSON.stringify([characterId, conversationId])

const below = (paths: Paths, segment: string): DbPath[] =>
    paths.filter((path) => path[0] === segment).map((path) => path.slice(1))

function byIndex(paths: Paths): Map<number, DbPath[]> {
    const groups = new Map<number, DbPath[]>()
    for (const path of paths) {
        if (typeof path[0] !== 'number') continue
        const group = groups.get(path[0])
        if (group) group.push(path.slice(1))
        else groups.set(path[0], [path.slice(1)])
    }
    return groups
}

function operationPaths(operations: unknown, writes = false): DbPath[] {
    return (Array.isArray(operations) ? operations : [])
        .filter((operation) => Array.isArray(operation?.path) && operation.path.length > 0 && (!writes || operation.op === 'replace'))
        .map((operation) => operation.path)
}

export const patchAddressesCharacters = (operations: unknown, writes = false): boolean =>
    operationPaths(operations, writes).some((path) => path[0] === 'characters')

/** The settings a patch reads: those it addresses, and the sidebar order when it writes a character whole. */
export function patchedSettings(operations: unknown, allowedKeys: readonly string[]): string[] {
    const keys = new Set(operationPaths(operations).map((path) => String(path[0]))
        .filter((key) => key !== 'characters' && key !== 'pluginCustomStorage' && allowedKeys.includes(key)))
    if (operationPaths(operations, true).some((path) => path[0] === 'characters' && (path.length <= 2 || path[2] === 'chaId'))) keys.add('characterOrder')
    return [...keys]
}

/** The operations inside a conversation, with paths that start there. */
function operationsInside(operations: unknown, [character, chat]: readonly [number, number]): { op: string; path: DbPath; value: unknown }[] {
    const conversation = ['characters', character, 'chats', chat]
    return (operations as { op: string; path: DbPath; value: unknown }[])
        .filter(({ path }) => path.slice(0, 4).every((segment, index) => segment === conversation[index]))
        .map(({ op, path, value }) => ({ op, path: path.slice(4), value }))
}

const valueAt = (value: unknown, path: DbPath) => path.reduce<any>((parent, segment) => parent?.[segment], value)

/** Whether what the patch tests in a conversation changed after the patch was planned from `planned`. */
export const patchTestsAreOutdated = (operations: unknown, position: readonly [number, number], planned: Chat, now: Chat): boolean =>
    operationsInside(operations, position).some(({ op, path }) => op === 'test' && !isEqual(valueAt(planned, path), valueAt(now, path)))

/**
 * Repeats the writes into messages and fields of a conversation on what it holds now, because each of them is stored
 * whole. A message that is gone is left out. `rows` is null for a patch that writes into no message of its own.
 */
export function repeatConversationPatch(
    operations: unknown, position: readonly [number, number], planned: Chat, now: Chat, snapshot: <T>(value: T) => T, replyIndex = -1,
): { rows: Map<number, Message> | null; fields: Map<string, unknown> } {
    let rows: Map<number, Message> | null = null
    const fields = new Map<string, unknown>()
    // Under another ID, what is written there belongs to another conversation.
    const identities = [['characters', position[0], 'chaId'], ['characters', position[0], 'chats', position[1], 'id']]
    if (operationPaths(operations, true).some((path) => identities.some((identity) => isEqual(path, identity)))) return { rows, fields }
    const currentIndex = messageLocator(planned.message, now.message)
    for (const { op, path, value } of operationsInside(operations, position)) {
        if (op !== 'replace' || path.length < 2) continue
        const field = String(path[0]), index = field === 'message' ? currentIndex(path[1] as number) : undefined
        if (index !== undefined) rows ??= new Map()
        const before = index === undefined ? (now as unknown as Record<string, unknown>)[field] : now.message[index]
        if (before === undefined) continue
        const holder = { value: (index === undefined ? fields.get(field) : rows!.get(index)) ?? snapshot(before) }
        try {
            applyDatabasePatch(holder, [{ op, path: ['value', ...path.slice(index === undefined ? 1 : 2)], value: snapshot(value) }],
                { allowedKeys: ['value'], readOnlyPaths: [] })
        } catch {
            continue
        }
        if (index === undefined) fields.set(field, holder.value)
        // The response finds its message by ID.
        else rows!.set(index, withMessageId(holder.value as Message, (before as Message).chatId, index === replyIndex))
    }
    return { rows, fields }
}

/** Finds where a message is after others were added, removed or moved; -1 when it is gone or cannot be told from others. */
function messageLocator(planned: readonly Message[], now: readonly Message[]): (index: number) => number {
    const indexesById = (messages: readonly Message[]) => {
        const indexes = new Map<string | undefined, number[]>()
        messages.forEach(({ chatId }, index) => {
            const same = indexes.get(chatId)
            if (same) same.push(index)
            else indexes.set(chatId, [index])
        })
        return indexes
    }
    const before = indexesById(planned), after = indexesById(now)
    return (index) => {
        const id = planned[index]?.chatId, candidates = after.get(id) ?? []
        if (id && candidates.length <= 1 && before.get(id)!.length === 1) return candidates[0] ?? -1
        // Without an ID of its own, a message is known by what it holds.
        if (isEqual(now[index], planned[index])) return index
        const equal = candidates.filter((at) => isEqual(now[at], planned[index]))
        if (equal.length) return equal.length === 1 ? equal[0] : -1
        return now.length === planned.length && candidates.includes(index) ? index : -1
    }
}

/** A message written without an ID stays the message in its place. */
const withMessageId = (message: Message, previous: string | undefined, always = false): Message =>
    previous && (always || !message.chatId) ? { ...message, chatId: previous } : message

/**
 * Reads what the operations address. Characters, conversations and messages around it are
 * placeholders in their places, so every index means what it means in the complete database.
 */
async function readAddressedDatabase(source: PluginDatabasePatchSource, operations: unknown) {
    const { reader } = source
    const paths = operationPaths(operations)
    const messageCounts = new Map<string, number>()
    const written = new Set(operationPaths(operations, true).map((path) => JSON.stringify(path)))
    /** Whether what is at `place` has to be read complete: it is addressed itself, or gets another ID and so all it holds is stored again. */
    const needsWhole = (paths: Paths, place: DbPath, id: string) =>
        paths.some((path) => path.length === 0) || written.has(JSON.stringify([...place, id]))

    const readConversation = async (characterId: string, conversationId: string, paths: Paths, place: DbPath): Promise<Chat> => {
        const live = source.readLiveConversation(characterId, conversationId)
        const rows = below(paths, 'message')
        let chat: Chat
        if (live) chat = await live
        else if (needsWhole(paths, place, 'id') || rows.some((path) => path.length === 0)) {
            const found = await reader.readConversation(characterId, conversationId)
            if (!found) throw new Error(`Missing conversation ${conversationId}`)
            assertPinnedRevision(reader.revision, found.revision, 'Plugin patch conversation')
            chat = found.value
        } else {
            const metadata = await reader.readConversationMetadata(characterId, conversationId)
            if (!metadata) throw new Error(`Missing conversation ${conversationId}`)
            assertPinnedRevision(reader.revision, metadata.revision, 'Plugin patch conversation')
            const { conversation, totalMessages } = metadata.value
            const message = new Array<Message>(totalMessages).fill(UNREAD_MESSAGE as Message)
            const indexes = [...byIndex(rows).keys()].filter((index) => index < totalMessages).sort((a, b) => a - b)
            for (let at = 0; at < indexes.length;) {
                const startIndex = indexes[at]
                while (at < indexes.length && indexes[at] < startIndex + PLUGIN_MESSAGE_QUERY_MAX_LIMIT) at++
                const limit = indexes[at - 1] - startIndex + 1
                const page = await reader.readConversationWindow({ characterId, conversationId, startIndex, limit })
                if (page?.value.messages.length !== limit) throw new Error('Incomplete plugin patch message page')
                assertPinnedRevision(reader.revision, page.revision, 'Plugin patch messages')
                page.value.messages.forEach((row, offset) => { message[startIndex + offset] = row })
            }
            chat = { ...conversation, message } as Chat
        }
        messageCounts.set(conversationKey(characterId, conversationId), chat.message.length)
        return chat
    }

    const readComplete = async (id: string) => {
        const character = await source.readCompleteCharacter(id)
        if (!character) throw new Error(`Missing character ${id}`)
        for (const chat of character.chats) messageCounts.set(conversationKey(id, chat.id!), chat.message.length)
        return character
    }

    const readCharacter = async (id: string, paths: Paths, place: DbPath) => {
        const chats = below(paths, 'chats')
        if (needsWhole(paths, place, 'chaId') || chats.some((path) => path.length === 0)) return readComplete(id)
        const detail = await reader.readCharacter(id)
        if (!detail) throw new Error(`Missing character ${id}`)
        assertPinnedRevision(reader.revision, detail.revision, 'Plugin patch character')
        const addressed = byIndex(chats)
        const conversations: unknown[] = []
        let cursor: string | undefined
        do {
            const page = await reader.queryConversations({ characterId: id, order: 'configured', limit: 100, cursor })
            assertPinnedRevision(reader.revision, page.revision, 'Plugin patch conversations')
            for (const summary of page.items) {
                const fields = addressed.get(conversations.length)
                conversations.push(fields ? await readConversation(id, summary.id, fields, [...place, 'chats', conversations.length]) : { id: summary.id })
            }
            cursor = page.nextCursor
        } while (cursor !== undefined)
        return { ...detail.value, chats: conversations }
    }

    const db: Record<string, unknown> = {}
    const characterPaths = below(paths, 'characters')
    if (characterPaths.length) {
        const whole = characterPaths.some((path) => path.length === 0)
        const addressed = byIndex(characterPaths)
        const characters: unknown[] = []
        for await (const { id } of iterateUnarchivedPinnedCharacterSummaries(reader)) {
            const fields = addressed.get(characters.length)
            characters.push(whole ? await readComplete(id) : fields ? await readCharacter(id, fields, ['characters', characters.length]) : { chaId: id })
        }
        db.characters = characters
    }
    db.pluginCustomStorage = {}
    const storagePaths = below(paths, 'pluginCustomStorage')
    if (storagePaths.some((path) => path.length === 0)) db.pluginCustomStorage = await source.readStorage()
    else for (const key of new Set(storagePaths.map((path) => String(path[0])))) {
        Object.assign(db.pluginCustomStorage as object, await source.readStorage(key))
    }
    const detached = source.snapshot(db)
    const messagesOf = (value: Record<string, unknown>) => ((value.characters ?? []) as PatchedCharacter[])
        .flatMap((character) => character.chats ?? []).flatMap((chat) => chat.message ? [chat.message] : [])
    const copies = messagesOf(detached)
    messagesOf(db).forEach((messages, index) => copyPluginAdmissionPositions(messages, copies[index]))
    // Settings are read last, so that the patch applies to what the page holds now.
    for (const key of patchedSettings(operations, source.options.allowedKeys)) detached[key] = comparable(source.readSetting(key))
    return { db: detached, messageCounts }
}

/** The working copy can hold `undefined` fields, which its stored form and a read of that lack. */
const comparable = (value: unknown) => value === undefined ? undefined : canonicalClone(value)

function withComparableValue(operation: any): unknown {
    if (operation?.op !== 'test' || !isPlainObject(operation.value) && !Array.isArray(operation.value)) return operation
    const key = operation.path?.[0]
    if (key === 'characters' || key === 'pluginCustomStorage') return operation
    try {
        return { ...operation, value: comparable(operation.value) }
    } catch {
        // A value that JSON cannot hold equals nothing that is stored.
        return operation
    }
}

const identitiesOf = (records: unknown, id: string): unknown[] =>
    Array.isArray(records) ? records.map((record) => isPlainObject(record) ? record[id] : undefined) : []

/** Every record is stored under its ID. One written without an ID keeps that of the record in its place, or gets a new one. */
function identifyRecords(records: unknown, id: string, previous: (index: number) => unknown, path: DbPath): void {
    if (!Array.isArray(records) || !records.every(isPlainObject)) {
        throw new TypeError(`patchDatabase cannot write "${path.join('.')}": it needs an array of objects`)
    }
    const used = new Set<unknown>()
    records.forEach((record, index) => {
        if (typeof record[id] !== 'string' || record[id] === '') records[index] = { ...record, [id]: previous(index) ?? crypto.randomUUID() }
        const identity = (records[index] as Record<string, unknown>)[id]
        if (used.has(identity)) throw new TypeError(`patchDatabase cannot write "${path.join('.')}": two entries have the ID ${identity}`)
        used.add(identity)
    })
}

function assertMessages(messages: unknown, path: DbPath): void {
    if (!Array.isArray(messages) || !messages.every(isPlainObject)) {
        throw new TypeError(`patchDatabase cannot write "${path.join('.')}": messages must be an array of objects`)
    }
}

/** Applies a patch to the database at the reader's revision, and returns the units that store its writes. */
export async function planPluginDatabasePatch(source: PluginDatabasePatchSource, operations: unknown): Promise<PluginDatabasePatchPlan> {
    const { db, messageCounts } = await readAddressedDatabase(source, operations)
    const writes = operationPaths(operations, true)
    const writtenKeys = [...new Set(writes.map((path) => String(path[0])))]
    const written = () => Object.fromEntries(writtenKeys.filter((key) => Object.hasOwn(db, key)).map((key) => [key, db[key]]))

    const characters = () => (Array.isArray(db.characters) ? db.characters : []) as PatchedCharacter[]
    const chatIds = characters().map((character) => identitiesOf(character.chats, 'id'))
    const ids = new Map(writtenKeys.filter(isRecordKey).map((key) => [key, identitiesOf(db[key], recordIds[key])]))
    const diff = capturePluginReadDiff(written(), 'database')
    const replacedMessageIds = new Map(writes.filter((path) => path.length === 6 && path[4] === 'message')
        .map((path) => [path, valueAt(db, path)?.chatId as string | undefined]))

    applyDatabasePatch(db, Array.isArray(operations) ? operations.map(withComparableValue) : operations, source.options)

    const changedRows = new Map<string, Set<number>>()
    const writtenCharacters = new Set<number>()
    for (const path of writes) {
        const [key, index, field, chatIndex, chatField, row] = path
        if (key === 'pluginCustomStorage') {
            const storage = db.pluginCustomStorage as Record<string, unknown>
            storage[index] = toPluginStorageJsonValue(storage[index])
            continue
        }
        if (!isRecordKey(key)) continue
        if (path.length <= 2 || field === recordIds[key]) {
            const previous = ids.get(key)!
            identifyRecords(db[key], recordIds[key], (at) => path.length === 1 ? undefined : previous[at], path)
        }
        if (key !== 'characters') continue
        if (path.length <= 2 || field === 'type') {
            for (const { type } of path.length === 1 ? characters() : [characters()[index as number]]) {
                if (type !== undefined && type !== 'character') throw new TypeError(`patchDatabase cannot write "${path.join('.')}": a character cannot be of the type ${type}`)
            }
        }
        if (path.length === 1) characters().forEach((_, at) => writtenCharacters.add(at))
        else if (path.length === 2 || field === 'chaId') writtenCharacters.add(index as number)
        else if (field === 'chats') {
            const chats = characters()[index as number].chats
            const previous = chatIds[index as number]
            if (path.length <= 4 || chatField === 'id') {
                identifyRecords(chats, 'id', (at) => path.length === 3 ? undefined : previous[at], path)
                // A changed list or conversation is stored whole.
                for (const chat of path.length === 3 ? chats : [chats[chatIndex as number]]) assertMessages(chat.message, path)
            } else if (chatField === 'message') {
                const { chaId } = characters()[index as number], { id } = chats[chatIndex as number]
                const conversation = conversationKey(chaId, id!)
                if (path.length === 5) assertMessages(chats[chatIndex as number].message, path)
                else {
                    const { message } = chats[chatIndex as number]
                    assertMessages([message[row as number]], path)
                    message[row as number] = withMessageId(message[row as number], replacedMessageIds.get(path))
                    // Under another ID, the other rows are not those that are stored there.
                    if (id !== previous[chatIndex as number] || chaId !== ids.get('characters')![index as number]) continue
                    if (!changedRows.has(conversation)) changedRows.set(conversation, new Set())
                    changedRows.get(conversation)!.add(row as number)
                }
            }
        }
    }
    if (writtenCharacters.size) source.validateCharacters([...writtenCharacters].map((index) => characters()[index]))

    const intents: PluginFieldIntent[] = diff(written())
    const { units, wholeMessages } = pluginUnitIntents(intents, 'database', source.owner, db, undefined, undefined,
        () => (source.readSetting('characterOrder') ?? []) as CharacterOrder)
    // The same index can name another persona in a list that the patch replaces.
    if (writtenKeys.includes('personas') && writtenKeys.includes('selectedPersona')) {
        const key = JSON.stringify(['root', 'selectedPersona'])
        if (!units.some((unit) => unit.key === key)) units.push({ key, type: 'set', value: db.selectedPersona })
    }
    const writtenRows = ({ characterId, conversationId, messages }: PluginWholeMessageIntent) => {
        const key = conversationKey(characterId, conversationId)
        return messages.length === (messageCounts.get(key) ?? 0) ? changedRows.get(key) : undefined
    }
    return {
        units: await selectRemainingPersona(source.reader, units),
        wholeMessages,
        writesRows: (intent) => writtenRows(intent) !== undefined,
        positionOf(characterId, conversationId) {
            const at = ids.get('characters')!.indexOf(characterId)
            return [at, chatIds[at].indexOf(conversationId)]
        },
        messageRanges(intent) {
            const { characterId, conversationId, messages } = intent
            const target = { type: 'replace-range' as const, characterId, conversationId }
            const rows = writtenRows(intent)
            if (!rows) return [{ ...target, start: 0, deleteCount: messageCounts.get(conversationKey(characterId, conversationId)) ?? 0, messages }]
            const ranges: Extract<ConversationMutation, { type: 'replace-range' }>[] = []
            for (const row of [...rows].sort((a, b) => a - b)) {
                const last = ranges.at(-1)
                if (last && last.start + last.deleteCount === row) {
                    last.deleteCount++
                    last.messages.push(messages[row])
                } else ranges.push({ ...target, start: row, deleteCount: 1, messages: [messages[row]] })
            }
            return ranges
        },
    }
}
