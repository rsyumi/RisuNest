import {
    cloneConversationMetadata,
    type ActiveConversationSession,
} from './storage/activeConversationSession'
import type { Chat, Database } from './storage/database.svelte'

type ConversationOwner = Database['characters'][number]

export interface AutoSuggestionRequestIdentity {
    readonly characterId: string
    readonly conversationId: string
    readonly navigationGeneration: number
}

export function isAutoSuggestionRequestIdentityCurrent(
    request: AutoSuggestionRequestIdentity,
    current: AutoSuggestionRequestIdentity | null,
): boolean {
    return current !== null
        && request.characterId === current.characterId
        && request.conversationId === current.conversationId
        && request.navigationGeneration === current.navigationGeneration
}

export function readConversationSuggestions(
    owner: ConversationOwner | undefined,
): string[] | undefined {
    return owner?.chats[owner.chatPage]?.suggestMessages
}

export function writeConversationSuggestions(
    conversation: Chat,
    session: ActiveConversationSession | null,
    suggestions: readonly string[],
): void {
    if (!session) {
        conversation.suggestMessages = [...suggestions]
        return
    }
    const expectedMetadata = cloneConversationMetadata(conversation)
    session.applyOperation({
        expectedVersion: session.version,
        expectedMetadata,
        metadata: {
            ...expectedMetadata,
            suggestMessages: [...suggestions],
        },
    })
}
