import type { ConversationCommitObserver } from './conversationOperationContext'
import { PersistentMutationFencedError } from '../storage/saveCoordinator'
import { flushPendingDataLocally } from '../storage/persistentDataRuntime.svelte'
import type { GenerationOutputScript } from './generationOutputPhase'
import { captureHistoryWindowSource, openHistoryWindowCopy, type HistoryWindowCopy } from './historyWindowWrite'
import type { HistoryWindowController } from './historyWindowController'
import type { Chat } from '../storage/database.svelte'
import type { ScriptConversationAccess } from './scriptConversationAccess'
import { Mutex } from '../mutex'
import { language } from '../../lang'
import { requestChatData, type OutputPluginRequestBoundary } from './request/request'

/** The positional draft shared by a script and its nested frames. */
export class ScriptHistoryWindow {
    private sourceCurrent: () => boolean
    private draft: HistoryWindowCopy | null = null
    private structuralObserver: (() => () => void) | null = null
    private releaseStructural: (() => void) | null = null

    constructor(readonly controller: HistoryWindowController, private readonly onCommit?: ConversationCommitObserver) {
        this.sourceCurrent = captureHistoryWindowSource(controller)
    }

    /** Another writer may have changed the window; the copy's edits then follow their messages by ID. */
    private get available(): boolean {
        return this.sourceCurrent() || (this.controller.isOwnerCurrent?.() ?? this.controller.isCurrent())
    }

    read(): Chat {
        if (!this.draft) {
            if (!this.available) throw new PersistentMutationFencedError()
            this.draft = openHistoryWindowCopy(this.controller, this.onCommit)
        }
        return this.draft.chat
    }

    /**
     * The copy to remove, insert, reorder or replace messages in. From this call until the
     * commit, it holds an edit that cannot follow another writer's change.
     */
    writeMessages(): Chat {
        const chat = this.read()
        this.releaseStructural ??= this.structuralObserver?.() ?? null
        return chat
    }

    /** Calls `begin` when the copy starts holding a structural edit and its result when that ends. */
    observeStructuralEdits(begin: () => () => void): void {
        this.structuralObserver = begin
    }

    async commit(checkOwner = false): Promise<void> {
        const draft = this.draft
        this.draft = null
        try {
            if (draft ? !await draft.commitFollowing() : checkOwner && !this.available) {
                throw new PersistentMutationFencedError()
            }
        } finally {
            const release = this.releaseStructural
            this.releaseStructural = null
            release?.()
        }
    }

    /** Stores the copy and runs a step on the stored conversation. The copy is read again after it. */
    async runOnStoredConversation<T>(step: () => Promise<T>): Promise<T> {
        if (!this.controller.runOnStoredConversation) throw new Error(language.chatConversationActionFailed)
        try {
            await this.commit(true)
        } catch (error) {
            // The controller reports a conversation it lost, but not a copy it could not store.
            if (!(error instanceof PersistentMutationFencedError) || !this.available) throw error
            throw new Error(language.chatConversationActionFailed)
        }
        const result = await this.controller.runOnStoredConversation(step)
        this.sourceCurrent = captureHistoryWindowSource(this.controller)
        return result
    }

    reopen(): void {
        if (!this.controller.reconcileMetadata()) throw new PersistentMutationFencedError()
        this.sourceCurrent = captureHistoryWindowSource(this.controller)
    }
}

/** One output invocation, including the trigger, command and Lua frames sharing its edits. */
export class OutputScriptConversation {
    private readonly frames = new Set<() => void>()
    private readonly intervals = new Mutex()
    private finished = false

    constructor(
        private readonly owner: GenerationOutputScript,
        readonly access: ScriptConversationAccess | null,
        readonly window: ScriptHistoryWindow | null,
    ) {
        const hold = () => owner.holdStructuralEdit()
        access?.observeStructuralEdits(hold)
        window?.observeStructuralEdits(hold)
    }

    get signal(): AbortSignal {
        return this.owner.signal
    }

    get stopped(): boolean {
        return this.signal.aborted
    }

    requireActive(): void {
        this.signal.throwIfAborted()
        if (this.finished) throw new PersistentMutationFencedError()
    }

    finish(): void {
        this.finished = true
    }

    onReopen(refresh: () => void): () => void {
        this.frames.add(refresh)
        return () => { this.frames.delete(refresh) }
    }

    /** A coroutine can request the chat while another coroutine is awaiting a plugin. */
    private withScriptView<T>(read: () => T): T | Promise<T> {
        this.requireActive()
        if (!this.intervals.isLocked) return read()
        return this.intervals.acquire(this.signal).then(release => {
            try {
                this.requireActive()
                return read()
            } finally {
                release()
            }
        })
    }

    beginLuaFrame() {
        let accepting = true
        const assertFrame = () => {
            if (!accepting) throw new PersistentMutationFencedError()
        }
        return {
            withScriptView: <T>(read: () => T) => {
                assertFrame()
                return this.withScriptView(read)
            },
            requestBoundary: () => this.requestBoundary(assertFrame),
            finish: () => {
                accepting = false
                // Finish admissions already queued by this frame. A detached ordinary request
                // can still return, but any later attempt to enter plugin code is fenced.
                if (!this.stopped && this.intervals.isLocked) return this.intervals.acquire(this.signal).then(release => release())
            },
        }
    }

    requestBoundary(assertFrame?: () => void): OutputPluginRequestBoundary {
        this.requireActive()
        let endInterval: (() => Promise<void>) | undefined
        let release: (() => void) | undefined
        return {
            signal: this.signal,
            open: async () => {
                assertFrame?.()
                release = await this.intervals.acquire(this.signal)
                try {
                    this.requireActive()
                    this.owner.assertOwner()
                    if (this.window) await this.window.commit(true)
                    else if (this.access) this.access.checkpoint()
                    else throw new PersistentMutationFencedError()
                    await flushPendingDataLocally('output-script-plugin-request')
                    this.requireActive()
                    endInterval = this.owner.openInterval()
                } catch (error) {
                    this.owner.fail(error)
                    release()
                    throw error
                }
            },
            close: async failure => {
                try {
                    if (failure) this.owner.fail(failure.error)
                    await endInterval?.()
                    await this.owner.refresh()
                    this.requireActive()
                    this.window?.reopen()
                    this.access?.readChat()
                    for (const refresh of this.frames) refresh()
                } catch (error) {
                    this.owner.fail(error)
                    throw error
                } finally {
                    release?.()
                }
            },
        }
    }
}

export function requestScriptChatData(
    arg: Parameters<typeof requestChatData>[0],
    model: Parameters<typeof requestChatData>[1],
    invocation?: Pick<OutputScriptConversation, 'requestBoundary'>,
    collect?: Parameters<typeof requestChatData>[4],
) {
    return invocation
        ? requestChatData(arg, model, undefined, invocation.requestBoundary(), collect)
        : requestChatData(arg, model)
}
