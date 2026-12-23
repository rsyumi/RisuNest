import type { Chat, character } from './database.svelte'
import type { ConversationMetadataPatch, ConversationMutation, PersistentUnitMutation } from './persistentDataStore'
import { captureVariables, variableMap, variableEdits } from './selectedConversationLifecycle'
import { canonicalClone, canonicalValuesEqual, messageReplaceRange, requiresWholeObjectCapture } from './saveCoordinatorHelpers'
import { isConversationSummaryStub } from './conversationResidency'
import { captureEntryValue } from './entryBaselines'
import { isShownDefault, isUnusedFirstChat } from './shownDefaults'

type CompleteCharacter = character

export function diffFields(
    components: string[], beforeValue: object, afterValue: object,
    excluded: ReadonlySet<string> = new Set(),
): PersistentUnitMutation[] {
    const before = beforeValue as Record<string, unknown>, after = afterValue as Record<string, unknown>
    const mutations: PersistentUnitMutation[] = []
    for (const field of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (excluded.has(field) || before[field] === after[field]) continue
        if (canonicalValuesEqual(before[field], after[field])) continue
        // A default shown over an absent field is not a change in either direction.
        if (before[field] === undefined ? isShownDefault(components, field, after[field])
            : after[field] === undefined && isShownDefault(components, field, before[field])) continue
        const key = JSON.stringify([...components, field])
        mutations.push(!Object.hasOwn(after, field) || after[field] === undefined
            ? { key, type: 'delete' } : { key, type: 'set', value: canonicalClone(after[field]) })
    }
    return mutations
}

export function conversationPatch(before: { scriptstate?: unknown }, after: { id?: string; scriptstate?: unknown }): ConversationMetadataPatch | undefined {
    const patch: ConversationMetadataPatch = { set: [], delete: [] }
    for (const change of diffFields(['conversation', after.id ?? ''], before, after, new Set(['message', 'id', 'scriptstate']))) {
        const [, , field] = JSON.parse(change.key)
        if (change.type === 'delete') patch.delete.push(field)
        else patch.set.push([field, change.value])
    }
    const old = before.scriptstate, next = after.scriptstate
    if (old !== next) {
        if (variableMap(next) && (variableMap(old) || old === undefined)) {
            const edits = variableEdits(variableMap(old) ? old : {}, next)
            if (old === undefined || edits.set.length || edits.delete.length) patch.scriptstate = edits
        } else if (next === undefined) patch.delete.push('scriptstate')
        else if (!canonicalValuesEqual(old, next)) patch.set.push(['scriptstate', canonicalClone(next)])
    }
    return patch.set.length || patch.delete.length || patch.scriptstate ? patch : undefined
}

/** What a save compares a chat of the page with. A summary holds none of the chat's own content. */
export function captureMaterializedConversation(chat: Chat): Chat {
    const withoutMessages = isConversationSummaryStub(chat) || !Object.prototype.propertyIsEnumerable.call(chat, 'message')
    if (requiresWholeObjectCapture(chat, withoutMessages ? new Set(['message']) : undefined)) return canonicalClone(chat)
    return Object.fromEntries(Object.keys(chat)
        .filter((key) => chat[key] !== undefined && (key !== 'message' || !withoutMessages))
        .map((key) => [key, key === 'message'
            ? chat.message.map((message, index) => captureEntryValue(String(index), message))
            : key === 'scriptstate' ? captureVariables(chat) : canonicalClone(chat[key])])) as Chat
}

export function captureMaterializedCharacter(value: CompleteCharacter): CompleteCharacter {
    if (requiresWholeObjectCapture(value)) return canonicalClone(value)
    const result = Object.fromEntries(Object.keys(value).filter((key) => key !== 'chats' && value[key] !== undefined)
        .map((key) => [key, canonicalClone(value[key])])) as CompleteCharacter
    result.chats = isUnusedFirstChat(value.chaId, value.chats) ? [] : value.chats.map(captureMaterializedConversation)
    return result
}

export function diffMaterializedCharacter(before: CompleteCharacter, after: CompleteCharacter): {
    unitMutations: PersistentUnitMutation[]; conversations: ConversationMutation[]
} {
    const unitMutations = diffFields(['character', after.chaId], before, after,
        new Set(['chats', 'chaId', 'chatFolders']))

    const conversations: ConversationMutation[] = []
    const previous = new Map(before.chats.map((chat) => [chat.id, chat]))
    for (const [index, chat] of after.chats.entries()) {
        if (!chat.id) throw new TypeError('Conversation requires a stable ID')
        const old = previous.get(chat.id)
        if (!old) {
            if (!Object.hasOwn(chat, 'message')) throw new TypeError('New conversation requires messages')
            const { message, ...conversation } = chat
            conversations.push({ type: 'replace-range', characterId: after.chaId, conversationId: chat.id,
                start: 0, deleteCount: 0, messages: message, conversation, configuredIndex: index })
            continue
        }
        let patch = conversationPatch(old, chat)
        if (patch && !patch.scriptstate && !patch.delete.includes('scriptstate') && !patch.set.some(([key]) => key === 'scriptstate')) {
            const unitKey = (field: string) => JSON.stringify(['conversation', after.chaId, chat.id, field])
            for (const [field, value] of patch.set) unitMutations.push({ type: 'set', key: unitKey(field), value })
            for (const field of patch.delete) unitMutations.push({ type: 'delete', key: unitKey(field) })
            patch = undefined
        }
        if (chat.message !== old.message && Object.hasOwn(chat, 'message') && Object.hasOwn(old, 'message')) {
            const range = messageReplaceRange(old.message, chat.message)
            if (range.deleteCount || range.messages.length || patch) {
                conversations.push({ type: 'replace-range', characterId: after.chaId, conversationId: chat.id, ...range, ...(patch && { patch }) })
            }
        } else if (patch) {
            conversations.push({ type: 'replace-range', characterId: after.chaId, conversationId: chat.id, start: 0, deleteCount: 0, messages: [], patch })
        }
    }
    const nextIds = new Set(after.chats.map((chat) => chat.id))
    for (const old of before.chats) if (!nextIds.has(old.id)) {
        conversations.push({ type: 'delete', characterId: after.chaId, conversationId: old.id })
    }
    const orderValue = (value: CompleteCharacter) => ({ ids: value.chats.map((chat) => chat.id), folders: value.chatFolders ?? [] })
    if (!canonicalValuesEqual(orderValue(before), orderValue(after))) {
        unitMutations.push({ key: JSON.stringify(['order', 'conversations', after.chaId]), type: 'set', value: orderValue(after) })
    }
    return { unitMutations, conversations }
}

