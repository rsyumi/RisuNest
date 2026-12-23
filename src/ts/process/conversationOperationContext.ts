import { draftVariables, variableMap } from '../storage/selectedConversationLifecycle'
import { safeStructuredClone } from '../safeStructuredClone'
import {
    ActiveConversationSession,
    captureConversationMetadata,
    conversationContentMetadataEqual,
    conversationMetadataEqual,
    ConversationSessionStaleError,
    MessageLocatorMismatchError,
    requireCurrentConversationSession,
    type ActiveConversationPin,
    type ConversationMetadata,
    type ConversationPosition,
    type MessageLocator,
    VARIABLE_METADATA_KEYS,
} from '../storage/activeConversationSession'
import type { Chat, Database, Message } from '../storage/database.svelte'
import { withOwnRerollWrites } from '../responseVariants'
import { isGenerationOutputObserver } from './generationOutputPhase'
import {
    collectFollowEdits,
    followRanges,
    hasFollowShape,
    resolveFollowEdits,
} from '../storage/messageFollowEdits'
import type { WindowedConversationMutationController } from '../storage/activeWorkingSet.svelte'
import { CONVERSATION_RANGE_MAX_LIMIT } from '../storage/persistentDataStore'

export type ConversationOperationMode = 'prefetched' | 'compatibility'

/** Only a successfully committed operation can advance a caller's captured target. */
export interface ConversationOperationCommit {
    follows(session: ActiveConversationSession | null, version: number | null, chat: Chat): boolean
    mapSessionIndex?(index: number): number | null
    remapWindowTarget?(controller: WindowedConversationMutationController, message: Message): number | null
}

export type ConversationCommitObserver = (commit: ConversationOperationCommit) => void

/** Runs a write to the conversation of `session` and reports what it committed. */
export function reportConversationWrite<T>(
    session: ActiveConversationSession | null,
    onCommitted: ConversationCommitObserver | undefined,
    write: () => T,
): T {
    if (!session || !onCommitted) return write()
    const baseVersion = session.version
    const oldest = session.generationInvalidationVersion
    const result = write()
    const version = session.version
    if (version !== baseVersion) onCommitted({
        follows: (current, previousVersion, chat) =>
            current === session &&
            previousVersion !== null &&
            previousVersion >= oldest &&
            previousVersion <= baseVersion &&
            session.isActive &&
            session.version === version &&
            session.materializeCompatibilityArray() === chat.message,
    })
    return result
}

export interface ConversationOperationCommitOptions {
    origin?: 'display'
    /** Chat variables written with the operation, applied over the session's current values. */
    variables?: ReadonlyMap<string, string>
    /**
     * Commits onto a conversation whose content changed since the copy, when the result only
     * changed fields of the messages it started from and added messages at the end.
     */
    follow?: boolean
}

export interface ConversationReplaceRangeBatchEntry {
    type: 'replace-range'
    startIndex: number
    deleteCount: number
    messages: Message[]
    position: ConversationPosition
}

export interface ConversationMetadataBatchEntry {
    type: 'update-metadata'
    metadata: ConversationMetadata
}

export type ConversationMutationBatch = readonly (
    | ConversationReplaceRangeBatchEntry
    | ConversationMetadataBatchEntry
)[]

const CONVERSATION_OPERATION_PREFETCH_MAX_BYTES = 4 * 1024 * 1024

function exceedsCloneBudget(value: unknown, maxBytes: number): boolean {
    let bytes = 0
    const seen = new WeakSet<object>()
    const visit = (current: unknown): boolean => {
        if (typeof current === 'string') {
            bytes += current.length * 2
            return bytes > maxBytes
        }
        if (typeof current === 'number' || typeof current === 'bigint') bytes += 8
        else if (typeof current === 'boolean') bytes += 4
        else if (current === null || current === undefined) bytes += 1
        else if (typeof current === 'object') {
            if (seen.has(current)) return false
            seen.add(current)
            for (const [key, child] of Object.entries(current)) {
                bytes += key.length * 2
                if (bytes > maxBytes || visit(child)) return true
            }
        }
        return bytes > maxBytes
    }
    return visit(value)
}

