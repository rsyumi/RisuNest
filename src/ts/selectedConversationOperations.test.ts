import { describe, expect, it, vi } from 'vitest'

import { ActiveConversationSession } from './storage/activeConversationSession'
import type { Chat, Database, Message } from './storage/database.svelte'
import {
    SelectedConversationPromotionStaleError,
    type CompleteConversationLease,
    type SelectedConversationTarget,
} from './storage/activeWorkingSet.svelte'
import { createMetadataOnlySelectedConversation } from './storage/selectedConversationLifecycle'
import {
    createSelectedConversationOperations,
    type SelectedConversationOperationsDependencies,
} from './selectedConversationOperations'
import type {
    ConversationViewportKey,
    ConversationViewportSnapshot,
    ConversationViewportSource,
} from './conversationViewportSource'

function deferred<T>() {
    let resolve!: (value: T) => void
    const promise = new Promise<T>((resolvePromise) => {
        resolve = resolvePromise
    })
    return { promise, resolve }
}

function makeSelection(
    characterId: string,
    conversationId: string,
    navigationGeneration = 1,
    storeRevision = 7,
): SelectedConversationTarget {
    return {
        characterId,
        conversationId,
        navigationGeneration,
        storeRevision,
    } as SelectedConversationTarget
}

function makeCurrent(
    characterId = 'character-a',
    conversationId = 'conversation-a',
    messages: Message[] = [
        { role: 'user', data: 'zero' },
        { role: 'char', data: 'one' },
        { role: 'user', data: 'two' },
    ],
) {
    const conversation = {
        id: conversationId,
        name: 'Conversation',
        note: '',
        localLore: [],
        message: messages,
    } as Chat
    const character = {
        type: 'character',
        chaId: characterId,
        chatPage: 0,
        chats: [conversation],
    } as Database['characters'][number]
    const session = new ActiveConversationSession({
        characterId,
        conversationId,
        conversation,
        storeRevision: 7,
    })
    return { character, conversation, session }
}

function makeLease(
    current: ReturnType<typeof makeCurrent>,
    target = makeSelection(current.character.chaId, current.conversation.id),
) {
    const release = vi.fn()
    const lease: CompleteConversationLease = {
        reason: 'test',
        session: current.session,
        target,
        release,
    }
    return { lease, release }
}

function makeHarness(options: {
    current?: ReturnType<typeof makeCurrent>
    selection?: SelectedConversationTarget | null
    onAcquire?: (
        reason: string,
        target: SelectedConversationTarget,
    ) => CompleteConversationLease | Promise<CompleteConversationLease>
} = {}) {
    let current = options.current ?? makeCurrent()
    let selection = options.selection === undefined
        ? makeSelection(current.character.chaId, current.conversation.id)
        : options.selection
    let session: ActiveConversationSession | null = current.session
    const defaultLease = makeLease(current, selection ?? undefined)
    let viewportRow = {
        key: 'persistent-source|3|1' as ConversationViewportKey,
        absoluteIndex: 1,
        message: { role: 'char', data: 'one' } as Message,
        sourceVersion: 3,
    }
    let viewportSnapshot: ConversationViewportSnapshot = {
        sourceToken: 'persistent-source',
        version: 3,
        storeRevision: 7,
        totalMessages: 3,
        keyAt: (absoluteIndex: number) => absoluteIndex === 1 ? viewportRow.key : undefined,
        indexOfKey: (key: ConversationViewportKey) => key === viewportRow.key ? 1 : -1,
        rowAt: (absoluteIndex: number) => absoluteIndex === 1 ? viewportRow : undefined,
    }
    const viewportSource = {
        snapshot: () => viewportSnapshot,
    } as unknown as ConversationViewportSource
    const acquireCompleteConversation = vi.fn(async (
        reason: string,
        target: SelectedConversationTarget,
    ) => options.onAcquire?.(reason, target) ?? defaultLease.lease)
    const dependencies: SelectedConversationOperationsDependencies = {
        captureSelectedConversationTarget: () => selection,
        acquireCompleteConversation,
        captureCurrent: () => ({
            character: current.character,
            conversation: current.conversation,
        }),
        getCurrentSession: () => session,
        getCurrentViewportSource: () => viewportSource,
    }
    return {
        operations: createSelectedConversationOperations(dependencies),
        dependencies,
        acquireCompleteConversation,
        defaultLease,
        get current() {
            return current
        },
        setCurrent(next: ReturnType<typeof makeCurrent>) {
            current = next
            session = next.session
        },
        setSelection(next: SelectedConversationTarget | null) {
            selection = next
        },
        setSession(next: ActiveConversationSession | null) {
            session = next
        },
        setViewportRow(next: typeof viewportRow) {
            viewportRow = next
        },
        setViewportSnapshot(next: typeof viewportSnapshot) {
            viewportSnapshot = next
        },
    }
}

