import type { Chat, character } from './database.svelte'
import type { CharacterDetail, ConversationPage, ConversationQuery, ConversationWindow, ConversationWindowQuery, PersistentRevisionReader, PersistentUnitMutation, Versioned } from './persistentDataStore'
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

const CONVERSATION_DEFAULTS: Readonly<Record<string, unknown>> = { fmIndex: -1, localLore: [] }
const FIRST_CHAT: Readonly<Record<string, unknown>> = { ...CONVERSATION_DEFAULTS, message: [], name: 'Chat 1', note: '', isStreaming: false }

/** By character, the defaults shown since it was opened in this working set and the greeting a chat starts with. */
const shownCharacters = new Map<string, { fields: ReadonlyMap<string, unknown>; greeting: number }>()
/** By character, the ID of the chat created on opening because none was stored, while nothing is in it. */
const unusedFirstChats = new Map<string, string>()
/** The chats of characters that start them with an alternate greeting. The original one is a choice there, not a default. */
const alternateGreetingChats = new Set<string>()

/** A new working set has opened no character yet. */
export function forgetShownDefaults(): void {
    shownCharacters.clear()
    unusedFirstChats.clear()
    alternateGreetingChats.clear()
}

function recordGreeting(character: character): void {
    for (const { id } of character.chats) {
        if (id === undefined) continue
        if ((character.firstMsgIndex ?? -1) === -1) alternateGreetingChats.delete(id)
        else alternateGreetingChats.add(id)
    }
}

/** Records what opening a character filled in over its stored record. */
export function recordShownDefaults(stored: object, storedChats: number, shown: character): void {
    const before = stored as Record<string, unknown>, after = shown as unknown as Record<string, unknown>
    // Opening again keeps the time and the chat of the first opening, or either would look like an edit.
    const openedAt = shownCharacters.get(shown.chaId)?.fields.get('creation_date')
    if (before.creation_date === undefined && openedAt !== undefined) after.creation_date = openedAt
    const firstChat = unusedFirstChats.get(shown.chaId)
    if (storedChats === 0 && firstChat !== undefined && shown.chats.length === 1) shown.chats[0].id = firstChat
    const fields = new Map<string, unknown>()
    for (const field of CHARACTER_FIELDS) {
        if (before[field] === undefined && after[field] !== undefined) fields.set(field, canonicalClone(after[field]))
    }
    shownCharacters.set(shown.chaId, { fields, greeting: shown.firstMsgIndex ?? -1 })
    recordGreeting(shown)
    if (storedChats === 0 && shown.chats.length === 1) unusedFirstChats.set(shown.chaId, shown.chats[0].id)
    else unusedFirstChats.delete(shown.chaId)
}