export const recordCollections = new Map([
    ['modules', 'id'], ['plugins', 'name'], ['loadouts', 'id'], ['customModels', 'id'],
])

export function diffRecordCollection(collection: string, before: unknown[], after: unknown[]): PersistentUnitMutation[] {
    const identity = recordCollections.get(collection)
    if (!identity) throw new TypeError('Unknown record collection')
    const index = (values: unknown[]) => new Map(values.map((value) => {
        const id = (value as Record<string, unknown>)[identity]
        if (typeof id !== 'string' || !id) throw new TypeError(`${collection} requires stable IDs`)
        return [id, value] as const
    }))
    const previous = index(before), next = index(after)
    if (previous.size !== before.length || next.size !== after.length) throw new TypeError('Duplicate record ID')
    const mutations: PersistentUnitMutation[] = []
    for (const id of new Set([...previous.keys(), ...next.keys()])) {
        // Captured records keep unchanged members as the same object.
        if (previous.get(id) === next.get(id)) continue
        if (canonicalValuesEqual(previous.get(id) ?? null, next.get(id) ?? null)) continue
        if (collection !== 'plugins' && previous.has(id) !== next.has(id)) mutations.push(next.has(id)
            ? { key: JSON.stringify(['exists', collection, id]), type: 'set', value: true }
            : { key: JSON.stringify(['exists', collection, id]), type: 'delete' })
        mutations.push(next.has(id) ? { key: JSON.stringify(['record', collection, id]), type: 'set', value: next.get(id) }
            : { key: JSON.stringify(['record', collection, id]), type: 'delete' })
    }
    if (!canonicalValuesEqual([...previous.keys()], [...next.keys()])) {
        mutations.push({ key: JSON.stringify(['order', collection]), type: 'set', value: [...next.keys()] })
    }
    return mutations
}

export const CHARACTER_SHARED_FIELDS: ReadonlySet<string> = new Set(['statics', 'additionalAssets', 'additionalData', 'additionalText', 'alternateGreetings', 'backgroundCSS', 'backgroundHTML', 'bias', 'ccAssets', 'characterVersion', 'coldStoragedChats', 'coldstorage', 'creation_date', 'creator', 'creatorNotes', 'customModuleToggle', 'customscript', 'defaultVariables', 'depth_prompt', 'desc', 'doNotChangeSeperateModels', 'emotionImages', 'escapeOutput', 'exampleMessage', 'extentions', 'firstMessage', 'firstMsgIndex', 'fishSpeechConfig', 'globalLore', 'gptSoVitsConfig', 'hfTTS', 'hideChatIcon', 'image', 'imported', 'inlayViewScreen', 'largePortrait', 'license', 'loreExt', 'lorePlus', 'loreSettings', 'lowLevelAccess', 'modification_date', 'moduleNamespace', 'modules', 'naittsConfig', 'name', 'newGenData', 'nickname', 'notes', 'oaiTTSConfig', 'oaiVoice', 'onboarding', 'personality', 'postHistoryInstructions', 'prebuiltAssetCommand', 'prebuiltAssetExclude', 'prebuiltAssetStyle', 'private', 'realmId', 'removedQuotes', 'replaceGlobalNote', 'scenario', 'scriptstate', 'sdData', 'source', 'suggestMessages', 'supaMemory', 'systemPrompt', 'tags', 'translatorNote', 'trashTime', 'triggerscript', 'ttsMode', 'ttsReadOnlyQuoted', 'ttsSpeech', 'utilityBot', 'viewScreen', 'virtualscript', 'vits', 'voicevoxConfig'])
export const CONVERSATION_SHARED_FIELDS: ReadonlySet<string> = new Set(['GLGlobalVariables', 'authorNotePreset', 'bindedPersona', 'bookmarkNames', 'bookmarks', 'fmIndex', 'folderId', 'hypaV2Data', 'hypaV3Data', 'lastDate', 'lastMemory', 'localLore', 'modules', 'name', 'note', 'onboardingDone', 'promptPresetId', 'rerollRecovery', 'savedToggleValues', 'scriptstate', 'sdData', 'suggestMessages', 'supaMemoryData', 'toolCalls', 'useLocallySetGlobalVariables'])
