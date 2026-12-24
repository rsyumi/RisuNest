import type { Chat, character } from './database.svelte'
import type { CharacterDetail, ConversationPage, ConversationQuery, ConversationWindow, ConversationWindowQuery, DataRevision, PersistentRevisionReader, PersistentUnitMutation, Versioned, WholeMessageIntent, WorkingSetCommit } from './persistentDataStore'
import { canonicalClone, canonicalValuesEqual } from './saveCoordinatorHelpers'
import { createConversationSummaryFromMetadata, isConversationSummaryStub } from './conversationResidency'

// Opening a character shows a default for every field its record lacks. A sync delivers a record in
// pages, so the field may only be missing until the next one, and a stored default would be newer
// than the text that page brings. Until it is edited, a shown default counts as an absent field.

/** The fields opening a character fills. Any other field it sets is a change to store. */
const CHARACTER_FIELDS = [
    'additionalData', 'additionalText', 'alternateGreetings', 'backgroundCSS', 'backgroundHTML', 'bias', 'characterVersion',
    'chatFolders', 'creation_date', 'creator', 'creatorNotes', 'customscript', 'depth_prompt', 'desc', 'emotionImages',
    'exampleMessage', 'firstMessage', 'firstMsgIndex', 'globalLore', 'hfTTS', 'newGenData', 'personality', 'scenario', 'sdData',
    'systemPrompt', 'tags', 'triggerscript', 'ttsMode', 'utilityBot', 'viewScreen', 'voicevoxConfig',
] as const

/** By character, the defaults shown since it was opened in this working set and the greeting a chat starts with. */
const shownCharacters = new Map<string, { fields: ReadonlyMap<string, unknown>; greeting: number }>()
/**
 * By character, the chat created on opening because none was stored. It is `unused` while nothing is in it.
 * After that it is on its way to the store, which has it from the revision `storedAt`.
 */
const firstChats = new Map<string, { id: string; unused: boolean; storedAt?: DataRevision }>()
/** Every chat opening created that was not stored yet. One that is missing from the store was replaced by the character's own chats. */
const createdFirstChats = new Set<string>()
/** By chat, the greeting it shows without one of its own, where that is not the original one. */
const shownGreetings = new Map<string, number>()

/** A new working set has opened no character yet. */
export function forgetShownDefaults(): void {
    shownCharacters.clear()
    firstChats.clear()
    createdFirstChats.clear()
    shownGreetings.clear()
}

function recordGreeting(character: character, greeting: number): void {
    for (const { id } of character.chats) {
        if (id === undefined) continue
        if (greeting === -1) shownGreetings.delete(id)
        else shownGreetings.set(id, greeting)
    }
}

/** Records what opening a character filled in over its stored record. */
export function recordShownDefaults(stored: object, storedChats: number, shown: character): void {
    const before = stored as Record<string, unknown>, after = shown as unknown as Record<string, unknown>
    // Opening again keeps the time and the chat of the first opening, or either would look like an edit.
    const openedAt = shownCharacters.get(shown.chaId)?.fields.get('creation_date')
    if (before.creation_date === undefined && openedAt !== undefined) after.creation_date = openedAt
    const firstChat = firstChats.get(shown.chaId)
    if (storedChats === 0 && firstChat?.unused && shown.chats.length === 1) shown.chats[0].id = firstChat.id
    const fields = new Map<string, unknown>()
    for (const field of CHARACTER_FIELDS) {
        if (before[field] === undefined && after[field] !== undefined) fields.set(field, canonicalClone(after[field]))
    }
    const greeting = shown.firstMsgIndex ?? -1
    shownCharacters.set(shown.chaId, { fields, greeting })
    recordGreeting(shown, greeting)
    if (storedChats === 0 && shown.chats.length === 1) {
        firstChats.set(shown.chaId, { id: shown.chats[0].id, unused: true })
        createdFirstChats.add(shown.chats[0].id)
    // A write that still reads a revision before `storedAt` finds the chat only here.
    } else if (firstChat?.storedAt === undefined) firstChats.delete(shown.chaId)
}

