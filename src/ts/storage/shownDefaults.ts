import type { Chat, character } from './database.svelte'
import type { CharacterDetail } from './persistentDataStore'
import { canonicalClone, canonicalValuesEqual } from './saveCoordinatorHelpers'
import { isConversationSummaryStub } from './conversationResidency'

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

/** By character, the defaults shown since it was opened in this document. */
const shownCharacters = new Map<string, ReadonlyMap<string, unknown>>()
/** By character, the ID of the chat created on opening because none was stored, while nothing is in it. */
const unusedFirstChats = new Map<string, string>()

/** Records what opening a character filled in over its stored record. */
export function recordShownDefaults(stored: object, storedChats: number, shown: character): void {
    const before = stored as Record<string, unknown>, after = shown as unknown as Record<string, unknown>
    // Opening again keeps the time and the chat of the first opening, or either would look like an edit.
    const openedAt = shownCharacters.get(shown.chaId)?.get('creation_date')
    if (before.creation_date === undefined && openedAt !== undefined) after.creation_date = openedAt
    const firstChat = unusedFirstChats.get(shown.chaId)
    if (storedChats === 0 && firstChat !== undefined && shown.chats.length === 1) shown.chats[0].id = firstChat
    const values = new Map<string, unknown>()
    for (const field of CHARACTER_FIELDS) {
        if (before[field] === undefined && after[field] !== undefined) values.set(field, canonicalClone(after[field]))
    }
    shownCharacters.set(shown.chaId, values)
    if (storedChats === 0 && shown.chats.length === 1) unusedFirstChats.set(shown.chaId, shown.chats[0].id)
    else unusedFirstChats.delete(shown.chaId)
}

/** Whether a value the other side of a comparison lacks is only a default shown for it. `components` start a unit key. */
export function isShownDefault(components: readonly string[], field: string, value: unknown): boolean {
    if (components[0] === 'conversation') {
        return Object.hasOwn(CONVERSATION_DEFAULTS, field) && canonicalValuesEqual(CONVERSATION_DEFAULTS[field], value)
    }
    const values = components[0] === 'character' ? shownCharacters.get(components[1]) : undefined
    return values?.has(field) === true && canonicalValuesEqual(values.get(field), value)
}

export function hasShownDefaults(characterId: string): boolean {
    return (shownCharacters.get(characterId)?.size ?? 0) > 0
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
    for (const [field, value] of shownCharacters.get(detail.chaId) ?? []) {
        if (target[field] === undefined) target[field] = canonicalClone(value)
    }
}

/** The metadata of an opened character's chat with the defaults its readers expect. */
export function withShownConversationDefaults<T extends Pick<Partial<Chat>, 'fmIndex' | 'localLore'>>(
    character: Pick<character, 'chaId' | 'firstMsgIndex'> | null, conversation: T,
): T {
    if (!character || !shownCharacters.has(character.chaId)) return conversation
    return { ...conversation, fmIndex: conversation.fmIndex ?? character.firstMsgIndex ?? -1, localLore: conversation.localLore ?? [] }
}

/** Shows the defaults of an opened character again after its record or a chat was replaced by the stored one. */
export function restoreShownDefaults(character: character): void {
    if (!shownCharacters.has(character.chaId)) return
    fillShownDetail(character)
    const firstChat = unusedFirstChats.get(character.chaId)
    if (firstChat !== undefined && character.chats.length === 0) {
        character.chats.push({ message: [], note: '', name: 'Chat 1', localLore: [], id: firstChat })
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
    if (chats.length === 1 && chats[0].id === id && Object.entries(chats[0]).every(([key, value]) => key === 'id' ||
        value === undefined || Object.hasOwn(FIRST_CHAT, key) && canonicalValuesEqual(FIRST_CHAT[key], value))) return true
    unusedFirstChats.delete(characterId)
    return false
}

/** Has the next save store the chat created on opening, for an operation that needs it stored. */
export function storeFirstChat(characterId?: string): void {
    if (characterId === undefined) unusedFirstChats.clear()
    else unusedFirstChats.delete(characterId)
}
