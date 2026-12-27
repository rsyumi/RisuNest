import type { ConversationMutation, WorkingSetCommit } from './persistentDataStore'

// Read by no rendered message: what every reply writes, and the character list order.
const ROOT_UNDISPLAYED_FIELDS: ReadonlySet<string> = new Set(['statics', 'characterOrder'])
const CHARACTER_BOOKKEEPING_FIELDS: ReadonlySet<string> = new Set(['lastInteraction', 'reloadKeys', 'chatPage'])
// Written while a reply streams or by memory, and read by no rendered message. Chat variables
// re-render the rows that read them where they are written.
const CONVERSATION_UNDISPLAYED_FIELDS: ReadonlySet<string> = new Set([
    'isStreaming', 'activeStreamingDisplayOptimizationMode', 'lastMemory', 'lastDate', 'rerollRecovery', 'toolCalls',
    'suggestMessages', 'hypaV2Data', 'hypaV3Data', 'supaMemoryData', 'sdData', 'scriptstate',
])
// Membership and order units of these scopes move rows or owners, which navigation handles.
const STRUCTURAL_SCOPES: ReadonlySet<string> = new Set(['conversation', 'conversations', 'character', 'characters', 'plugin-storage'])

export function conversationPatchKeys(conversations: readonly ConversationMutation[]): string[] {
    const keys: string[] = []
    for (const mutation of conversations) {
        if (mutation.type !== 'replace-range' || !mutation.patch) continue
        const { set, delete: removed, scriptstate } = mutation.patch
        for (const key of [...set.map(([name]) => name), ...removed, ...(scriptstate ? ['scriptstate'] : [])]) {
            keys.push(JSON.stringify(['conversation', mutation.characterId, mutation.conversationId, key]))
        }
    }
    return keys
}

/** The unit keys a commit writes, with a replaced record as one key for the whole record. */
export function committedUnitKeys(commit: WorkingSetCommit): string[] {
    const keys = (commit.unitMutations ?? []).map((mutation) => mutation.key)
    if (commit.conversations) keys.push(...conversationPatchKeys(commit.conversations))
    for (const mutation of commit.rootMutations ?? []) keys.push(JSON.stringify(['root', mutation.key]))
    for (const field of Object.keys(commit.root ?? {})) keys.push(JSON.stringify(['root', field]))
    if (commit.replacePresets) keys.push(JSON.stringify(['order', 'presets']))
    for (const detail of [commit.character, ...(commit.characterDetails ?? []), commit.replaceCharacter]) {
        if (detail) keys.push(JSON.stringify(['character', detail.chaId, '']))
    }
    return keys
}

export interface DisplayedConversation {
    readonly characterId: string | null
    readonly conversationId: string | null
}

/**
 * Whether units with these keys can change what the rendered messages of the selected conversation
 * show: settings, presets, personas, modules, variables and toggles, the character's own fields and
 * the conversation's settings such as its author's note. Messages and plugin storage are not included.
 */
export function unitKeysChangeDisplayedData(keys: Iterable<string>, selected: DisplayedConversation): boolean {
    for (const key of keys) {
        const [kind, scope, field, conversationField] = JSON.parse(key) as string[]
        switch (kind) {
            case 'root':
                if (!ROOT_UNDISPLAYED_FIELDS.has(scope)) return true
                break
            case 'character':
                if (scope === selected.characterId && !CHARACTER_BOOKKEEPING_FIELDS.has(field)) return true
                break
            case 'conversation':
                if (scope === selected.characterId && field === selected.conversationId
                    && !CONVERSATION_UNDISPLAYED_FIELDS.has(conversationField)) return true
                break
            case 'exists':
            case 'order':
                if (!STRUCTURAL_SCOPES.has(scope)) return true
                break
            case 'preset':
            case 'preset-protected':
            case 'record':
            case 'persona':
            case 'appearance-preset':
            case 'toggle':
            case 'variable':
                return true
        }
    }
    return false
}