export function valuesEqual(left: unknown, right: unknown): boolean {
    if (Object.is(left, right)) return true
    if (typeof left !== typeof right || left === null || right === null) return false
    if (Array.isArray(left) || Array.isArray(right)) {
        if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
            return false
        }
        return left.every((value, index) => valuesEqual(value, right[index]))
    }
    if (typeof left !== 'object') return false
    const leftRecord = left as Record<string, unknown>
    const rightRecord = right as Record<string, unknown>
    const leftKeys = Object.keys(leftRecord)
    const rightKeys = Object.keys(rightRecord)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) =>
        Object.prototype.hasOwnProperty.call(rightRecord, key) &&
        valuesEqual(leftRecord[key], rightRecord[key]),
    )
}

/** `database` with the given conversation in place of the stored one, without copying either. */
export function createConversationDatabaseView(
    database: Database,
    characterId: string,
    conversationId: string,
    chat: Chat,
): Database {
    const characterIndex = database.characters.findIndex(
        (character) => character.chaId === characterId,
    )
    if (characterIndex === -1) return database

    const character = database.characters[characterIndex]
    const conversationIndex = character.chats.findIndex(
        (conversation) => conversation.id === conversationId,
    )
    if (conversationIndex === -1) return database

    const characters = database.characters.slice()
    const chats = character.chats.slice()
    chats[conversationIndex] = chat
    characters[characterIndex] = {
        ...character,
        chats,
    }
    return {
        ...database,
        characters,
    }
}

/**
 * A copy of the conversation an operation edits while it awaits. Variable-only commits
 * made meanwhile keep it current: its commit writes only the variables it changed.
 */
export class ConversationOperationContext {
    readonly chat: Chat
    readonly mode: ConversationOperationMode

    readonly baseVersion: number
    private readonly originalMetadata: ConversationMetadata
    private readonly originalMessages: Message[]
    private readonly sourceMessages: Message[]
    private readonly sourceMessageIdentities: readonly Message[]
    private readonly pin: ActiveConversationPin
    private readonly precedingGenerationVersion: number
    private released = false

    get characterId(): string {
        return this.session.characterId
    }

    get conversationId(): string {
        return this.session.conversationId
    }

    constructor(
        private readonly session: ActiveConversationSession,
        private readonly sourceChat: Chat,
        readonly onCommitted?: ConversationCommitObserver,
    ) {
        if (session.materializeCompatibilityArray() !== sourceChat.message) {
            throw new Error(
                'Conversation operation source is not the active session chat',
            )
        }

        this.baseVersion = session.version
        this.precedingGenerationVersion = session.generationInvalidationVersion
        this.sourceMessages = sourceChat.message
        this.sourceMessageIdentities = [...sourceChat.message]
        const totalMessages = session.totalMessages
        const pinReason =
            totalMessages <= CONVERSATION_RANGE_MAX_LIMIT &&
            !exceedsCloneBudget(
                { ...sourceChat, scriptstate: undefined },
                CONVERSATION_OPERATION_PREFETCH_MAX_BYTES,
            )
                ? 'transaction'
                : 'compatibility'
        this.mode = pinReason === 'transaction' ? 'prefetched' : 'compatibility'
        this.pin = session.acquirePin(pinReason)

        const compatibilitySnapshot =
            this.mode === 'compatibility'
                ? session.materializeCompatibilitySnapshot()
                : null
        try {
            const messages =
                totalMessages === 0
                    ? []
                    : this.mode === 'prefetched'
                      ? session.readRange(0, totalMessages).messages
                      : compatibilitySnapshot!.takeMessages()
            this.requireContentUnchanged()
            this.originalMessages = messages
            this.originalMetadata = captureConversationMetadata(sourceChat)
            const { scriptstate, ...fields } = this.originalMetadata
            this.chat = {
                ...safeStructuredClone(fields),
                ...(scriptstate !== undefined && { scriptstate: variableMap(scriptstate) ? draftVariables(scriptstate) : safeStructuredClone(scriptstate) }),
                message: safeStructuredClone(messages),
            } as unknown as Chat
        } catch (error) {
            this.pin.release()
            this.released = true
            throw error
        } finally {
            compatibilitySnapshot?.dispose()
        }
    }

    createDatabaseView(database: Database): Database {
        return createConversationDatabaseView(
            database,
            this.session.characterId,
            this.session.conversationId,
            this.chat,
        )
    }

    hasPendingMutations(): boolean {
        this.assertOpen()
        return !valuesEqual(this.originalMessages, this.chat.message) ||
            !conversationMetadataEqual(
                this.originalMetadata,
                this.committedMetadata(),
            )
    }

    hasPendingMetadataMutations(): boolean {
        this.assertOpen()
        return !conversationMetadataEqual(
            this.originalMetadata,
            this.committedMetadata(),
        )
    }