/** Whether a value the other side of a comparison lacks is only a default shown for it. `components` start a unit key and end with the ID. */
export function isShownDefault(components: readonly string[], field: string, value: unknown): boolean {
    if (components[0] === 'conversation') {
        return field === 'fmIndex' ? value === (shownGreetings.get(components[components.length - 1]) ?? -1)
            : field === 'localLore' && canonicalValuesEqual([], value)
    }
    const fields = components[0] === 'character' ? shownCharacters.get(components[1])?.fields : undefined
    return fields?.has(field) === true && canonicalValuesEqual(fields.get(field), value)
}

export function hasShownDefaults(characterId: string): boolean {
    return (shownCharacters.get(characterId)?.fields.size ?? 0) > 0
}

/** A detail to store whole, without the shown defaults the stored one lacks. */
export function omitShownDefaults(detail: CharacterDetail, stored: CharacterDetail): CharacterDetail {
    const before = stored as unknown as Record<string, unknown>
    return Object.fromEntries(Object.entries(detail).filter(([field, value]) =>
        before[field] !== undefined || !isShownDefault(['character', detail.chaId], field, value))) as unknown as CharacterDetail
}

/** The same for a chat to store whole. */
export function omitShownConversationDefaults(conversation: Omit<Chat, 'message'>, stored: Omit<Chat, 'message'>): Omit<Chat, 'message'> {
    return Object.fromEntries(Object.entries(conversation).filter(([field, value]) =>
        stored[field] !== undefined || !isShownDefault(['conversation', conversation.id ?? ''], field, value))) as unknown as Omit<Chat, 'message'>
}

/** Shows the recorded defaults again on a record that was read from the store. */
export function fillShownDetail(detail: { chaId: string }): void {
    const target = detail as unknown as Record<string, unknown>
    for (const [field, value] of shownCharacters.get(detail.chaId)?.fields ?? []) {
        if (target[field] === undefined) target[field] = canonicalClone(value)
    }
}

/** A stored chat of an opened character with the defaults its readers expect. */
export function withShownConversationDefaults<T extends Pick<Partial<Chat>, 'fmIndex' | 'localLore'>>(characterId: string | undefined, conversation: T): T {
    const shown = characterId === undefined ? undefined : shownCharacters.get(characterId)
    if (!shown) return conversation
    return { ...conversation, fmIndex: conversation.fmIndex ?? shown.greeting, localLore: conversation.localLore ?? [] }
}

/** A stored chat with the defaults that `live`, the page's copy of it, shows for fields the stored one lacks. */
export function withDefaultsShownBy(live: Chat, stored: Chat): Chat {
    const filled = { ...stored }
    if (stored.fmIndex === undefined && isShownDefault(['conversation', live.id ?? ''], 'fmIndex', live.fmIndex)) filled.fmIndex = live.fmIndex
    if (stored.localLore === undefined && isShownDefault(['conversation', live.id ?? ''], 'localLore', live.localLore)) filled.localLore = []
    return filled
}

/** Shows on the saved copy of a character every default its page shows, so that none of them looks like an edit. */
export function fillShownBaseline(live: Pick<character, 'chats'>, saved: Pick<character, 'chaId' | 'chats'>): void {
    fillShownDetail(saved)
    const shown = new Map(live.chats.map((chat) => [chat.id, chat]))
    saved.chats = saved.chats.map((chat) => shown.has(chat.id) ? withDefaultsShownBy(shown.get(chat.id)!, chat) : chat)
}

const createFirstChat = (id: string): Chat => ({ message: [], note: '', name: 'Chat 1', localLore: [], id })

type ChatReader = Pick<PersistentRevisionReader, 'readCharacter' | 'readCharacterSummary' | 'queryConversations' | 'readConversationWindow'>

/** The greeting a stored chat shows without one of its own. */
async function readGreeting(reader: Pick<ChatReader, 'readCharacter'>, characterId: string): Promise<number> {
    return shownCharacters.get(characterId)?.greeting ?? (await reader.readCharacter(characterId))?.value.firstMsgIndex ?? -1
}