describe('selected conversation complete-operation gateway', () => {
    it('runs an operation against an already-complete exact session and releases once', async () => {
        const harness = makeHarness()
        const operation = vi.fn((context) => {
            const { character, conversation, session, selection } = context.requireCurrent()
            expect(character).toBe(harness.current.character)
            expect(conversation).toBe(harness.current.conversation)
            expect(session).toBe(harness.current.session)
            expect(selection).toEqual(expect.objectContaining({
                characterId: 'character-a',
                conversationId: 'conversation-a',
            }))
            return 'done'
        })

        await expect(
            harness.operations.withCompleteSelectedConversation('already-complete', operation),
        ).resolves.toBe('done')
        expect(operation).toHaveBeenCalledOnce()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('uses only post-promotion character and conversation identities', async () => {
        const windowed = makeCurrent('character-a', 'conversation-a', [])
        const complete = makeCurrent()
        const selection = makeSelection('character-a', 'conversation-a')
        let promoted = false
        let current = windowed
        let session: ActiveConversationSession | null = null
        const lease = makeLease(complete, selection)
        const dependencies: SelectedConversationOperationsDependencies = {
            captureSelectedConversationTarget: () => selection,
            captureCurrent: () => {
                expect(promoted).toBe(true)
                return { character: current.character, conversation: current.conversation }
            },
            getCurrentSession: () => session,
            getCurrentViewportSource: () => null,
            acquireCompleteConversation: async () => {
                promoted = true
                current = complete
                session = complete.session
                return lease.lease
            },
        }
        const operations = createSelectedConversationOperations(dependencies)
        let capturedCharacter: Database['characters'][number] | null = null
        let capturedConversation: Chat | null = null

        const result = await operations.withCompleteSelectedConversation(
            'promote-windowed',
            (context) => {
                const currentAuthority = context.requireCurrent()
                capturedCharacter = currentAuthority.character
                capturedConversation = currentAuthority.conversation
                return 'done'
            },
        )

        expect(result).toBe('done')
        expect(capturedCharacter).toBe(complete.character)
        expect(capturedConversation).toBe(complete.conversation)
        expect(capturedCharacter).not.toBe(windowed.character)
        expect(capturedConversation).not.toBe(windowed.conversation)
        expect(lease.release).toHaveBeenCalledOnce()
    })

    it('holds the complete lease for the full async operation duration', async () => {
        const harness = makeHarness()
        const operationStarted = deferred<void>()
        const operationResult = deferred<string>()

        const pending = harness.operations.withCompleteSelectedConversation(
            'async-operation',
            async () => {
                operationStarted.resolve()
                return operationResult.promise
            },
        )
        await operationStarted.promise

        expect(harness.defaultLease.release).not.toHaveBeenCalled()
        operationResult.resolve('finished')
        await expect(pending).resolves.toBe('finished')
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('releases exactly once when an operation throws', async () => {
        const harness = makeHarness()
        const expected = new Error('operation failed')

        await expect(harness.operations.withCompleteSelectedConversation(
            'throwing-operation',
            () => {
                throw expected
            },
        )).rejects.toBe(expected)
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('releases and throws a typed stale error after navigation during promotion', async () => {
        const current = makeCurrent()
        const initial = makeSelection('character-a', 'conversation-a', 1)
        const lease = makeLease(current, initial)
        const harness = makeHarness({
            current,
            selection: initial,
            onAcquire: async () => {
                harness.setSelection(makeSelection('character-b', 'conversation-b', 2))
                return lease.lease
            },
        })
        const operation = vi.fn(() => 'must not run')

        await expect(harness.operations.withCompleteSelectedConversation(
            'stale-navigation',
            operation,
        )).rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)
        expect(operation).not.toHaveBeenCalled()
        expect(lease.release).toHaveBeenCalledOnce()
    })

    it('returns null without promotion when there is no selected conversation', async () => {
        const harness = makeHarness({ selection: null })
        const operation = vi.fn()

        await expect(harness.operations.withCompleteSelectedConversation(
            'no-selection',
            operation,
        )).resolves.toBeNull()
        await expect(harness.operations.acquireCompleteMessageTarget(
            0,
            'no-selection-message',
        )).resolves.toBeNull()
        expect(operation).not.toHaveBeenCalled()
        expect(harness.acquireCompleteConversation).not.toHaveBeenCalled()
    })

    it('releases and returns null for an out-of-range absolute message index', async () => {
        const harness = makeHarness()

        await expect(harness.operations.acquireCompleteMessageTarget(
            99,
            'out-of-range',
        )).resolves.toBeNull()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('returns null for an invalid absolute index without acquiring a lease', async () => {
        const harness = makeHarness()

        await expect(harness.operations.acquireCompleteMessageTarget(
            -1,
            'invalid-index',
        )).resolves.toBeNull()
        expect(harness.acquireCompleteConversation).not.toHaveBeenCalled()
        expect(harness.defaultLease.release).not.toHaveBeenCalled()
    })

    it.each(['missing', 'mismatch'] as const)(
        'rejects a post-promotion %s session authority and releases',
        async (mode) => {
            const harness = makeHarness()
            harness.setSession(
                mode === 'missing'
                    ? null
                    : makeCurrent('character-a', 'conversation-a').session,
            )

            await expect(harness.operations.withCompleteSelectedConversation(
                'session-mismatch',
                () => 'must not run',
            )).rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)
            expect(harness.defaultLease.release).toHaveBeenCalledOnce()
        },
    )

    it('returns an exact session message target and an idempotent release', async () => {
        const harness = makeHarness()

        const acquired = await harness.operations.acquireCompleteMessageTarget(
            1,
            'message-target',
        )

        expect(acquired?.target).toMatchObject({
            kind: 'session',
            absoluteIndex: 1,
            character: harness.current.character,
            conversation: harness.current.conversation,
            session: harness.current.session,
            message: { role: 'char', data: 'one' },
            locator: { absoluteIndex: 1 },
        })
        expect(acquired?.target.message).not.toBe(harness.current.conversation.message[1])
        expect(harness.defaultLease.release).not.toHaveBeenCalled()
        acquired?.release()
        acquired?.release()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('promotes an edit intent against its original selected conversation target', async () => {
        const original = makeSelection('character-a', 'conversation-a', 1, 7)
        const harness = makeHarness({ selection: original })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'one' },
        })
        expect(intent).not.toBeNull()

        harness.setSelection(makeSelection('character-a', 'conversation-a', 1, 7))
        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(
            intent!,
            'save-windowed-edit',
        )

        expect(harness.acquireCompleteConversation).toHaveBeenCalledWith(
            'save-windowed-edit',
            original,
        )
        expect(acquired?.target.message.data).toBe('one')
        expect(harness.defaultLease.release).not.toHaveBeenCalled()
        acquired?.release()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('rejects an edit intent when the promoted message no longer matches its evidence', async () => {
        const harness = makeHarness()
        harness.setViewportRow({
            key: 'persistent-source|3|1' as ConversationViewportKey,
            absoluteIndex: 1,
            message: { role: 'char', data: 'expected' },
            sourceVersion: 3,
        })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'expected' },
        })

        await expect(harness.operations.acquireCompleteMessageTargetForIntent(
            intent!,
            'stale-windowed-edit',
        )).resolves.toBeNull()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('keeps the original draft evidence after a row refresh changes its text', async () => {
        const harness = makeHarness()
        const input = { absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey: 'persistent-source|3|1' as ConversationViewportKey, message: { role: 'char' as const, data: 'one' } }
        const intent = harness.operations.captureMessageEditIntent(input)!
        const changed = { ...input, message: { role: 'char' as const, data: 'external' } }
        harness.setViewportRow({ key: changed.rowKey, absoluteIndex: 1, message: changed.message, sourceVersion: 3 })
        expect(harness.operations.rebindMessageEditIntent(intent, changed)).toBe(intent)
        harness.current.session.edit(harness.current.session.locate(1), changed.message)
        await expect(harness.operations.acquireCompleteMessageTargetForIntent(intent, 'save')).resolves.toBeNull()
        expect(harness.current.conversation.message[1].data).toBe('external')
    })

    it('prepares an editor again on save when its first preparation failed', async () => {
        const harness = makeHarness()
        harness.setSession(null)
        const release = vi.fn()
        const captureWindowedMessageMutation = vi.fn()
            .mockRejectedValueOnce(new Error('read failed'))
            .mockResolvedValue({
                chat: { ...harness.current.conversation, message: [{ role: 'char', data: 'one' }] },
                isCurrent: () => true, release,
            })
        const operations = createSelectedConversationOperations({ ...harness.dependencies, captureWindowedMessageMutation })
        const intent = operations.captureMessageEditIntent({ absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey: 'persistent-source|3|1' as ConversationViewportKey, message: { role: 'char', data: 'one' } })!

        const acquired = await operations.acquireCompleteMessageTargetForIntent(intent, 'save')

        expect(acquired?.target).toMatchObject({ kind: 'windowed', absoluteIndex: 1, message: { data: 'one' } })
        acquired!.release()
        expect(release).toHaveBeenCalledOnce()
    })

    it('rebinds unchanged draft evidence after an insertion shifts its address', () => {
        const harness = makeHarness()
        const input = { absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey: 'persistent-source|3|1' as ConversationViewportKey, message: { role: 'char' as const, data: 'one' } }
        const intent = harness.operations.captureMessageEditIntent(input)!
        const row = { key: 'shifted' as ConversationViewportKey, absoluteIndex: 2, message: input.message, sourceVersion: 4 }
        harness.setViewportSnapshot({ sourceToken: 'persistent-source', version: 4, storeRevision: 7, totalMessages: 4, keyAt: () => row.key, indexOfKey: () => 2, rowAt: () => row })
        const rebound = harness.operations.rebindMessageEditIntent(intent, { ...input, absoluteIndex: 2, rowKey: row.key, sourceVersion: 4 })
        expect(rebound.absoluteIndex).toBe(2)
        expect(rebound.messageEvidence).toBe(intent.messageEvidence)
    })

    it('rebinds a prepared editor once the complete conversation shows its message', async () => {
        const harness = makeHarness()
        const { session } = harness.current
        harness.setSession(null)
        const release = vi.fn()
        const operations = createSelectedConversationOperations({ ...harness.dependencies,
            captureWindowedMessageMutation: vi.fn().mockResolvedValue({ isCurrent: () => true, release }) })
        const input = { absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey: 'persistent-source|3|1' as ConversationViewportKey, message: { role: 'char' as const, data: 'one' } }
        const intent = operations.captureMessageEditIntent(input)!
        await intent.windowedEditor!.controller
        expect(operations.rebindMessageEditIntent(intent, input)).toBe(intent)
        expect(release).not.toHaveBeenCalled()

        harness.setSession(session)
        const rebound = operations.rebindMessageEditIntent(intent, input)

        expect(rebound.windowedEditor).toBeUndefined()
        expect(rebound.messageEvidence).toBe(intent.messageEvidence)
        expect(release).toHaveBeenCalledOnce()
    })

    it('promotes an edit intent after a committed refresh started a new navigation generation', async () => {
        const current = makeCurrent()
        const harness = makeHarness({
            current,
            selection: makeSelection('character-a', 'conversation-a', 1, 7),
            onAcquire: (_reason, target) => makeLease(current, target).lease,
        })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'one' },
        })!
        const refreshed = makeSelection('character-a', 'conversation-a', 2, 7)
        harness.setSelection(refreshed)

        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(intent, 'save-windowed-edit')

        expect(harness.acquireCompleteConversation).toHaveBeenCalledWith('save-windowed-edit', refreshed)
        expect(acquired?.target.message.data).toBe('one')
        acquired?.release()
    })

    it('rebinds an edit intent across navigation generations of the same conversation', () => {
        const harness = makeHarness()
        const input = { absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey: 'persistent-source|3|1' as ConversationViewportKey, message: { role: 'char' as const, data: 'one' } }
        const intent = harness.operations.captureMessageEditIntent(input)!
        harness.setSelection(makeSelection('character-a', 'conversation-a', 2, 7))
        const row = { key: 'shifted' as ConversationViewportKey, absoluteIndex: 2, message: input.message, sourceVersion: 4 }
        harness.setViewportSnapshot({ sourceToken: 'persistent-source', version: 4, storeRevision: 7, totalMessages: 4, keyAt: () => row.key, indexOfKey: () => 2, rowAt: () => row })

        const rebound = harness.operations.rebindMessageEditIntent(intent, { ...input, absoluteIndex: 2, rowKey: row.key, sourceVersion: 4 })

        expect(rebound.absoluteIndex).toBe(2)
        expect(rebound.selection.navigationGeneration).toBe(2)
        expect(rebound.messageEvidence).toBe(intent.messageEvidence)
    })

    it.each([
        ['unique', ['other-a', 'target', 'other-b'], 1],
        ['repeated', ['target', 'other', 'target'], null],
        ['missing', ['other-a', 'other-b', 'other-c'], null],
    ] as const)('finds a message by id only when exactly one message carries it (%s)', async (_case, ids, expected) => {
        const messages = ids.map((chatId, index): Message => ({ role: 'char', data: `message ${index}`, chatId }))
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', messages) })
        const operations = createSelectedConversationOperations({ ...harness.dependencies, acquirePersistentRevision: vi.fn() })

        const found = await operations.findUniqueMessage('target')

        expect(found?.absoluteIndex ?? null).toBe(expected)
        if (expected !== null) expect(found?.message).toEqual(messages[expected])
        await expect(harness.operations.findUniqueMessage('target')).resolves.toBeNull()
    })

    it.each([
        ['follows the shown message to its new place', ['zero', 'added', 'one', 'two'], 'one', 2],
        ['keeps the place of a repeated ID that still holds the shown message', ['zero', 'one', 'one'], 'one', 1],
        ['refuses a shown message that is gone', ['zero', 'two'], 'one', null],
        ['refuses a moved message without an ID', ['zero', 'added', undefined], undefined, null],
    ] as const)('%s once the complete conversation is loaded', async (_case, ids, shownId, expected) => {
        const message = (id: string | undefined): Message => ({ role: 'char', data: `text ${id}`, ...(id && { chatId: id }) })
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', ids.map(message)) })

        const acquired = await harness.operations.acquireCompleteMessageTarget(1, 'remove-message', message(shownId))

        expect(acquired?.target.absoluteIndex ?? null).toBe(expected)
        acquired?.release()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('saves an edit on its message when loading the complete conversation moved it', async () => {
        const one: Message = { role: 'char', data: 'one', chatId: 'one' }
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', [
            { role: 'user', data: 'zero', chatId: 'zero' }, { role: 'user', data: 'added', chatId: 'added' }, one,
        ]) })
        const rowKey = 'persistent-source|3|1' as ConversationViewportKey
        harness.setViewportRow({ key: rowKey, absoluteIndex: 1, message: one, sourceVersion: 3 })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey, message: one,
        })!

        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(intent, 'save')

        expect(acquired?.target).toMatchObject({ absoluteIndex: 2, message: one })
        acquired!.release()
    })

    const rowKey = 'persistent-source|3|1' as ConversationViewportKey
    const editorInput = (message: Message) =>
        ({ absoluteIndex: 1, sourceToken: 'persistent-source', sourceVersion: 3, rowKey, message })
    const identified = (ids: readonly string[]): Message[] => ids.map((chatId) => ({ role: 'char', data: `text ${chatId}`, chatId }))

    it.each([
        ['was prepared', () => Promise.resolve({ isCurrent: () => false, release: vi.fn(), soleId: false })],
        ['could not be prepared', () => Promise.reject(new Error('read failed'))],
        ['has a message of a longer response', () => Promise.resolve(null)],
    ] as const)('saves an editor that %s before the complete conversation replaced its rows', async (_case, prepare) => {
        const messages = identified(['zero', 'one', 'two'])
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', messages) })
        harness.setViewportRow({ key: rowKey, absoluteIndex: 1, message: messages[1], sourceVersion: 3 })
        const { session } = harness.current
        harness.setSession(null)
        const captureWindowedMessageMutation = vi.fn().mockResolvedValue(null).mockImplementationOnce(prepare)
        const operations = createSelectedConversationOperations({ ...harness.dependencies, captureWindowedMessageMutation })
        const intent = operations.captureMessageEditIntent(editorInput(messages[1]))!
        harness.setSession(session)
        session.replaceRange(session.positionAt(0), 1, [])
        harness.setViewportSnapshot({ sourceToken: 'complete-source', version: 1, storeRevision: 7, totalMessages: 2,
            keyAt: () => undefined, indexOfKey: () => -1, rowAt: () => undefined })

        const acquired = await operations.acquireCompleteMessageTargetForIntent(intent, 'save')

        expect(acquired?.target).toMatchObject({ kind: 'session', absoluteIndex: 0, message: messages[1] })
        acquired!.release()
    })

    it.each([
        ['with an ID', { role: 'char', data: 'one', chatId: 'one' }, {}],
        ['without an ID', { role: 'char', data: 'one' }, { chatId: 'given by the edit' }],
    ] as const)('saves an editor of a message %s that was disabled meanwhile', async (_case, message, added) => {
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', [{ role: 'user', data: 'zero' }, message]) })
        harness.setViewportRow({ key: rowKey, absoluteIndex: 1, message, sourceVersion: 3 })
        const intent = harness.operations.captureMessageEditIntent(editorInput(message))!
        const disabled: Message = { ...message, ...added, disabled: true }
        harness.current.session.edit(harness.current.session.locate(1), disabled)

        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(intent, 'save')

        expect(acquired?.target).toMatchObject({ absoluteIndex: 1, message: disabled })
        acquired!.release()
    })

    it.each([
        ['follows an ID that belonged to the message alone', true, 0],
        ['refuses an ID that was never known to belong to the message alone', false, null],
    ] as const)('%s when the complete conversation holds another text for an open editor', async (_case, soleId, expected) => {
        const messages = identified(['zero', 'one', 'two'])
        const harness = makeHarness({ current: makeCurrent('character-a', 'conversation-a', messages) })
        harness.setViewportRow({ key: rowKey, absoluteIndex: 1, message: messages[1], sourceVersion: 3 })
        const { session } = harness.current
        harness.setSession(null)
        const operations = createSelectedConversationOperations({ ...harness.dependencies,
            captureWindowedMessageMutation: vi.fn().mockResolvedValue({ isCurrent: () => false, release: vi.fn(), soleId }) })
        const intent = operations.captureMessageEditIntent(editorInput(messages[1]))!
        harness.setSession(session)
        session.replaceRange(session.positionAt(0), 2, [{ ...messages[1], data: 'text from elsewhere' }])

        const acquired = await operations.acquireCompleteMessageTargetForIntent(intent, 'save')

        expect(acquired?.target.absoluteIndex ?? null).toBe(expected)
        acquired?.release()
    })

    it.each([
        ['deletes the pressed message although its text changes meanwhile', 'one', 'text from elsewhere', 0],
        ['does not delete another message that is left with the same ID', 'two', 'text two', null],
    ] as const)('%s', async (_case, left, text, expected) => {
        const messages = identified(['zero', 'one', 'two'])
        if (left === 'two') messages[2].chatId = 'one'
        const current = makeCurrent('character-a', 'conversation-a', messages)
        const { session } = current
        const harness = makeHarness({ current, onAcquire: (_reason, target) => {
            session.replaceRange(session.positionAt(0), 3, [{ role: 'char', data: text, chatId: 'one' }])
            return makeLease(current, target).lease
        } })

        const acquired = await harness.operations.acquireCompleteMessageTarget(1, 'remove-message', messages[1])

        expect(acquired?.target.absoluteIndex ?? null).toBe(expected)
        acquired?.release()
    })

    it('rejects a lookup by id while the conversation is changing', async () => {
        const current = makeCurrent()
        const conversation = createMetadataOnlySelectedConversation(current.conversation)
        const harness = makeHarness({ current: { ...current, conversation }, selection: null })
        const operations = createSelectedConversationOperations({
            ...harness.dependencies, getCurrentSession: () => null, acquirePersistentRevision: vi.fn(),
        })

        await expect(operations.findUniqueMessage('target')).rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)
    })

    it('does not retarget an edit intent after the selected conversation changes', async () => {
        const original = makeSelection('character-a', 'conversation-a', 1, 7)
        const harness = makeHarness({ selection: original })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'one' },
        })
        harness.setSelection(makeSelection('character-b', 'conversation-b', 2, 8))

        await expect(harness.operations.acquireCompleteMessageTargetForIntent(
            intent!,
            'stale-windowed-edit',
        )).rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)
        expect(harness.acquireCompleteConversation).not.toHaveBeenCalled()
    })

    it('captures immutable edit evidence and compares it structurally after promotion', async () => {
        const originalMessage: Message = {
            data: 'one',
            role: 'char',
        }
        const current = makeCurrent('character-a', 'conversation-a', [
            { role: 'user', data: 'zero' },
            { role: 'char', data: 'one' },
        ])
        const harness = makeHarness({ current })
        harness.setViewportRow({
            key: 'persistent-source|3|1' as ConversationViewportKey,
            absoluteIndex: 1,
            message: originalMessage,
            sourceVersion: 3,
        })
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: originalMessage,
        })
        expect(intent).not.toBeNull()
        originalMessage.data = 'mutated after capture'

        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(
            intent!,
            'structural-evidence',
        )

        expect(acquired).not.toBeNull()
        acquired?.release()
    })

    it.each([
        ['source token', { sourceToken: 'other-source' }],
        ['source version', { sourceVersion: 4 }],
        ['row key', { key: 'other-key' as ConversationViewportKey }],
        ['absolute index', { absoluteIndex: 2 }],
        ['message evidence', { message: { role: 'char', data: 'other' } as Message }],
    ] as const)('rejects edit intent capture when the current viewport %s differs', (_label, change) => {
        const harness = makeHarness()
        const baselineRow = {
            key: 'persistent-source|3|1' as ConversationViewportKey,
            absoluteIndex: 1,
            message: { role: 'char', data: 'one' } as Message,
            sourceVersion: 3,
        }
        const row = { ...baselineRow, ...change }
        harness.setViewportRow(row)
        harness.setViewportSnapshot({
            sourceToken: 'sourceToken' in change ? change.sourceToken : 'persistent-source',
            version: 3,
            storeRevision: 7,
            totalMessages: 3,
            keyAt: (absoluteIndex) => absoluteIndex === row.absoluteIndex ? row.key : undefined,
            indexOfKey: (key) => key === row.key ? row.absoluteIndex : -1,
            rowAt: (absoluteIndex) => absoluteIndex === row.absoluteIndex ? row : undefined,
        })

        expect(harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'one' },
        })).toBeNull()
        expect(harness.acquireCompleteConversation).not.toHaveBeenCalled()
    })

    function captureRowOneIntent(harness: ReturnType<typeof makeHarness>) {
        const intent = harness.operations.captureMessageEditIntent({
            absoluteIndex: 1,
            sourceToken: 'persistent-source',
            sourceVersion: 3,
            rowKey: 'persistent-source|3|1' as ConversationViewportKey,
            message: { role: 'char', data: 'one' },
        })
        expect(intent).not.toBeNull()
        return intent!
    }

    function moveViewportRow(
        harness: ReturnType<typeof makeHarness>,
        absoluteIndex: number,
        message: Message,
    ) {
        const row = {
            key: 'persistent-source|3|1' as ConversationViewportKey,
            absoluteIndex,
            message,
            sourceVersion: 4,
        }
        harness.setViewportRow(row)
        harness.setViewportSnapshot({
            sourceToken: 'persistent-source',
            version: 4,
            storeRevision: 7,
            totalMessages: harness.current.session.totalMessages,
            keyAt: (index) => index === absoluteIndex ? row.key : undefined,
            indexOfKey: (key) => key === row.key ? absoluteIndex : -1,
            rowAt: (index) => index === absoluteIndex ? row : undefined,
        })
        return {
            absoluteIndex,
            sourceToken: 'persistent-source',
            sourceVersion: row.sourceVersion,
            rowKey: row.key,
            message,
        }
    }

    it('moves an edit intent with its row after an earlier message is removed', async () => {
        const harness = makeHarness()
        const intent = captureRowOneIntent(harness)
        const { session } = harness.current
        session.replaceRange(session.positionAt(0), 1, [])
        const position = moveViewportRow(harness, 0, { role: 'char', data: 'one' })

        // The stale position now holds the neighboring message.
        await expect(harness.operations.acquireCompleteMessageTargetForIntent(
            intent,
            'stale-position-edit',
        )).resolves.toBeNull()

        const rebound = harness.operations.rebindMessageEditIntent(intent, position)
        expect(rebound).toMatchObject({ absoluteIndex: 0, sourceVersion: 4, rowKey: position.rowKey })
        expect(rebound.messageEvidence).toBe(intent.messageEvidence)
        expect(Object.isFrozen(rebound)).toBe(true)

        const acquired = await harness.operations.acquireCompleteMessageTargetForIntent(
            rebound,
            'moved-edit',
        )
        expect(acquired?.target).toMatchObject({
            absoluteIndex: 0,
            message: { role: 'char', data: 'one' },
        })
        acquired?.release()
    })

    it('keeps the original intent so a moved edit refuses a concurrent change', async () => {
        const harness = makeHarness()
        const intent = captureRowOneIntent(harness)
        const { session } = harness.current
        const changed: Message = { role: 'char', data: 'changed elsewhere' }
        session.replaceRange(session.positionAt(0), 2, [changed])
        const position = moveViewportRow(harness, 0, changed)

        expect(harness.operations.rebindMessageEditIntent(intent, position)).toBe(intent)

        await expect(harness.operations.acquireCompleteMessageTargetForIntent(
            intent,
            'concurrently-changed-edit',
        )).resolves.toBeNull()
        expect(harness.current.conversation.message.map((message) => message.data)).toEqual([
            'changed elsewhere',
            'two',
        ])
    })

    it.each([
        ['source token', { sourceToken: 'other-source' }],
        ['source version', { sourceVersion: 5 }],
        ['row key', { rowKey: 'other-key' as ConversationViewportKey }],
        ['absolute index', { absoluteIndex: 1 }],
    ] as const)('does not rebind an edit intent to a stale viewport %s', (_label, change) => {
        const harness = makeHarness()
        const intent = captureRowOneIntent(harness)
        const position = moveViewportRow(harness, 0, { role: 'char', data: 'one' })

        expect(harness.operations.rebindMessageEditIntent(intent, { ...position, ...change })).toBe(intent)
    })

    it('invokes the operation before a queued post-acquire navigation invalidates authority', async () => {
        const harness = makeHarness()
        const operation = vi.fn((context) => {
            const current = context.requireCurrent()
            expect(current.session.isActive).toBe(true)
            return current.conversation.id
        })

        const pending = harness.operations.withCompleteSelectedConversation(
            'post-acquire-navigation',
            operation,
        )
        queueMicrotask(() => {
            harness.current.session.invalidate()
            harness.setSession(null)
            harness.setSelection(makeSelection('character-b', 'conversation-b', 2))
        })

        await expect(pending).resolves.toBe('conversation-a')
        expect(operation).toHaveBeenCalledOnce()
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('releases exactly once when message count inspection fails', async () => {
        const harness = makeHarness()
        vi.spyOn(harness.current.session, 'totalMessages', 'get').mockImplementation(() => {
            throw new Error('message count unavailable')
        })

        await expect(harness.operations.acquireCompleteMessageTarget(
            1,
            'message-count-failure',
        )).rejects.toThrow('message count unavailable')
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it('keeps the same complete session authoritative after a save during an operation', async () => {
        const harness = makeHarness()
        const operationStarted = deferred<void>()
        const resumeOperation = deferred<void>()
        const pending = harness.operations.withCompleteSelectedConversation(
            'generation-save',
            async (context) => {
                const before = context.requireCurrent()
                operationStarted.resolve()
                await resumeOperation.promise
                const after = context.requireCurrent()
                expect(after.session).toBe(before.session)
                expect(after.conversation).toBe(before.conversation)
                return after.selection.storeRevision
            },
        )
        await operationStarted.promise
        harness.current.session.advanceStoreRevision(8)
        harness.setSelection(
            makeSelection('character-a', 'conversation-a', 1, 8),
        )
        resumeOperation.resolve()

        await expect(pending).resolves.toBe(8)
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })

    it.each(['navigation', 'session', 'revision-mismatch'] as const)(
        'rejects %s changes after an operation starts even with the same conversation IDs',
        async (change) => {
            const harness = makeHarness()
            const operationStarted = deferred<void>()
            const resumeOperation = deferred<void>()
            const pending = harness.operations.withCompleteSelectedConversation(
                'generation-stale-authority',
                async (context) => {
                    context.requireCurrent()
                    operationStarted.resolve()
                    await resumeOperation.promise
                    context.requireCurrent().conversation.message[0].data =
                        'stale mutation'
                },
            )
            await operationStarted.promise
            if (change === 'session') harness.setCurrent(makeCurrent())
            harness.setSelection(
                makeSelection(
                    'character-a',
                    'conversation-a',
                    change === 'navigation' ? 2 : 1,
                    change === 'revision-mismatch' ? 8 : 7,
                ),
            )
            resumeOperation.resolve()

            await expect(pending).rejects.toBeInstanceOf(
                SelectedConversationPromotionStaleError,
            )
            expect(harness.current.conversation.message[0].data).toBe('zero')
            expect(harness.defaultLease.release).toHaveBeenCalledOnce()
        },
    )

    it('requires fresh authority before mutating after an async suspension', async () => {
        const harness = makeHarness()
        const operationStarted = deferred<void>()
        const resumeOperation = deferred<void>()
        const originalMessage = harness.current.conversation.message[0].data

        const pending = harness.operations.withCompleteSelectedConversation(
            'async-freshness',
            async (context) => {
                operationStarted.resolve()
                await resumeOperation.promise
                context.requireCurrent().conversation.message[0].data = 'stale mutation'
            },
        )
        await operationStarted.promise
        harness.current.session.invalidate()
        harness.setSession(null)
        harness.setSelection(makeSelection('character-b', 'conversation-b', 2))
        resumeOperation.resolve()

        await expect(pending).rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)
        expect(harness.current.conversation.message[0].data).toBe(originalMessage)
        expect(harness.defaultLease.release).toHaveBeenCalledOnce()
    })
})