    adoptMessageId(locator: MessageLocator, messageId: string): void {
        this.assertOpen()
        if (!messageId) throw new Error('Cannot adopt an empty message ID')
        this.requireContentUnchanged()
        const absoluteIndex = this.session.resolveLocator(locator)
        const liveMessage = this.session.resolveMessage(locator)
        if (liveMessage.chatId !== messageId) {
            throw new MessageLocatorMismatchError(
                'Prompt message ID no longer matches its locator',
            )
        }
        const originalMessage = this.originalMessages[absoluteIndex]
        const projectedMessage = this.chat.message[absoluteIndex]
        if (!originalMessage) {
            throw new MessageLocatorMismatchError(
                'Prompt message ID is outside the operation baseline',
            )
        }
        if (originalMessage.chatId === messageId) return
        if (
            this.chat.message.length !== this.originalMessages.length ||
            !projectedMessage ||
            !valuesEqual(originalMessage, projectedMessage)
        ) {
            throw new MessageLocatorMismatchError(
                'Prompt message ID cannot be projected after a structural mutation',
            )
        }
        if (originalMessage.chatId || (
            projectedMessage.chatId && projectedMessage.chatId !== messageId
        )) {
            throw new MessageLocatorMismatchError(
                'Prompt message ID changed from a non-empty baseline',
            )
        }
        const expectedLiveMessage = {
            ...safeStructuredClone(originalMessage),
            chatId: messageId,
        }
        if (!valuesEqual(expectedLiveMessage, liveMessage)) {
            throw new MessageLocatorMismatchError(
                'Prompt message changed while adopting its generated ID',
            )
        }
        originalMessage.chatId = messageId
        projectedMessage.chatId = messageId
    }

    collectMutationBatch(
        variables?: ReadonlyMap<string, string>,
    ): ConversationMutationBatch {
        this.assertOpen()
        this.requireContentUnchanged()
        const liveMessages = this.session.materializeCompatibilityArray()
        if (
            liveMessages !== this.sourceMessages ||
            liveMessages.length !== this.sourceMessageIdentities.length ||
            liveMessages.some(
                (message, index) => message !== this.sourceMessageIdentities[index],
            ) ||
            !valuesEqual(this.originalMessages, liveMessages)
        ) {
            throw new MessageLocatorMismatchError(
                'Conversation operation baseline changed without a session command',
            )
        }
        if (!conversationContentMetadataEqual(
            this.originalMetadata,
            this.sourceChatMetadata(),
        )) {
            throw new MessageLocatorMismatchError(
                'Conversation operation metadata baseline changed',
            )
        }
        const nextMessages = this.chat.message
        const batch: (
            | ConversationReplaceRangeBatchEntry
            | ConversationMetadataBatchEntry
        )[] = []
        let startIndex = 0
        while (
            startIndex < this.originalMessages.length &&
            startIndex < nextMessages.length &&
            valuesEqual(this.originalMessages[startIndex], nextMessages[startIndex])
        ) {
            startIndex += 1
        }

        if (
            startIndex !== this.originalMessages.length ||
            startIndex !== nextMessages.length
        ) {
            let originalEnd = this.originalMessages.length
            let nextEnd = nextMessages.length
            while (
                originalEnd > startIndex &&
                nextEnd > startIndex &&
                valuesEqual(this.originalMessages[originalEnd - 1], nextMessages[nextEnd - 1])
            ) {
                originalEnd -= 1
                nextEnd -= 1
            }

            batch.push({
                type: 'replace-range',
                startIndex,
                deleteCount: originalEnd - startIndex,
                messages: safeStructuredClone(nextMessages.slice(startIndex, nextEnd)),
                position: this.session.positionAt(startIndex),
            })
        }

        const metadata = this.committedMetadata(variables)
        if (!conversationMetadataEqual(this.originalMetadata, metadata)) {
            batch.push({
                type: 'update-metadata',
                metadata,
            })
        }
        return batch
    }

    private requireContentUnchanged(): void {
        if (!this.session.isContentUnchangedSince(this.baseVersion)) {
            throw new ConversationSessionStaleError(
                this.baseVersion,
                this.session.version,
            )
        }
    }

    private sourceChatMetadata(): ConversationMetadata {
        const { message: _messages, ...metadata } = this.sourceChat
        return metadata
    }