/** The chat opening created for a character, while the store has none for it. */
async function readFirstChat(reader: ChatReader, characterId: string, conversationId = firstChats.get(characterId)?.id): Promise<Versioned<Chat> | null> {
    const firstChat = firstChats.get(characterId)
    if (!firstChat || conversationId !== firstChat.id) return null
    const { revision, items } = await reader.queryConversations({ characterId, order: 'configured', limit: 1 })
    // Once it was stored, a store without it is one it was deleted from.
    if (items.length > 0 || firstChat.storedAt !== undefined && revision >= firstChat.storedAt || !await reader.readCharacterSummary(characterId)) return null
    return { revision, value: withShownConversationDefaults(characterId, createFirstChat(firstChat.id)) }
}

/** The chats of a character for callers outside the page, with the one opening created while it is not stored. */
export async function queryShownConversations(
    reader: ChatReader, input: ConversationQuery, greeting = (characterId: string) => readGreeting(reader, characterId),
): Promise<ConversationPage> {
    const page = await reader.queryConversations(input)
    const first = page.items.length > 0 || input.cursor !== undefined ? null : await readFirstChat(reader, input.characterId)
    if (first) return { ...page, items: [createConversationSummaryFromMetadata(input.characterId, first.value, 0, 0, 0)] }
    if (page.items.every((item) => item.fmIndex !== undefined)) return page
    const fmIndex = await greeting(input.characterId)
    return { ...page, items: page.items.map((item) => ({ ...item, fmIndex: item.fmIndex ?? fmIndex })) }
}

export async function readShownConversationWindow(reader: ChatReader, input: ConversationWindowQuery): Promise<Versioned<ConversationWindow> | null> {
    const found = await reader.readConversationWindow(input)
    if (found || input.anchorMessageId !== undefined) return found
    const { characterId, conversationId } = input
    const first = await readFirstChat(reader, characterId, conversationId)
    return first && { revision: first.revision, value: {
        characterId, conversationId, messages: [], startIndex: 0, endIndex: 0, totalMessages: 0, hasMoreBefore: false, hasMoreAfter: false,
    } }
}

/** A reader for callers outside the page, which gives them an opened character as the page shows it, and every chat complete. */
export function readingShownDefaults<Reader extends ChatReader & Pick<PersistentRevisionReader, 'readConversation' | 'readConversationMetadata'>>(reader: Reader): Reader {
    const greetings = new Map<string, Promise<number>>()
    const readGreetingOnce = (characterId: string) => {
        let greeting = greetings.get(characterId)
        if (!greeting) greetings.set(characterId, greeting = readGreeting(reader, characterId))
        return greeting
    }
    const complete = async <T extends Omit<Chat, 'message'>>(characterId: string, conversation: T): Promise<T> => {
        if (conversation.fmIndex !== undefined && conversation.localLore) return conversation
        return { ...conversation, fmIndex: conversation.fmIndex ?? await readGreetingOnce(characterId), localLore: conversation.localLore ?? [] }
    }
    return {
        ...reader,
        async readCharacter(id) {
            const found = await reader.readCharacter(id)
            if (!found) return found
            greetings.set(id, Promise.resolve(shownCharacters.get(id)?.greeting ?? found.value.firstMsgIndex ?? -1))
            fillShownDetail(found.value)
            return found
        },
        async readConversation(characterId, conversationId) {
            const found = await reader.readConversation(characterId, conversationId)
            return found ? { ...found, value: await complete(characterId, found.value) } : readFirstChat(reader, characterId, conversationId)
        },
        async readConversationMetadata(characterId, conversationId) {
            const found = await reader.readConversationMetadata(characterId, conversationId)
            if (found) return { ...found, value: { ...found.value, conversation: await complete(characterId, found.value.conversation) } }
            const first = await readFirstChat(reader, characterId, conversationId)
            if (!first) return null
            const { message: _message, ...conversation } = first.value
            return { revision: first.revision, value: { characterId, conversationId, conversation, totalMessages: 0 } }
        },
        queryConversations: (input) => queryShownConversations(reader, input, readGreetingOnce),
        readConversationWindow: (input) => readShownConversationWindow(reader, input),
    }
}

