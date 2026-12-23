import {
    MessageLocatorMismatchError,
    requireCurrentConversationSession,
    type ActiveConversationSession,
    captureConversationMetadata,
} from '../storage/activeConversationSession'
import { draftVariables, variableMap } from '../storage/selectedConversationLifecycle'
import type { Chat, Database, Message } from '../storage/database.svelte'
import {
    changedMessageFields,
    createFollowLocator,
    followRanges,
    withMessageFields,
} from '../storage/messageFollowEdits'
import { peekActiveConversationSession } from '../storage/persistentDataRuntime.svelte'
import { safeStructuredClone } from '../safeStructuredClone'
import { parseKeyValue } from '../util'
import { withOwnRerollWrites } from '../responseVariants'
import { isGenerationOutputObserver } from './generationOutputPhase'
import { getHistoryMessageAt } from './historyWindowIndex'
import { noteChatVariableRead } from './scriptVariableReads'
import {
    createConversationDatabaseView,
    createConversationOperationContext,
    valuesEqual,
    type ConversationCommitObserver,
    type ConversationOperationContext,
} from './conversationOperationContext'

export interface ScriptConversationAccessOptions {
    session: ActiveConversationSession
    /** The live conversation object the session owns. */
    chat: Chat
    /** Resolves character and template default variables. */
    database: Database
    characterId: string
    onCommitted?: ConversationCommitObserver
    /** Display listeners commit with display origin, which keeps rendered rows valid. */
    origin?: 'display'
    /**
     * Called with the changed keys after each commit that changes chat variables.
     * Rendered rows keep their output across those commits unless a message they show changed.
     */
    onVariablesCommitted?: (keys: readonly string[]) => void
}

interface EditedMessage {
    /** The live message the copy stands for. */
    base: Message
    draft: Message
    /** The fields the script changed before the copy last moved onto a newer message. */
    readonly carried: Set<string>
}

/** Message field edits and appends, kept apart from the live conversation until the commit. */
interface MessageEditSet {
    /** The session versions the view shows. */
    version: number
    messageVersion: number
    /** The live messages, with copies in place of the edited ones and the appended ones after them. */
    readonly chat: Chat
    baseLength: number
    /** The copies by their position in the view. */
    edited: Map<number, EditedMessage>
}

/**
 * One script invocation's view of the selected conversation. Chat variables are read
 * from the live conversation and buffered on write; messages are read live and copied
 * only when the script first edits them: a field edit copies that message, any other
 * edit copies the conversation. Field edits and appends follow their messages when
 * another writer changes the conversation before the commit.
 */
export class ScriptConversationAccess {
    private readonly pendingVariables = new Map<string, string>()
    private operation: ConversationOperationContext | null = null
    private edits: MessageEditSet | null = null
    private structural = false
    private structuralObserver: (() => () => void) | null = null
    private releaseStructural: (() => void) | null = null
    private failure: { error: unknown } | null = null
    private defaultVariables: Map<string, string> | null | undefined
    private readonly precedingGenerationVersion: number

    constructor(private readonly options: ScriptConversationAccessOptions) {
        this.precedingGenerationVersion = options.session.generationInvalidationVersion
    }

    get session(): ActiveConversationSession {
        return this.options.session
    }

    get characterId(): string {
        return this.options.characterId
    }

    /** The live conversation object the session owns. */
    get liveChat(): Chat {
        return this.options.chat
    }

    get origin(): 'display' | undefined {
        return this.options.origin
    }

    get conversationOperation(): ConversationOperationContext | null {
        return this.operation
    }

    get hasPendingVariables(): boolean {
        return this.pendingVariables.size > 0
    }

    getVariable(key: string): string {
        noteChatVariableRead(key)
        const pending = this.pendingVariables.get(key)
        if (pending !== undefined) return pending
        const defaults = this.readDefaultVariables()
        if (defaults === null) return 'null'
        this.requireCurrent()
        const state = this.options.session.readChatVariable(key)
        if (state === undefined || state === null) return defaults.get(key) ?? 'null'
        return String(state)
    }

    /** Buffers a variable write. Returns whether it changes the stored value. */
    setVariable(key: string, value: string): boolean {
        const current = this.pendingVariables.has(key)
            ? this.pendingVariables.get(key)
            : this.options.session.readChatVariable(key)
        if (current === value) return false
        this.pendingVariables.set(key, value)
        return true
    }