    private committedMetadata(
        variables?: ReadonlyMap<string, string>,
    ): ConversationMetadata {
        const { message: _messages, ...metadata } = this.chat
        if (variables?.size) {
            const state = draftVariables(variableMap(metadata.scriptstate) ? metadata.scriptstate : {})
            for (const [key, value] of variables) state['$' + key] = value
            metadata.scriptstate = state as Chat['scriptstate']
        }
        return metadata
    }

    /**
     * The baseline the session diffs a commit against. Written variables are compared
     * with their live values, so each one lands even if another commit changed it meanwhile.
     */
    private commitBaseline(
        variables?: ReadonlyMap<string, string>,
    ): ConversationMetadata {
        if (!variables?.size) return this.originalMetadata
        const scriptstate = draftVariables((this.originalMetadata.scriptstate ?? {}) as Record<string, unknown>)
        for (const key of variables.keys()) {
            const live = this.session.readChatVariable(key)
            if (live === undefined) delete scriptstate['$' + key]
            else scriptstate['$' + key] = live
        }
        return { ...this.originalMetadata, scriptstate }
    }

    private withOwnWrites(
        metadata: ConversationMetadata, before: readonly Message[], after: readonly Message[],
    ): ConversationMetadata {
        return isGenerationOutputObserver(this.onCommitted) ? withOwnRerollWrites(metadata, before, after) : metadata
    }

    commit(
        currentSession: ActiveConversationSession | null,
        options: ConversationOperationCommitOptions = {},
    ): ConversationMutationBatch {
        try {
            requireCurrentConversationSession(this.session, currentSession)
            if (options.follow && !this.session.isContentUnchangedSince(this.baseVersion)) {
                return this.commitFollowing(options)
            }
            const batch = this.collectMutationBatch(options.variables)
            const range = batch.find(
                (mutation): mutation is ConversationReplaceRangeBatchEntry =>
                    mutation.type === 'replace-range',
            )
            const preCommitVersion = this.session.version
            this.session.applyOperation({
                ...(options.origin ? { origin: options.origin } : {}),
                expectedVersion: this.baseVersion,
                expectedMetadata: this.commitBaseline(options.variables),
                metadata: this.withOwnWrites(
                    this.committedMetadata(options.variables),
                    range ? this.originalMessages.slice(range.startIndex, range.startIndex + range.deleteCount) : [],
                    range?.messages ?? [],
                ),
                ...(range === undefined
                    ? {}
                    : {
                          range: {
                              position: range.position,
                              deleteCount: range.deleteCount,
                              messages: range.messages,
                          },
                      }),
            })
            this.reportCommit(preCommitVersion)
            return batch
        } finally {
            this.release()
        }
    }

    /**
     * Applies the result to the conversation as it is now: each changed field goes onto the
     * current message with that ID, added messages go after its last message, and changed
     * metadata fields go over their current values. An edit whose message is gone is dropped.
     */
    private commitFollowing(options: ConversationOperationCommitOptions): ConversationMutationBatch {
        this.assertOpen()
        const result = this.chat.message
        if (!hasFollowShape(this.originalMessages, result)) this.requireContentUnchanged()
        const live = this.session.materializeCompatibilityArray()
        if (live !== this.sourceChat.message) {
            throw new MessageLocatorMismatchError(
                'Conversation operation baseline changed without a session command',
            )
        }
        const follow = collectFollowEdits(this.originalMessages, result)
        const edits = resolveFollowEdits(this.originalMessages, live, follow.edits)
        const ranges = followRanges(
            live,
            edits,
            follow.appended,
            (index) => this.session.positionAt(index),
        )
        const { expected, metadata: following } = this.followingMetadata(options.variables)
        const metadata = this.withOwnWrites(
            following, edits.map(({ index }) => live[index]), edits.map(({ message }) => message),
        )
        const preCommitVersion = this.session.version
        const continuation = this.session.generationInvalidationVersion
        this.session.applyOperation({
            ...(options.origin ? { origin: options.origin } : {}),
            expectedVersion: preCommitVersion,
            expectedMetadata: expected,
            metadata,
            ranges,
        })
        if (this.session.version !== preCommitVersion) this.reportCommit(preCommitVersion, continuation)
        return [
            ...ranges.map((range): ConversationReplaceRangeBatchEntry => ({
                type: 'replace-range',
                startIndex: range.position.absoluteIndex,
                deleteCount: range.deleteCount,
                messages: range.messages,
                position: range.position,
            })),
            ...(conversationMetadataEqual(expected, metadata)
                ? []
                : [{ type: 'update-metadata' as const, metadata }]),
        ]
    }