/** Shows the defaults of an opened character again after its record or a chat was replaced by the stored one. */
export function restoreShownDefaults(character: character): void {
    const shown = shownCharacters.get(character.chaId)
    if (!shown) return
    // A default greeting received since the opening is shown from the next one.
    recordGreeting(character, shown.greeting)
    fillShownDetail(character)
    const firstChat = firstChats.get(character.chaId)
    if (firstChat?.unused && character.chats.length === 0) {
        character.chats.push(createFirstChat(firstChat.id))
    }
    for (const chat of character.chats) {
        if (isConversationSummaryStub(chat)) continue
        chat.fmIndex ??= shown.greeting
        chat.localLore ??= []
    }
}

/**
 * Whether the only chat of a character is the one opening it created and nothing is in it yet. The
 * character's own chats may still arrive, so it is stored with the first change to it.
 */
export function isUnusedFirstChat(characterId: string, chats: readonly Chat[]): boolean {
    const firstChat = firstChats.get(characterId)
    if (!firstChat?.unused || chats.length === 0) return false
    const { id } = firstChat
    const created: Readonly<Record<string, unknown>> = { ...createFirstChat(id), isStreaming: false, fmIndex: shownCharacters.get(characterId)?.greeting ?? -1 }
    if (chats.length === 1 && chats[0].id === id && Object.entries(chats[0]).every(([key, value]) =>
        value === undefined || Object.hasOwn(created, key) && canonicalValuesEqual(created[key], value))) return true
    if (chats.some((chat) => chat.id === id)) firstChat.unused = false
    else firstChats.delete(characterId)
    return false
}

/** Whether the chat opening created is in use while the store does not have it at `revision`, because its write still runs or was refused. */
export function isFirstChatBeingStored(characterId: string, revision: DataRevision): boolean {
    const firstChat = firstChats.get(characterId)
    return firstChat !== undefined && !firstChat.unused && (firstChat.storedAt === undefined || firstChat.storedAt > revision)
}

/** What stores a chat opening created with a later write to it. Null when the character's own chats replaced it or it is gone. */
export async function createdFirstChatUnits(
    reader: Pick<ChatReader, 'readCharacterSummary' | 'queryConversations'>, characterId: string, conversationId: string, besideOthers = false,
): Promise<PersistentUnitMutation[] | null> {
    if (!createdFirstChats.has(conversationId) || !await reader.readCharacterSummary(characterId)) return null
    if (!besideOthers && (await reader.queryConversations({ characterId, order: 'configured', limit: 1 })).items.length > 0) return null
    const { id: _id, message: _message, ...fields } = withShownConversationDefaults(characterId, createFirstChat(conversationId))
    return [
        { key: JSON.stringify(['exists', 'conversation', characterId, conversationId]), type: 'set', value: true },
        ...Object.entries(fields).map(([field, value]): PersistentUnitMutation =>
            ({ key: JSON.stringify(['conversation', characterId, conversationId, field]), type: 'set', value })),
    ]
}

/**
 * Fits a write to what the store holds. The removal of a default that was only shown is left out. A chat opening
 * created is stored with the write, or left out where the character's own chats replaced it and no message would be lost.
 */