    /** The conversation to read: live until the script edits it, then as it is now with its edits. */
    readChat(): Chat {
        if (!this.operation && !this.edits) this.requireCurrent()
        return this.currentChat()
    }

    /** The conversation this access currently exposes. */
    currentChat(): Chat {
        if (this.operation) return this.operation.chat
        if (!this.edits) return this.options.chat
        this.syncEdits(this.edits)
        return this.edits.chat
    }

    /** Opens the copy of the conversation that an edit other than a field edit or an append needs. */
    writeOperation(): ConversationOperationContext {
        if (this.operation) return this.operation
        this.requireCurrent()
        const edits = this.edits
        if (edits) {
            this.syncEdits(edits)
            if (this.options.chat.message.length !== edits.baseLength) {
                this.fail(new MessageLocatorMismatchError(
                    'Conversation messages changed without a session command',
                ))
            }
        }
        const operation = createConversationOperationContext(
            this.options.session,
            this.options.chat,
            this.options.onCommitted,
        )
        if (edits) {
            const messages = operation.chat.message
            for (const [index, entry] of edits.edited) messages[index] = entry.draft
            messages.push(...edits.chat.message.slice(edits.baseLength))
        }
        this.edits = null
        this.operation = operation
        return operation
    }

    writeChat(): Chat {
        return this.writeOperation().chat
    }

    /**
     * The copy to remove, insert, reorder or replace messages in. From this call until the
     * invocation commits or ends, it holds an edit that cannot follow another writer's change.
     */
    writeMessages(): Chat {
        if (!this.structural) {
            this.structural = true
            this.releaseStructural = this.structuralObserver?.() ?? null
        }
        return this.writeOperation().chat
    }

    get holdsStructuralEdit(): boolean {
        return this.structural
    }

    /** Calls `begin` when the invocation starts holding a structural edit and its result when that ends. */
    observeStructuralEdits(begin: () => () => void): void {
        this.structuralObserver = begin
        if (this.structural && !this.releaseStructural) this.releaseStructural = begin()
    }

    /** Edits one message, `Array.prototype.at` semantics; an index outside the conversation is ignored. */
    editMessage(index: number, edit: (message: Message) => void): void {
        if (this.operation) {
            const message = getHistoryMessageAt(this.operation.chat, index)
            if (message) edit(message)
            return
        }
        const edits = this.openEdits()
        const messages = edits.chat.message
        const truncated = Math.trunc(Number(index))
        const integer = Number.isNaN(truncated) ? 0 : truncated
        const position = integer < 0 ? messages.length + integer : integer
        if (position < 0 || position >= messages.length) return
        if (position < edits.baseLength && !edits.edited.has(position)) {
            const base = messages[position]
            messages[position] = safeStructuredClone(base)
            edits.edited.set(position, { base, draft: messages[position], carried: new Set() })
        }
        edit(messages[position])
    }

    appendMessage(message: Message): void {
        if (this.operation) {
            this.operation.chat.message.push(message)
            return
        }
        this.openEdits().chat.message.push(message)
    }

    databaseView(database: Database): Database {
        if (this.operation) return this.operation.createDatabaseView(database)
        if (!this.edits) return database
        const session = this.options.session
        return createConversationDatabaseView(
            database,
            session.characterId,
            session.conversationId,
            this.currentChat(),
        )
    }

    /** Commits buffered variables now, last writer wins. Returns the changed keys. */
    flushVariables(): readonly string[] {
        if (this.pendingVariables.size === 0) return []
        this.requireCurrent()
        const changes = new Map(this.pendingVariables)
        this.pendingVariables.clear()
        const session = this.options.session
        const baseVersion = session.version
        const continuation = session.generationInvalidationVersion
        const keys = session.updateChatVariables(changes, {
            ...(this.options.origin ? { origin: this.options.origin } : {}),
        })
        if (keys.length === 0) return keys
        this.reportCommit(baseVersion, continuation)
        this.options.onVariablesCommitted?.(keys)
        return keys
    }

    /**
     * Commits everything the invocation changed. Variables and message edits commit
     * together. If the edits are stale, or the script hit a stale or closed conversation,
     * the variables still commit and the error is rethrown.
     */
    commit(): void {
        this.finish(true)
    }

    /** Publishes what the invocation changed before a nested request runs plugin code. */
    checkpoint(): void {
        this.requireCurrent()
        this.commit()
    }