    /**
     * The conversation's current metadata as the commit baseline, and the same metadata with the
     * fields this operation changed. Variable maps keep the operation's own baseline, which the
     * session merges per key.
     */
    private followingMetadata(variables?: ReadonlyMap<string, string>): {
        expected: ConversationMetadata
        metadata: ConversationMetadata
    } {
        const current: ConversationMetadata = {}
        for (const [key, value] of Object.entries(this.sourceChat)) {
            if (key !== 'message') current[key] = value
        }
        const baseline = this.commitBaseline(variables)
        const result = this.committedMetadata(variables)
        const expected = { ...current }
        const metadata = { ...current }
        const variableMaps: readonly string[] = VARIABLE_METADATA_KEYS
        for (const key of new Set([...Object.keys(baseline), ...Object.keys(result)])) {
            if (variableMaps.includes(key)) {
                if (Object.hasOwn(baseline, key)) expected[key] = baseline[key]
                else delete expected[key]
            } else if (valuesEqual(baseline[key], result[key])) continue
            if (Object.hasOwn(result, key)) metadata[key] = result[key]
            else delete metadata[key]
        }
        return { expected, metadata }
    }

    commitMetadata(
        currentSession: ActiveConversationSession | null,
        variables?: ReadonlyMap<string, string>,
        follow = false,
    ): ConversationMutationBatch {
        try {
            requireCurrentConversationSession(this.session, currentSession)
            if (follow && !this.session.isContentUnchangedSince(this.baseVersion)) {
                const { expected, metadata } = this.followingMetadata(variables)
                const preCommitVersion = this.session.version
                const continuation = this.session.generationInvalidationVersion
                this.session.applyOperation({
                    expectedVersion: preCommitVersion,
                    expectedMetadata: expected,
                    metadata,
                })
                if (this.session.version !== preCommitVersion) this.reportCommit(preCommitVersion, continuation)
                return conversationMetadataEqual(expected, metadata) ? [] : [{ type: 'update-metadata', metadata }]
            }
            this.requireContentUnchanged()
            const currentMetadata = this.sourceChatMetadata()
            if (
                !conversationContentMetadataEqual(
                    this.originalMetadata,
                    currentMetadata,
                )
            ) {
                throw new MessageLocatorMismatchError(
                    'Conversation operation metadata baseline changed',
                )
            }
            const metadata = this.committedMetadata(variables)
            const batch: ConversationMutationBatch = conversationMetadataEqual(
                this.originalMetadata,
                metadata,
            )
                ? []
                : [{ type: 'update-metadata', metadata }]
            const preCommitVersion = this.session.version
            this.session.applyOperation({
                expectedVersion: this.baseVersion,
                expectedMetadata: this.commitBaseline(variables),
                metadata,
            })
            this.reportCommit(preCommitVersion)
            return batch
        } finally {
            this.release()
        }
    }

    /** Reports what a command of this operation's script writes to the stored conversation, as a commit reports its own change. */
    reportWrite(write: () => void): void {
        const preCommitVersion = this.session.version
        const continuation = this.session.generationInvalidationVersion
        write()
        if (this.session.version !== preCommitVersion) this.reportCommit(preCommitVersion, continuation)
    }

    /**
     * `preCommitVersion` may be past the base: variable-only commits do not change what a caller holds.
     * A caller that did not adopt another writer's change the commit was applied over does not adopt it either.
     */
    private reportCommit(preCommitVersion: number, continuation = this.precedingGenerationVersion): void {
        const version = this.session.version
        const oldest = Math.max(this.precedingGenerationVersion, continuation)
        this.onCommitted?.({
            follows: (session, previousVersion, chat) =>
                session === this.session &&
                previousVersion !== null &&
                previousVersion >= oldest &&
                previousVersion <= preCommitVersion &&
                chat === this.sourceChat &&
                session.isActive &&
                session.version === version &&
                session.materializeCompatibilityArray() === chat.message,
        })
    }

    release(): void {
        if (this.released) return
        this.released = true
        this.pin.release()
    }

    private assertOpen(): void {
        if (this.released) throw new Error('Conversation operation context is released')
    }
}

export function createConversationOperationContext(
    session: ActiveConversationSession,
    sourceChat: Chat,
    onCommitted?: ConversationCommitObserver,
): ConversationOperationContext {
    return new ConversationOperationContext(session, sourceChat, onCommitted)
}