/** Whether a value the other side of a comparison lacks is only a default shown for it. `components` start a unit key and end with the ID. */
export function isShownDefault(components: readonly string[], field: string, value: unknown): boolean {
    if (components[0] === 'conversation') {
        return Object.hasOwn(CONVERSATION_DEFAULTS, field) && canonicalValuesEqual(CONVERSATION_DEFAULTS[field], value) &&
            !(field === 'fmIndex' && alternateGreetingChats.has(components[components.length - 1]))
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

const createFirstChat = (id: string): Chat => ({ message: [], note: '', name: 'Chat 1', localLore: [], id })

type ChatReader = Pick<PersistentRevisionReader, 'readCharacterSummary' | 'queryConversations' | 'readConversationWindow'>

/** The chat opening created for a character, while the store has none for it. */
async function readUnusedFirstChat(reader: ChatReader, characterId: string, conversationId = unusedFirstChats.get(characterId)): Promise<Versioned<Chat> | null> {
    if (conversationId === undefined || conversationId !== unusedFirstChats.get(characterId)) return null
    const { revision, items } = await reader.queryConversations({ characterId, order: 'configured', limit: 1 })
    if (items.length > 0 || !await reader.readCharacterSummary(characterId)) return null
    return { revision, value: withShownConversationDefaults(characterId, createFirstChat(conversationId)) }
}

/** The chats of a character for callers outside the page, with the one opening created while it is not stored. */
export async function queryShownConversations(reader: ChatReader, input: ConversationQuery): Promise<ConversationPage> {
    const page = await reader.queryConversations(input)
    const first = page.items.length > 0 || input.cursor !== undefined ? null : await readUnusedFirstChat(reader, input.characterId)
    return first ? { ...page, items: [createConversationSummaryFromMetadata(input.characterId, first.value, 0, 0, 0)] } : page
}

export async function readShownConversationWindow(reader: ChatReader, input: ConversationWindowQuery): Promise<Versioned<ConversationWindow> | null> {
    const found = await reader.readConversationWindow(input)
    if (found || input.anchorMessageId !== undefined) return found
    const { characterId, conversationId } = input
    const first = await readUnusedFirstChat(reader, characterId, conversationId)
    return first && { revision: first.revision, value: {
        characterId, conversationId, messages: [], startIndex: 0, endIndex: 0, totalMessages: 0, hasMoreBefore: false, hasMoreAfter: false,
    } }
}

/** A reader for callers outside the page, which gives them an opened character as the page shows it. */
export function readingShownDefaults<Reader extends ChatReader & Pick<PersistentRevisionReader, 'readCharacter' | 'readConversation' | 'readConversationMetadata'>>(reader: Reader): Reader {
    return {
        ...reader,
        async readCharacter(id) {
            const found = await reader.readCharacter(id)
            if (found) fillShownDetail(found.value)
            return found
        },
        async readConversation(characterId, conversationId) {
            const found = await reader.readConversation(characterId, conversationId)
            return found ? { ...found, value: withShownConversationDefaults(characterId, found.value) } : readUnusedFirstChat(reader, characterId, conversationId)
        },
        async readConversationMetadata(characterId, conversationId) {
            const found = await reader.readConversationMetadata(characterId, conversationId)
            if (found) return { ...found, value: { ...found.value, conversation: withShownConversationDefaults(characterId, found.value.conversation) } }
            const first = await readUnusedFirstChat(reader, characterId, conversationId)
            if (!first) return null
            const { message: _message, ...conversation } = first.value
            return { revision: first.revision, value: { characterId, conversationId, conversation, totalMessages: 0 } }
        },
        queryConversations: (input) => queryShownConversations(reader, input),
        readConversationWindow: (input) => readShownConversationWindow(reader, input),
    }
}

/** Shows the defaults of an opened character again after its record or a chat was replaced by the stored one. */
export function restoreShownDefaults(character: character): void {
    if (!shownCharacters.has(character.chaId)) return
    recordGreeting(character)
    fillShownDetail(character)
    const firstChat = unusedFirstChats.get(character.chaId)
    if (firstChat !== undefined && character.chats.length === 0) {
        character.chats.push(createFirstChat(firstChat))
    }
    for (const chat of character.chats) {
        if (isConversationSummaryStub(chat)) continue
        chat.fmIndex ??= character.firstMsgIndex ?? -1
        chat.localLore ??= []
    }
}

/**
 * Whether the only chat of a character is the one opening it created and nothing is in it yet. The
 * character's own chats may still arrive, so it is stored with the first change to it.
 */
export function isUnusedFirstChat(characterId: string, chats: readonly Chat[]): boolean {
    const id = unusedFirstChats.get(characterId)
    if (id === undefined || chats.length === 0) return false
    const created: Readonly<Record<string, unknown>> = { ...FIRST_CHAT, id, fmIndex: shownCharacters.get(characterId)?.greeting ?? -1 }
    if (chats.length === 1 && chats[0].id === id && Object.entries(chats[0]).every(([key, value]) =>
        value === undefined || Object.hasOwn(created, key) && canonicalValuesEqual(created[key], value))) return true
    unusedFirstChats.delete(characterId)
    return false
}

/** Has the next save store the chat created on opening, for an operation that needs it stored. */
export function storeFirstChat(characterId: string): void {
    unusedFirstChats.delete(characterId)
}

/** The same for every character whose chats these units write. */
export function storeWrittenFirstChats(units: readonly PersistentUnitMutation[]): void {
    for (const { key } of units) {
        const [kind, name, id] = JSON.parse(key)
        if (kind === 'conversation') unusedFirstChats.delete(name)
        else if (kind === 'exists' && name === 'conversation' || kind === 'order' && name === 'conversations') unusedFirstChats.delete(id)
    }
}