    discard(): void {
        this.operation?.release()
        this.operation = null
        this.edits = null
        this.pendingVariables.clear()
        this.failure = null
        this.endStructural()
    }

    /** Commits like `commit`, but with nothing to commit it finishes even if the conversation closed. */
    commitIfChanged(): void {
        this.finish(true, false)
    }

    /** Commits variables and conversation metadata, dropping message edits. */
    commitWithoutMessages(): void {
        this.finish(false)
    }

    private finish(withMessages: boolean, requireOpen = true): void {
        const operation = this.operation
        const edits = withMessages ? this.edits : null
        const failure = this.failure
        this.operation = null
        this.edits = null
        this.failure = null
        try {
            this.finishOperation(operation, edits, failure, withMessages, requireOpen)
        } finally {
            this.endStructural()
        }
    }

    private endStructural(): void {
        this.structural = false
        const release = this.releaseStructural
        this.releaseStructural = null
        release?.()
    }

    private finishOperation(
        operation: ConversationOperationContext | null,
        edits: MessageEditSet | null,
        failure: { error: unknown } | null,
        withMessages: boolean,
        requireOpen: boolean,
    ): void {
        if (failure) {
            operation?.release()
            this.commitVariablesAfterFailure()
            throw failure.error
        }
        if (!operation && !edits) {
            if (requireOpen) this.requireCurrent()
            this.flushVariables()
            return
        }
        try {
            const session = this.options.session
            const changed = [...this.pendingVariables]
                .filter(([key, value]) => session.readChatVariable(key) !== value)
                .map(([key]) => key)
            if (operation) {
                const current = peekActiveConversationSession()
                const variables = new Map(this.pendingVariables)
                if (withMessages) {
                    operation.commit(current, {
                        ...(this.options.origin ? { origin: this.options.origin } : {}),
                        variables,
                        follow: true,
                    })
                } else {
                    operation.commitMetadata(current, variables, true)
                }
            } else {
                this.commitEdits(edits!)
            }
            this.pendingVariables.clear()
            if (changed.length > 0) this.options.onVariablesCommitted?.(changed)
        } catch (error) {
            operation?.release()
            this.commitVariablesAfterFailure()
            throw error
        }
    }

    private openEdits(): MessageEditSet {
        if (this.edits) {
            this.syncEdits(this.edits)
            return this.edits
        }
        this.requireCurrent()
        const session = this.options.session
        const live = this.options.chat
        const messages = live.message.slice()
        this.edits = {
            version: session.version,
            messageVersion: session.messageVersion,
            chat: { ...live, message: messages },
            baseLength: messages.length,
            edited: new Map(),
        }
        return this.edits
    }

    /**
     * Shows the conversation as it is now under the edit set. Each copy moves onto the current
     * message it stands for and keeps the fields the script changed; a copy whose message is
     * gone is dropped.
     */
    private syncEdits(edits: MessageEditSet): void {
        const session = this.options.session
        if (session.version === edits.version) return
        const live = this.options.chat
        if (session.messageVersion !== edits.messageVersion) {
            const view = edits.chat.message
            const started = view.slice(0, edits.baseLength)
            for (const [position, entry] of edits.edited) started[position] = entry.base
            const current = live.message
            const locate = createFollowLocator(started, current)
            const next = current.slice()
            const edited = new Map<number, EditedMessage>()
            for (const [position, entry] of edits.edited) {
                const target = locate(position)
                if (target === null) continue
                for (const key of changedMessageFields(entry.base, entry.draft)) entry.carried.add(key)
                entry.draft = withMessageFields(current[target], entry.draft, entry.carried)
                entry.base = current[target]
                next[target] = entry.draft
                edited.set(target, entry)
            }
            for (let index = edits.baseLength; index < view.length; index++) next.push(view[index])
            view.length = 0
            for (const message of next) view.push(message)
            edits.edited = edited
            edits.baseLength = current.length
            edits.messageVersion = session.messageVersion
        }
        const fields = edits.chat as unknown as Record<string, unknown>
        for (const key of Object.keys(fields)) {
            if (key !== 'message' && !Object.hasOwn(live, key)) delete fields[key]
        }
        for (const [key, value] of Object.entries(live)) {
            if (key !== 'message') fields[key] = value
        }
        edits.version = session.version
    }