export async function fitWriteToStore(
    reader: Pick<ChatReader, 'readCharacter' | 'readCharacterSummary' | 'queryConversations'> & Pick<PersistentRevisionReader, 'readConversationMetadata'>,
    units: PersistentUnitMutation[], messages: WholeMessageIntent[],
): Promise<{ units: PersistentUnitMutation[]; messages: WholeMessageIntent[] }> {
    const written = new Map(units.map(({ key, type }) => [key, type]))
    const reads = new Map<string, Promise<object | undefined>>()
    const readStored = (characterId: string, conversationId?: string) => {
        const key = JSON.stringify([characterId, conversationId])
        if (!reads.has(key)) reads.set(key, conversationId === undefined
            ? reader.readCharacter(characterId).then((found) => found?.value)
            : reader.readConversationMetadata(characterId, conversationId).then((found) => found?.value.conversation))
        return reads.get(key)!
    }
    const kept: { units: PersistentUnitMutation[]; messages: WholeMessageIntent[] } = { units: [], messages: [] }
    const replaced = new Set<string>(), created = new Set<string>()
    const targets = new Map(messages.map(({ characterId, conversationId }) => [conversationId, characterId]))
    for (const { key } of units) {
        const [kind, characterId, conversationId] = JSON.parse(key)
        if (kind === 'conversation') targets.set(conversationId, characterId)
    }
    for (const [conversationId, characterId] of targets) {
        if (!createdFirstChats.has(conversationId) || written.get(JSON.stringify(['exists', 'conversation', characterId, conversationId])) === 'set' ||
            await readStored(characterId, conversationId) || !await readStored(characterId)) continue
        const creation = await createdFirstChatUnits(reader, characterId, conversationId, messages.some((target) => target.conversationId === conversationId && target.messages.length > 0))
        if (!creation) { replaced.add(conversationId); continue }
        created.add(conversationId)
        kept.units.push(...creation.filter(({ key }) => !written.has(key)))
    }
    for (const unit of units) {
        const [kind, characterId, ...path] = JSON.parse(unit.key)
        if (kind === 'conversation' && (replaced.has(path[0]) || created.has(path[0]) && unit.type === 'delete')) continue
        if (unit.type === 'delete' && (kind === 'character' || kind === 'conversation')) {
            const stored = await readStored(characterId, kind === 'conversation' ? path[0] : undefined)
            if (stored && !Object.hasOwn(stored, path[path.length - 1])) continue
        }
        kept.units.push(unit)
    }
    kept.messages = messages.filter(({ conversationId }) => !replaced.has(conversationId))
    return kept
}

/** Has the next save store the chat created on opening, for an operation that needs it stored. Returns whether that is new. */
export function storeFirstChat(characterId: string): boolean {
    const firstChat = firstChats.get(characterId)
    if (!firstChat?.unused) return false
    firstChat.unused = false
    return true
}

/** The same for every character whose chats these units and messages write. */
export function storeWrittenFirstChats(units: readonly PersistentUnitMutation[], messages: readonly { characterId: string }[] = []): boolean {
    const written = new Set(messages.map(({ characterId }) => characterId))
    for (const { key } of units) {
        const [kind, name, id] = JSON.parse(key)
        if (kind === 'conversation') written.add(name)
        else if (kind === 'exists' && name === 'conversation' || kind === 'order' && name === 'conversations') written.add(id)
    }
    return [...written].filter(storeFirstChat).length > 0
}

/** Notes which of the chats opening created a commit stored. From then on only the store tells whether one exists. */
export function noteStoredFirstChats(commit: WorkingSetCommit, revision: DataRevision): void {
    if (createdFirstChats.size === 0) return
    const stored = new Set([
        ...(commit.unitMutations ?? []).flatMap(({ key, type }) => {
            const [kind, scope, , id] = JSON.parse(key)
            return type === 'set' && kind === 'exists' && scope === 'conversation' ? [id] : []
        }),
        ...(commit.conversations ?? []).flatMap((range) => range.type === 'replace-range' ? [range.conversationId] : []),
        ...[commit.addCharacter, commit.replaceCharacter].flatMap((value) => value?.chats.map((chat) => chat.id) ?? []),
    ])
    for (const firstChat of firstChats.values()) {
        if (!createdFirstChats.has(firstChat.id) || !stored.has(firstChat.id)) continue
        firstChat.unused = false
        firstChat.storedAt = revision
    }
    // A character opened again shows another chat than the one that is being stored.
    for (const id of createdFirstChats) if (stored.has(id)) createdFirstChats.delete(id)
}