    /** Applies the edit set and buffered variables to the conversation as it is now, as one session command. */
    private commitEdits(edits: MessageEditSet): void {
        this.requireCurrent()
        const session = this.options.session
        this.syncEdits(edits)
        const live = this.options.chat
        const liveMessages = session.materializeCompatibilityArray()
        if (liveMessages !== live.message || liveMessages.length !== edits.baseLength) {
            throw new MessageLocatorMismatchError(
                'Conversation messages changed without a session command',
            )
        }
        const replacements = [...edits.edited]
            .filter(([index, entry]) => !valuesEqual(liveMessages[index], entry.draft))
            .map(([index, entry]) => ({ index, message: entry.draft }))
            .sort((left, right) => left.index - right.index)
        const ranges = followRanges(
            liveMessages,
            replacements,
            edits.chat.message.slice(edits.baseLength),
            (index) => session.positionAt(index),
        )

        const currentMetadata = captureConversationMetadata(live)
        let metadata = currentMetadata
        if (this.pendingVariables.size > 0) {
            const scriptstate = draftVariables(variableMap(currentMetadata.scriptstate) ? currentMetadata.scriptstate : {})
            for (const [key, value] of this.pendingVariables) scriptstate['$' + key] = value
            metadata = { ...currentMetadata, scriptstate }
        }
        if (isGenerationOutputObserver(this.options.onCommitted)) {
            metadata = withOwnRerollWrites(
                metadata,
                replacements.map(({ index }) => liveMessages[index]),
                replacements.map(({ message }) => message),
            )
        }
        const baseVersion = session.version
        const continuation = session.generationInvalidationVersion
        session.applyOperation({
            ...(this.options.origin ? { origin: this.options.origin } : {}),
            expectedVersion: baseVersion,
            expectedMetadata: currentMetadata,
            metadata,
            ranges,
        })
        if (session.version !== baseVersion) this.reportCommit(baseVersion, continuation)
    }

    /**
     * The receipt an operation reports, so a generation waiting on this conversation
     * adopts the commit instead of treating it as a foreign edit. A generation that did not
     * adopt another writer's change the commit was applied over does not adopt it either.
     */
    private reportCommit(baseVersion: number, continuation = this.precedingGenerationVersion): void {
        const session = this.options.session
        const version = session.version
        const chat = this.options.chat
        const oldest = Math.max(this.precedingGenerationVersion, continuation)
        this.options.onCommitted?.({
            follows: (current, previousVersion, target) =>
                current === session &&
                previousVersion !== null &&
                previousVersion >= oldest &&
                previousVersion <= baseVersion &&
                target === chat &&
                session.isActive &&
                session.version === version &&
                session.materializeCompatibilityArray() === target.message,
        })
    }

    private commitVariablesAfterFailure(): void {
        try {
            this.flushVariables()
        } catch {
            this.pendingVariables.clear()
        }
    }

    /** Errors the script sees are swallowed by the script host, so the commit rethrows them. */
    private fail(error: unknown): never {
        this.failure ??= { error }
        throw error
    }

    private requireCurrent(): void {
        try {
            requireCurrentConversationSession(this.options.session, peekActiveConversationSession())
        } catch (error) {
            this.fail(error)
        }
    }

    private readDefaultVariables(): Map<string, string> | null {
        if (this.defaultVariables !== undefined) return this.defaultVariables
        const database = this.options.database
        const character = database.characters?.find(
            (candidate) => candidate.chaId === this.options.characterId,
        )
        if (!character) return (this.defaultVariables = null)
        const defaults = new Map<string, string>()
        for (const [key, value] of parseKeyValue(character.defaultVariables).concat(
            parseKeyValue(database.templateDefaultVariables),
        )) {
            if (!defaults.has(key)) defaults.set(key, value)
        }
        return (this.defaultVariables = defaults)
    }
}

/** An access for the selected conversation, or null when the session does not own `chat`. */
export function createScriptConversationAccess(
    chat: Chat | null | undefined,
    database: Database,
    options: Pick<
        ScriptConversationAccessOptions,
        'onCommitted' | 'origin' | 'onVariablesCommitted'
    > = {},
): ScriptConversationAccess | null {
    const session = peekActiveConversationSession()
    if (!chat || !session?.isActive || session.materializeCompatibilityArray() !== chat.message) {
        return null
    }
    return new ScriptConversationAccess({
        session,
        chat,
        database,
        characterId: session.characterId,
        ...options,
    })
}
