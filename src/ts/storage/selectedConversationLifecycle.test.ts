import 'fake-indexeddb/auto'
import { describe, expect, it, vi } from 'vitest'
import { ActiveWorkingSet, SelectedConversationPromotionStaleError } from './activeWorkingSet.svelte'
import type { Chat, Database, Message, character } from './database.svelte'
import type {
    ConversationWindowQuery,
    PersistentDataStore,
} from './persistentDataStore'
import { createStoreStub } from './persistentDataStore.testSupport'
import {
    PersistentConversationViewportSource,
} from '../conversationViewportSource'
import {
    captureVariables,
    cloneConversationMetadata,
    isMetadataOnlySelectedConversation,
    variableEdits,
} from './selectedConversationLifecycle'
import { IndexedDbPersistentDataStore } from './indexedDbPersistentDataStore'
import {
    capturePersistentRoot,
    createPersistentDataRuntime,
    publishPersistentConversationReplacementToWorkingSet,
    type PersistentDataRuntime,
    type PersistentDataRuntimeStateAdapter,
} from './persistentDataRuntime'
import type { SaveCoordinatorClock } from './saveCoordinator'
import { createConversationSummaryStubFromChat } from './conversationResidency'
import { createSelectedConversationOperations } from '../selectedConversationOperations'
import { readSelectedConversationLatestTail } from '../selectedConversationTail'
import { captureGenerationConversationOperation } from '../process/generationConversationOperation'

function makeChat(messageCount: number): Chat {
    return {
        id: 'chat-a',
        name: 'Selected',
        note: 'note',
        localLore: [],
        message: Array.from({ length: messageCount }, (_, index) => ({
            role: index % 2 === 0 ? 'user' as const : 'char' as const,
            data: `message-${index}`,
            chatId: `message-${index}`,
        })),
    }
}

function makeCharacter(conversation: Chat): character {
    return {
        type: 'character',
        chaId: 'char-a',
        name: 'Alpha',
        chatPage: 0,
        chats: [conversation],
    } as unknown as character
}

function makeHarness(messageCount = 10_000) {
    const persistedConversation = makeChat(messageCount)
    let resident = makeCharacter(structuredClone(persistedConversation))
    let selectedCharacterId = resident.chaId
    let allowWindowed = true
    let operationActive = false
    let operationActiveListener: ((active: boolean) => void) | null = null
    let pendingPersistence = false
    let transitionActive = false
    const storeRevision = 7
    let coordinatorRevision = storeRevision
    const readConversation = vi.fn(async (characterId: string, conversationId: string) => (
        characterId === resident.chaId && conversationId === persistedConversation.id
            ? { revision: storeRevision, value: structuredClone(persistedConversation) }
            : null
    ))
    const readConversationWindow = vi.fn(async (input: ConversationWindowQuery) => {
        if (
            input.characterId !== resident.chaId ||
            input.conversationId !== persistedConversation.id
        ) return null
        const startIndex = Math.min(messageCount, input.startIndex ?? 0)
        const endIndex = Math.min(messageCount, startIndex + input.limit)
        return {
            revision: storeRevision,
            value: {
                characterId: resident.chaId,
                conversationId: persistedConversation.id!,
                startIndex,
                endIndex,
                totalMessages: messageCount,
                hasMoreBefore: startIndex > 0,
                hasMoreAfter: endIndex < messageCount,
                messages: structuredClone(
                    persistedConversation.message.slice(startIndex, endIndex),
                ),
            },
        }
    })
    const store = createStoreStub({
        readConversation,
        readConversationWindow,
    })
    const coordinator = {
        revision: storeRevision,
        mutationGeneration: 0,
        hasPendingPersistenceWork: false,
        initialize: vi.fn(),
        flushPendingData: vi.fn(async () => undefined),
        replacePersistentDatabase: vi.fn(async () => undefined),
        adoptHydratedCharacter: vi.fn(() => true),
        markPersistentDataDirty: vi.fn(),
        adoptWindowedSelectedConversation: vi.fn(() => true),
        advanceWindowedSelectedConversationRevision: vi.fn(() => true),
        runSelectedConversationTransition: <T>(transition: () => T): T => {
            if (pendingPersistence || transitionActive) {
                throw new Error('selected conversation transition is busy')
            }
            transitionActive = true
            try {
                return transition()
            } finally {
                transitionActive = false
            }
        },
        recordActiveConversationMutation: vi.fn(),
    }
    Object.defineProperty(coordinator, 'hasPendingPersistenceWork', {
        get: () => pendingPersistence,
    })
    Object.defineProperty(coordinator, 'revision', {
        get: () => coordinatorRevision,
    })
    const published = vi.fn((
        _characterId: string,
        conversation: Chat,
        nextCharacter?: character,
    ) => {
        if (nextCharacter) resident = nextCharacter
        else resident.chats[resident.chatPage ?? 0] = conversation
    })
    const dependencies = {
        store,
        coordinator,
        getSelectedCharacterId: () => selectedCharacterId,
        getResidentCharacter: (id) => id === resident.chaId ? resident : null,
        publishCharacter: (character) => {
            resident = character as character
            selectedCharacterId = character.chaId
        },
        publishConversation: published,
        canUseWindowedSelectedConversation: () => allowWindowed,
        isConversationOperationActive: () => operationActive,
        subscribeConversationOperationActive: (listener: (active: boolean) => void) => {
            operationActiveListener = listener
            listener(operationActive)
            return () => {
                if (operationActiveListener === listener) operationActiveListener = null
            }
        },
        conversationViewportRowBudget: 64,
    }
    const workingSet = new ActiveWorkingSet(dependencies)
    workingSet.installCommittedWorkingSet(
        { username: 'Fixture', characters: [resident] } as unknown as Database,
        storeRevision,
    )
    return {
        coordinator,
        persistedConversation,
        published,
        readConversation,
        readConversationWindow,
        workingSet,
        getResident: () => resident,
        replaceResidentConversation: (conversation: Chat | null) => {
            resident = {
                ...resident,
                chats: conversation === null ? [] : [conversation],
                chatPage: conversation === null ? -1 : 0,
            }
        },
        setSelectedCharacterId: (value: string) => {
            selectedCharacterId = value
        },
        setAllowWindowed: (value: boolean) => {
            allowWindowed = value
        },
        setOperationActive: (value: boolean) => {
            operationActive = value
            operationActiveListener?.(value)
        },
        setPendingPersistence: (value: boolean) => {
            pendingPersistence = value
        },
        setCoordinatorRevision: (value: number) => {
            coordinatorRevision = value
        },
        setReadConversation: (implementation: typeof readConversation) => {
            readConversation.mockImplementation(implementation)
        },
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

async function flushScheduledDemotion(): Promise<void> {
    await Promise.resolve()
    await Promise.resolve()
}

describe('selected conversation lifecycle', () => {
    it('isolates metadata edits without reading unrelated variables', () => {
        const chat = makeChat(0)
        let reads = 0
        chat.scriptstate = { $one: 'before', get $large() { reads++; return 'untouched' } }
        const copy = cloneConversationMetadata(chat)
        chat.scriptstate.$one = 'live'
        expect(copy.scriptstate!.$one).toBe('before')
        copy.scriptstate!.$one = 'draft'
        expect(chat.scriptstate.$one).toBe('live')
        expect(reads).toBe(0)
    })

    it('keeps the old value when a variable object is moved then edited through its original reference', () => {
        const chat = { scriptstate: { a: { x: 1 } } as Record<string, { x: number }> }
        captureVariables(chat)
        const moved = chat.scriptstate.a
        chat.scriptstate.b = moved
        delete chat.scriptstate.a
        const before = captureVariables(chat) as Record<string, unknown>
        moved.x = 2
        const after = captureVariables(chat) as Record<string, unknown>
        expect(variableEdits(before, after).set).toEqual([['b', { x: 2 }]])
    })

    it('keeps generation and durable metadata through a real persisted conversation replacement', async () => {
        let workingCopy = {
            username: 'Synthetic',
            characters: [makeCharacter(makeChat(3))],
        } as unknown as Database
        const store = new IndexedDbPersistentDataStore(
            `metadata-publication-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(workingCopy)
        const runtime = createPersistentDataRuntime({
            store,
            prepareDatabase: async (candidate) => candidate,
            state: {
                captureRoot: () => capturePersistentRoot(workingCopy),
                captureSelectedCharacter: () => workingCopy.characters[0],
                captureCharacter: (id) =>
                    workingCopy.characters.find((character) => character.chaId === id) ?? null,
                getSelectedCharacterId: () => 'char-a',
                getSelectedConversationId: () => 'chat-a',
                replaceDatabase: (next) => {
                    workingCopy = next
                },
                publishCharacter: (next) => {
                    workingCopy.characters[0] = next
                },
                publishConversation: (_id, chat) => {
                    workingCopy.characters[0].chats[0] = chat
                },
                publishConversationReplacement: (result) => {
                    const target = runtime.captureSelectedConversationTarget()!
                    const session = runtime.getActiveConversationSession()!
                    publishPersistentConversationReplacementToWorkingSet(workingCopy, result)
                    runtime.refreshSelectedConversationAfterReplacement(target, session)
                },
                canUseWindowedSelectedConversation: () => false,
                isConversationOperationActive: () => true,
            },
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        const lease = await runtime.acquireCompleteConversation('test-generation')
        const conversation = workingCopy.characters[0].chats[0]
        const output = captureGenerationConversationOperation({
            session: lease.session,
            getCurrentSession: () => runtime.getActiveConversationSession(),
            chat: conversation,
            getCurrentChat: () => workingCopy.characters[0].chats[0],
            continueLast: true,
        })
        const replacement = structuredClone(conversation)
        replacement.scriptstate = { $bridge: 'on' }
        Object.assign(replacement.message[2], { __translation: 'saved-record' })
        await runtime.replacePersistentConversation(
            'char-a',
            'chat-a',
            'plugin-setChatToIndex',
            replacement,
        )
        expect(runtime.getActiveConversationSession()).toBe(lease.session)
        expect(output.commitData('continued response')).toBe(true)
        await runtime.flushPendingData('continued-generation')
        const durable = (await store.readConversation('char-a', 'chat-a'))!.value
        expect(durable.scriptstate).toEqual({ $bridge: 'on' })
        expect(durable.message[2]).toMatchObject({
            data: 'continued response',
            __translation: 'saved-record',
        })
        const source = runtime.getActiveConversationViewportSource()!
        await source.ensureRange({ startIndex: 2, limit: 1, reason: 'viewport' })
        expect(source.snapshot().rowAt(2)?.message.data).toBe('continued response')
        output.release()
        lease.release()
        expect(lease.session.activePinReasons).toEqual([])
    })
    it('preserves the exact lease-owned session after persisted metadata publication', async () => {
        const harness = makeHarness(3)
        harness.setOperationActive(true)
        await flushScheduledDemotion()
        const target = harness.workingSet.captureSelectedConversationTarget()!
        const lease = await harness.workingSet.acquireCompleteConversation('plugin-setter', target)
        const oldSession = lease.session
        const replacement = {
            ...structuredClone(harness.getResident().chats[0]),
            note: 'published replacement',
        }
        harness.setCoordinatorRevision(8)
        oldSession.advanceStoreRevision(8)
        harness.replaceResidentConversation(replacement)

        expect(oldSession.matchesConversation('char-a', replacement)).toBe(false)
        lease.release()
        expect(
            harness.workingSet.refreshSelectedConversationAfterReplacement(
                lease.target,
                oldSession,
            ),
        ).toBe(true)

        const refreshed = harness.workingSet.activeConversationSession
        expect(refreshed).toBe(oldSession)
        expect(refreshed?.matchesConversation('char-a', harness.getResident().chats[0])).toBe(true)
        expect(harness.getResident().chats[0].note).toBe('published replacement')
        const source = harness.workingSet.activeConversationViewportSource!
        await source.ensureRange({ startIndex: 0, limit: 1, reason: 'viewport' })
        expect(source.snapshot().rowAt(0)?.message.data).toBe('message-0')
        expect(refreshed?.storeRevision).toBe(8)
        expect(oldSession.isActive).toBe(true)
    })

    it('does not refresh when precommit failure or compensation leaves ownership unchanged', async () => {
        const harness = makeHarness(3)
        harness.setOperationActive(true)
        await flushScheduledDemotion()
        const target = harness.workingSet.captureSelectedConversationTarget()!
        const lease = await harness.workingSet.acquireCompleteConversation('plugin-setter', target)
        const oldSession = lease.session
        oldSession.append({ role: 'user', data: 'concurrent compensation owner' })
        const version = oldSession.version

        lease.release()
        expect(harness.workingSet.refreshSelectedConversationAfterReplacement(
            lease.target,
            oldSession,
        )).toBe(false)
        expect(harness.workingSet.activeConversationSession).toBe(oldSession)
        expect(oldSession.isActive).toBe(true)
        expect(oldSession.version).toBe(version)
    })

    it('leaves a newer same-ID navigation session untouched', async () => {
        const harness = makeHarness(3)
        harness.setOperationActive(true)
        await flushScheduledDemotion()
        const oldTarget = harness.workingSet.captureSelectedConversationTarget()!
        const oldLease = await harness.workingSet.acquireCompleteConversation(
            'plugin-setter',
            oldTarget,
        )
        const replacement = {
            ...structuredClone(harness.getResident().chats[0]),
            note: 'newer same-ID navigation',
        }
        harness.replaceResidentConversation(replacement)
        harness.setCoordinatorRevision(8)
        harness.workingSet.installCommittedWorkingSet({
            username: 'Newer session',
            characters: [harness.getResident()],
        } as unknown as Database, 8)
        const newerSession = harness.workingSet.activeConversationSession
        expect(newerSession).not.toBe(oldLease.session)
        expect(newerSession?.matchesConversation('char-a', replacement)).toBe(true)
        const newerPin = newerSession!.acquirePin('streaming')
        newerSession!.append({ role: 'char', data: 'newer pending work' })
        const newerToken = newerSession!.sessionToken
        const newerVersion = newerSession!.version

        oldLease.release()
        expect(harness.workingSet.refreshSelectedConversationAfterReplacement(
            oldLease.target,
            oldLease.session,
        )).toBe(false)
        expect(harness.workingSet.activeConversationSession).toBe(newerSession)
        expect(newerSession?.isActive).toBe(true)
        expect(newerSession?.sessionToken).toBe(newerToken)
        expect(newerSession?.version).toBe(newerVersion)
        expect(newerSession?.pinCount('streaming')).toBe(1)
        newerPin.release()
    })

    it.each(['removed', 'chatPage changed', 'deselected'] as const)(
        'clears only the still-owned session when its chat is %s',
        async (outcome) => {
            const harness = makeHarness(3)
            harness.setOperationActive(true)
            await flushScheduledDemotion()
            const target = harness.workingSet.captureSelectedConversationTarget()!
            const lease = await harness.workingSet.acquireCompleteConversation(
                'plugin-setter',
                target,
            )
            if (outcome === 'removed') harness.replaceResidentConversation(null)
            else if (outcome === 'chatPage changed') {
                harness.getResident().chats.push({
                    id: 'chat-b',
                    name: 'New selected chat',
                    note: '',
                    localLore: [],
                    message: [],
                })
                harness.getResident().chatPage = 1
            } else harness.setSelectedCharacterId('different-character')

            lease.release()
            expect(harness.workingSet.refreshSelectedConversationAfterReplacement(
                lease.target,
                lease.session,
            )).toBe(false)
            expect(harness.workingSet.selectedConversationMode).toBeNull()
            expect(harness.workingSet.activeConversationSession).toBeNull()
        },
    )

    it('automatically demotes a 10k complete owner after activation', async () => {
        const harness = makeHarness()

        await flushScheduledDemotion()

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
        expect(harness.workingSet.activeConversationViewportSource?.snapshot()).toMatchObject({
            totalMessages: 10_000,
            storeRevision: 7,
        })
        expect(harness.coordinator.adoptWindowedSelectedConversation).toHaveBeenCalledOnce()
    })

    it('demotes after the final generation blocker transitions to idle', async () => {
        const harness = makeHarness(10_000)
        harness.setOperationActive(true)
        await flushScheduledDemotion()
        expect(harness.workingSet.selectedConversationMode).toBe('complete')

        harness.setOperationActive(false)
        await flushScheduledDemotion()

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
    })

    it('automatically demotes after persistence acknowledgement releases ownership', async () => {
        const harness = makeHarness(10_000)
        const session = harness.workingSet.activeConversationSession!
        session.append({ role: 'user', data: 'persisted', chatId: 'persisted' })
        const attempt = session.beginPersistence(session.version)
        harness.setCoordinatorRevision(8)

        attempt.acknowledge(8)
        await flushScheduledDemotion()

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.captureSelectedConversationAuthority()).toMatchObject({
            persistedSessionVersion: 1,
            sessionVersion: 1,
            storeRevision: 8,
            totalMessages: 10_001,
        })
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
    })

    it('coalesces final blocker releases into one automatic demotion attempt', async () => {
        const harness = makeHarness(10_000)
        const session = harness.workingSet.activeConversationSession!
        const editor = session.acquirePin('editor')
        const prompt = session.acquirePin('prompt')
        await flushScheduledDemotion()
        expect(harness.workingSet.selectedConversationMode).toBe('complete')

        editor.release()
        prompt.release()
        await flushScheduledDemotion()

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.coordinator.adoptWindowedSelectedConversation).toHaveBeenCalledOnce()
    })

    it('hands a viewport-only owner to the persistent source without exposing messages', async () => {
        const harness = makeHarness(10_000)
        const completeSource = harness.workingSet.activeConversationViewportSource!
        const viewport = completeSource.acquireRangePin(9_936, 10_000, 'viewport')

        await flushScheduledDemotion()

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(completeSource.snapshot().totalMessages).toBe(0)
        expect(harness.workingSet.activeConversationViewportSource).toBeInstanceOf(
            PersistentConversationViewportSource,
        )
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
        expect(() => viewport.release()).not.toThrow()
    })

    it('demotes a 10k complete owner to a throwing metadata shell and persistent source', () => {
        const harness = makeHarness()
        const completeSession = harness.workingSet.activeConversationSession!
        const completeSource = harness.workingSet.activeConversationViewportSource!
        const target = harness.workingSet.captureSelectedConversationTarget()!

        expect(harness.workingSet.tryDemoteSelectedConversation(target)).toBe(true)

        const shell = harness.getResident().chats[0]
        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(completeSession.isActive).toBe(false)
        expect((completeSession as unknown as { conversation: Chat | null }).conversation).toBeNull()
        const releasedSource = completeSource as unknown as {
            captureCurrent: (() => unknown) | null
            identityRegistry: {
                registeredObjectOccurrences: Map<unknown, unknown>
            }
        }
        expect(releasedSource.captureCurrent).toBeNull()
        expect(releasedSource.identityRegistry.registeredObjectOccurrences.size).toBe(0)
        expect(() => completeSource.snapshot().totalMessages).not.toThrow()
        expect(completeSource.snapshot().totalMessages).toBe(0)
        expect(isMetadataOnlySelectedConversation(shell)).toBe(true)
        expect(() => shell.message).toThrow('metadata-only')
        expect(Object.keys(shell)).not.toContain('message')
        const traversedKeys: string[] = []
        for (const key in shell) traversedKeys.push(key)
        expect(traversedKeys).not.toContain('message')
        expect(JSON.stringify(shell)).not.toContain('"message"')
        expect(harness.workingSet.activeConversationViewportSource).toBeInstanceOf(
            PersistentConversationViewportSource,
        )
        expect(
            harness.workingSet.activeConversationViewportSource?.snapshot().totalMessages,
        ).toBe(10_000)
        expect(harness.coordinator.adoptWindowedSelectedConversation).toHaveBeenCalledOnce()
        expect(harness.workingSet.captureSelectedConversationAuthority()).toMatchObject({
            kind: 'windowed',
            characterId: 'char-a',
            conversationId: 'chat-a',
            storeRevision: 7,
            totalMessages: 10_000,
        })
    })

    it('publishes the windowed authority before exposing the metadata shell', () => {
        const harness = makeHarness(3)
        harness.published.mockImplementationOnce((
            _characterId: string,
            conversation: Chat,
            nextCharacter?: character,
        ) => {
            expect(isMetadataOnlySelectedConversation(conversation)).toBe(true)
            expect(harness.workingSet.captureSelectedConversationAuthority()).toMatchObject({
                kind: 'windowed',
                totalMessages: 3,
            })
            expect(() => conversation.message).toThrow('metadata-only')
            if (nextCharacter) {
                Object.assign(harness.getResident(), nextCharacter)
            }
        })

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
    })

    it('promotes one exact windowed target once and returns independent idempotent leases', async () => {
        const harness = makeHarness(10_000)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const windowedTarget = harness.workingSet.captureSelectedConversationTarget()!

        const firstPromise = harness.workingSet.acquireCompleteConversation(
            'legacy-script',
            windowedTarget,
        )
        const secondPromise = harness.workingSet.acquireCompleteConversation(
            'legacy-script',
            windowedTarget,
        )
        const [first, second] = await Promise.all([firstPromise, secondPromise])

        expect(harness.coordinator.flushPendingData).toHaveBeenCalledOnce()
        expect(harness.readConversation).toHaveBeenCalledOnce()
        expect(first.session).toBe(second.session)
        expect(first.target).not.toEqual(windowedTarget)
        expect(first.target).toEqual(harness.workingSet.captureSelectedConversationTarget())
        expect(first.session.pinCount('compatibility')).toBe(2)
        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(harness.getResident().chats[0].message).toHaveLength(10_000)
        first.release()
        first.release()
        expect(first.session.pinCount('compatibility')).toBe(1)
        second.release()
        second.release()
        expect(first.session.pinCount('compatibility')).toBe(0)
    })

    it('discards a promotion read when navigation changes and never publishes the full owner', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        const read = deferred<Awaited<ReturnType<typeof harness.readConversation>>>()
        harness.setReadConversation(vi.fn(() => read.promise) as typeof harness.readConversation)
        const publishCount = harness.published.mock.calls.length

        const promotion = harness.workingSet.acquireCompleteConversation('stale', target)
        await Promise.resolve()
        harness.workingSet.invalidateNavigation()
        read.resolve({ revision: 7, value: structuredClone(harness.persistedConversation) })

        await expect(promotion).rejects.toThrow('changed during complete promotion')
        expect(harness.published).toHaveBeenCalledTimes(publishCount)
        expect(harness.workingSet.selectedConversationMode).toBeNull()
    })

    it('rejects the previous complete target while another conversation is activating', async () => {
        const harness = makeHarness(3)
        const flush = deferred<void>()
        harness.coordinator.flushPendingData.mockReturnValueOnce(flush.promise)

        const activation = harness.workingSet.activateConversation('chat-b')
        const staleTarget = harness.workingSet.captureSelectedConversationTarget()!

        expect(staleTarget.navigationGeneration).not.toBe(
            harness.workingSet.navigationGenerationToken,
        )
        expect(harness.workingSet.tryDemoteSelectedConversation(staleTarget)).toBe(false)
        await expect(
            harness.workingSet.acquireCompleteConversation('stale-navigation', staleTarget),
        ).rejects.toThrow('changed during complete promotion')
        flush.resolve()
        await expect(activation).rejects.toThrow('was not found')
    })

    it('rejects the previous windowed target after navigation starts from its promotion', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const flush = deferred<void>()
        harness.coordinator.flushPendingData.mockReturnValueOnce(flush.promise)

        const activation = harness.workingSet.activateConversation('chat-b')
        const staleTarget = harness.workingSet.captureSelectedConversationTarget()!

        expect(staleTarget.navigationGeneration).toBe(
            harness.workingSet.navigationGenerationToken,
        )
        flush.resolve()
        await expect(activation).rejects.toThrow('was not found')
        expect(staleTarget.navigationGeneration).not.toBe(
            harness.workingSet.navigationGenerationToken,
        )
        await expect(
            harness.workingSet.acquireCompleteConversation('stale-navigation', staleTarget),
        ).rejects.toThrow('changed during complete promotion')
    })

    it('keeps the windowed owner when the promotion read returns another revision', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        harness.setReadConversation(vi.fn(async () => ({
            revision: 8,
            value: structuredClone(harness.persistedConversation),
        })) as typeof harness.readConversation)

        await expect(
            harness.workingSet.acquireCompleteConversation('stale-revision', target),
        ).rejects.toThrow('changed during complete promotion')

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
        expect(harness.workingSet.captureSelectedConversationAuthority()).not.toBeNull()
    })

    it('waits for background persistence queued during the promotion read', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        harness.setReadConversation(vi.fn(async () => {
            harness.setPendingPersistence(true)
            return { revision: 7, value: structuredClone(harness.persistedConversation) }
        }) as typeof harness.readConversation)
        harness.coordinator.flushPendingData.mockImplementation(async () => {
            harness.setPendingPersistence(false)
        })

        const lease = await harness.workingSet.acquireCompleteConversation('bound-editor', target)

        expect(harness.coordinator.flushPendingData).toHaveBeenCalledTimes(2)
        expect(harness.readConversation).toHaveBeenCalledOnce()
        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(lease.session.totalMessages).toBe(3)
        lease.release()
    })

    it('reads the conversation again when background persistence moves the promotion revision', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        let revision = 7
        harness.setReadConversation(vi.fn(async () => {
            if (revision === 7) harness.setPendingPersistence(true)
            return { revision, value: structuredClone(harness.persistedConversation) }
        }) as typeof harness.readConversation)
        harness.coordinator.flushPendingData.mockImplementation(async () => {
            if (!harness.coordinator.hasPendingPersistenceWork) return
            harness.setPendingPersistence(false)
            revision = 8
            harness.setCoordinatorRevision(8)
            harness.workingSet.captureSelectedConversationAuthority()!.overlay!.advanceUntouched(7, 8)
            harness.workingSet.advanceStoreRevision(8, undefined, true)
        })

        const lease = await harness.workingSet.acquireCompleteConversation('bound-editor', target)

        expect(harness.readConversation).toHaveBeenCalledTimes(2)
        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(lease.target.storeRevision).toBe(8)
        lease.release()
    })

    it('stops settling a promotion when background persistence never drains', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        harness.setReadConversation(vi.fn(async () => {
            harness.setPendingPersistence(true)
            return { revision: 7, value: structuredClone(harness.persistedConversation) }
        }) as typeof harness.readConversation)
        harness.coordinator.flushPendingData.mockImplementation(async () => {
            if (harness.coordinator.flushPendingData.mock.calls.length > 64) {
                throw new Error('unbounded promotion settle')
            }
        })

        await expect(harness.workingSet.acquireCompleteConversation('bound-editor', target))
            .rejects.toThrow('selected conversation transition is busy')

        expect(harness.coordinator.flushPendingData).toHaveBeenCalledTimes(9)
        expect(harness.readConversation).toHaveBeenCalledOnce()
        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
    })

    it('refuses a promotion after bounded rereads when persistence keeps moving its revision', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        let revision = 7
        harness.setReadConversation(vi.fn(async () => {
            if (harness.readConversation.mock.calls.length > 16) {
                throw new Error('unbounded promotion reread')
            }
            harness.setPendingPersistence(true)
            return { revision, value: structuredClone(harness.persistedConversation) }
        }) as typeof harness.readConversation)
        harness.coordinator.flushPendingData.mockImplementation(async () => {
            if (!harness.coordinator.hasPendingPersistenceWork) return
            harness.setPendingPersistence(false)
            revision++
            harness.setCoordinatorRevision(revision)
            harness.workingSet.captureSelectedConversationAuthority()!.overlay!.advanceUntouched(revision - 1, revision)
            harness.workingSet.advanceStoreRevision(revision, undefined, true)
        })

        await expect(harness.workingSet.acquireCompleteConversation('bound-editor', target))
            .rejects.toBeInstanceOf(SelectedConversationPromotionStaleError)

        expect(harness.readConversation).toHaveBeenCalledTimes(4)
        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.captureSelectedConversationTarget()?.storeRevision).toBe(revision)
    })

    it('keeps the windowed owner when complete adoption fails after publication', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        harness.coordinator.adoptHydratedCharacter.mockReturnValueOnce(false)

        await expect(
            harness.workingSet.acquireCompleteConversation('failed-adoption', target),
        ).rejects.toThrow('complete selected conversation was not adopted')

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(() => harness.getResident().chats[0].message).toThrow('metadata-only')
        expect(harness.workingSet.captureSelectedConversationAuthority()).not.toBeNull()
    })

    it('clears promotion authority when publication rollback also fails', async () => {
        const harness = makeHarness(3)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const target = harness.workingSet.captureSelectedConversationTarget()!
        harness.coordinator.adoptHydratedCharacter.mockReturnValueOnce(false)
        harness.published
            .mockImplementationOnce((_characterId, _conversation, nextCharacter) => {
                if (nextCharacter) Object.assign(harness.getResident(), nextCharacter)
            })
            .mockImplementationOnce(() => {
                throw new Error('rollback publication failed')
            })

        await expect(
            harness.workingSet.acquireCompleteConversation('failed-rollback', target),
        ).rejects.toThrow('complete selected conversation was not adopted')

        expect(harness.workingSet.selectedConversationMode).toBeNull()
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(harness.workingSet.captureSelectedConversationAuthority()).toBeNull()
    })

    it.each([
        ['scalable policy', (harness: ReturnType<typeof makeHarness>) =>
            harness.setAllowWindowed(false)],
        ['active operation', (harness: ReturnType<typeof makeHarness>) =>
            harness.setOperationActive(true)],
        ['pending persistence', (harness: ReturnType<typeof makeHarness>) =>
            harness.setPendingPersistence(true)],
        ['store revision mismatch', (harness: ReturnType<typeof makeHarness>) =>
            harness.setCoordinatorRevision(8)],
        ['streaming metadata', (harness: ReturnType<typeof makeHarness>) => {
            harness.getResident().chats[0].isStreaming = true
        }],
    ])('keeps complete ownership when the %s gate is closed', (_name, closeGate) => {
        const harness = makeHarness(3)
        const session = harness.workingSet.activeConversationSession!
        closeGate(harness)

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(false)
        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(harness.workingSet.activeConversationSession).toBe(session)
        expect(session.isActive).toBe(true)
        expect(harness.getResident().chats[0].message).toHaveLength(3)
        expect(harness.coordinator.adoptWindowedSelectedConversation).not.toHaveBeenCalled()
    })

    it('keeps complete ownership while the session is dirty or in a transaction', () => {
        const dirtyHarness = makeHarness(3)
        dirtyHarness.workingSet.activeConversationSession!.append({
            role: 'user',
            data: 'dirty',
        })
        expect(dirtyHarness.workingSet.tryDemoteSelectedConversation()).toBe(false)

        const transactionHarness = makeHarness(3)
        transactionHarness.workingSet.activeConversationSession!.transaction(() => {
            expect(transactionHarness.workingSet.tryDemoteSelectedConversation()).toBe(false)
        })
        expect(transactionHarness.workingSet.selectedConversationMode).toBe('complete')
    })

    it.each([
        'editor',
        'playing-media',
        'dirty',
        'pending-save',
        'streaming',
        'transaction',
        'prompt',
        'compatibility',
    ] as const)('keeps complete ownership until the final %s pin releases', async (reason) => {
        const harness = makeHarness(3)
        const session = harness.workingSet.activeConversationSession!
        const pin = session.acquirePin(reason)

        await flushScheduledDemotion()
        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(session.isActive).toBe(true)
        pin.release()
        await flushScheduledDemotion()
        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
    })

    it('rolls back publication when windowed baseline adoption is rejected', () => {
        const harness = makeHarness(3)
        const session = harness.workingSet.activeConversationSession!
        harness.coordinator.adoptWindowedSelectedConversation.mockReturnValueOnce(false)

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(false)

        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(harness.workingSet.activeConversationSession).toBe(session)
        expect(session.isActive).toBe(true)
        expect(harness.getResident().chats[0].message).toHaveLength(3)
        expect(harness.workingSet.captureSelectedConversationAuthority()).toBeNull()
    })

    it('clears demotion ownership when publication rollback also fails', () => {
        const harness = makeHarness(3)
        harness.coordinator.adoptWindowedSelectedConversation.mockReturnValueOnce(false)
        harness.published
            .mockImplementationOnce((_characterId, _conversation, nextCharacter) => {
                if (nextCharacter) Object.assign(harness.getResident(), nextCharacter)
            })
            .mockImplementationOnce(() => {
                throw new Error('rollback publication failed')
            })

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(false)

        expect(harness.workingSet.selectedConversationMode).toBe('windowed')
        expect(harness.workingSet.activeConversationSession).toBeNull()
        expect(harness.workingSet.captureSelectedConversationAuthority()).not.toBeNull()
    })

    it('rolls back when the state adapter rejects metadata-shell publication', () => {
        const harness = makeHarness(3)
        const session = harness.workingSet.activeConversationSession!
        harness.published.mockImplementationOnce(() => {
            throw new Error('publish failed')
        })

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(false)

        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(harness.workingSet.activeConversationSession).toBe(session)
        expect(session.isActive).toBe(true)
        expect(harness.getResident().chats[0].message).toHaveLength(3)
    })

    it('keeps complete ownership when metadata-shell preparation fails', () => {
        const harness = makeHarness(3)
        const session = harness.workingSet.activeConversationSession!
        Object.defineProperty(harness.getResident().chats[0], 'note', {
            enumerable: true,
            get() {
                throw new Error('metadata getter failed')
            },
        })

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(false)

        expect(harness.workingSet.selectedConversationMode).toBe('complete')
        expect(harness.workingSet.activeConversationSession).toBe(session)
        expect(session.isActive).toBe(true)
        expect(harness.getResident().chats[0].message).toHaveLength(3)
        expect(harness.coordinator.adoptWindowedSelectedConversation).not.toHaveBeenCalled()
    })

    it('advances windowed source and persistence authority together after a storage-only write', () => {
        const harness = makeHarness(10_000)
        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        const previousSource = harness.workingSet.activeConversationViewportSource!
        harness.setCoordinatorRevision(8)
        harness.workingSet.captureSelectedConversationAuthority()!.overlay!.advanceUntouched(7, 8)
        harness.workingSet.advanceStoreRevision(8)

        expect(previousSource.snapshot().totalMessages).toBe(10_000)
        expect(harness.workingSet.captureSelectedConversationAuthority()).toMatchObject({
            storeRevision: 8,
            totalMessages: 10_000,
        })
        expect(harness.workingSet.activeConversationViewportSource).toBe(previousSource)
        expect(
            harness.workingSet.activeConversationViewportSource?.snapshot().totalMessages,
        ).toBe(10_000)
        expect(
            harness.coordinator.advanceWindowedSelectedConversationRevision,
        ).toHaveBeenCalledWith(8, expect.objectContaining({ storeRevision: 8 }), true)
    })

    it('notifies active source subscribers once per state or revision transition', () => {
        const harness = makeHarness(10_000)
        const sources: Array<unknown> = []
        const listener = vi.fn((source) => sources.push(source))
        const unsubscribe = harness.workingSet.subscribeActiveConversationViewportSource(listener)

        expect(harness.workingSet.tryDemoteSelectedConversation()).toBe(true)
        expect(listener).toHaveBeenCalledTimes(1)
        expect(sources[0]).toBe(harness.workingSet.activeConversationViewportSource)

        harness.setCoordinatorRevision(8)
        harness.workingSet.captureSelectedConversationAuthority()!.overlay!.advanceUntouched(7, 8)
        harness.workingSet.advanceStoreRevision(8)
        expect(listener).toHaveBeenCalledTimes(2)
        expect(sources[1]).toBe(harness.workingSet.activeConversationViewportSource)

        unsubscribe()
        unsubscribe()
        harness.workingSet.invalidateActiveConversationSession()
        expect(listener).toHaveBeenCalledTimes(2)
    })

    it('isolates active source subscriber failures and safely unsubscribes', () => {
        const harness = makeHarness(3)
        const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
        const retained = vi.fn()
        const unsubscribeThrowing = harness.workingSet.subscribeActiveConversationViewportSource(
            () => { throw new Error('subscriber failed') },
        )
        const unsubscribeRetained = harness.workingSet.subscribeActiveConversationViewportSource(
            retained,
        )

        harness.workingSet.invalidateActiveConversationSession()

        expect(retained).toHaveBeenCalledOnce()
        expect(consoleError).toHaveBeenCalledOnce()
        expect(() => unsubscribeThrowing()).not.toThrow()
        expect(() => unsubscribeThrowing()).not.toThrow()
        expect(() => unsubscribeRetained()).not.toThrow()
        consoleError.mockRestore()
    })

    it('wires lifecycle authority, source, storage revision and promotion through the runtime', async () => {
        const database = {
            username: 'Runtime fixture',
            characters: [makeCharacter(makeChat(10_000))],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        const store = new IndexedDbPersistentDataStore(
            `selected-lifecycle-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        const revision = await store.replaceFromDatabase(database)
        const heldPublication = deferred<void>()
        let holdPublication = false
        let currentTime = 0
        const publish = vi.fn(async () => {
            if (holdPublication) await heldPublication.promise
        })
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
            officialPublisher: {
                pin: vi.fn(async () => ({
                    publish,
                    dispose: vi.fn(async () => undefined),
                })),
            },
            now: () => currentTime,
        })
        const runtimeSourceChanges = vi.fn()
        const unsubscribeSource = runtime.subscribeActiveConversationViewportSource(
            runtimeSourceChanges,
        )
        await runtime.initializeActiveWorkingSet(workingCopy)

        expect(runtimeSourceChanges).toHaveBeenCalledTimes(2)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        expect(runtime.getActiveConversationViewportSource()).toBeInstanceOf(
            PersistentConversationViewportSource,
        )
        expect(() => workingCopy.characters[0].chats[0].message).toThrow('metadata-only')

        workingCopy.username = 'Windowed root edit'
        runtime.markPersistentDataDirty(1)
        await runtime.flushPendingData('windowed-root-edit')
        expect(runtime.captureSelectedConversationAuthority()).toMatchObject({
            storeRevision: revision.revision + 1,
            totalMessages: 10_000,
        })
        expect(runtime.getSelectedConversationMode()).toBe('windowed')

        await runtime.runStorageOnlyMutation(async (expectedRevision) => {
            const root = await store.readRoot()
            expect(root.revision).toBe(expectedRevision)
            return (await store.commit({
                expectedRevision,
                root: root.value,
            })).revision
        })
        expect(runtime.captureSelectedConversationAuthority()).toMatchObject({
            storeRevision: revision.revision + 2,
            totalMessages: 10_000,
        })
        expect(runtimeSourceChanges).toHaveBeenCalledTimes(4)

        const target = runtime.captureSelectedConversationTarget()!
        const lease = await runtime.acquireCompleteConversation('runtime-test', target)
        expect(lease.target).toEqual(runtime.captureSelectedConversationTarget())
        expect(runtime.getSelectedConversationMode()).toBe('complete')
        expect(workingCopy.characters[0].chats[0].message).toHaveLength(10_000)
        expect(runtimeSourceChanges).toHaveBeenCalledTimes(5)
        lease.session.append({ role: 'user', data: 'persisted tail', chatId: 'tail' })
        lease.release()
        holdPublication = true
        currentTime = 3_000
        const previousPublishCount = publish.mock.calls.length
        const flush = runtime.flushPendingData('selected-conversation-acknowledgement')
        await vi.waitFor(() => {
            expect(publish.mock.calls.length).toBeGreaterThan(previousPublishCount)
        })
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
        expect(runtime.getSelectedConversationMode()).toBe('complete')
        heldPublication.resolve()
        await flush
        await vi.waitFor(() => {
            expect(runtime.getSelectedConversationMode()).toBe('windowed')
        })

        expect(runtime.captureSelectedConversationAuthority()).toMatchObject({
            persistedSessionVersion: 1,
            sessionVersion: 1,
            totalMessages: 10_001,
        })
        expect((await store.readConversation('char-a', 'chat-a')).value.message).toHaveLength(
            10_001,
        )
        unsubscribeSource()
    })

    it.each([
        'before promotion',
        'during operation',
        'during tail read',
    ] as const)(
        'keeps an operation authoritative when saving %s and remains demotable',
        async (saveTiming) => {
            const database = {
                username: 'Complete revision fixture',
                characters: [makeCharacter(makeChat(3))],
            } as unknown as Database
            let workingCopy = structuredClone(database)
            const store = new IndexedDbPersistentDataStore(
                `selected-complete-revision-${crypto.randomUUID()}`,
                indexedDB,
                IDBKeyRange,
            )
            await store.open()
            const initial = await store.replaceFromDatabase(database)
            const state: PersistentDataRuntimeStateAdapter = {
                captureRoot: () => capturePersistentRoot(workingCopy),
                captureSelectedCharacter: () =>
                    workingCopy.characters[0] ?? null,
                captureCharacter: (id) =>
                    workingCopy.characters.find(
                        (character) => character.chaId === id,
                    ) ?? null,
                getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
                getSelectedConversationId: () =>
                    workingCopy.characters[0]?.chats[0]?.id,
                replaceDatabase: (next) => {
                    workingCopy = next
                },
                publishCharacter: (next) => {
                    workingCopy.characters[0] = next
                },
                publishConversation: (
                    _characterId,
                    conversation,
                    nextCharacter,
                ) => {
                    if (nextCharacter) workingCopy.characters[0] = nextCharacter
                    else workingCopy.characters[0].chats[0] = conversation
                },
                canUseWindowedSelectedConversation: () => true,
                isConversationOperationActive: () => false,
            }
            const runtime = createPersistentDataRuntime({
                store,
                state,
                prepareDatabase: async (candidate) => candidate,
            })
            await runtime.initializeActiveWorkingSet(workingCopy)
            if (saveTiming !== 'during operation') {
                await vi.waitFor(() => {
                    expect(runtime.getSelectedConversationMode()).toBe(
                        'windowed',
                    )
                })
                workingCopy.username = 'Pending root edit'
                runtime.markPersistentDataDirty(1)
            }
            if (saveTiming === 'during tail read') {
                const readWindow = store.readConversationWindow.bind(store)
                const read = vi
                    .spyOn(store, 'readConversationWindow')
                    .mockImplementationOnce(async (query) => {
                        const result = await readWindow(query)
                        await runtime.flushPendingData('tail-read-save')
                        return result
                    })
                const tail = await readSelectedConversationLatestTail(
                    runtime,
                    3,
                )
                expect(tail.map((message) => message.data)).toEqual([
                    'message-0',
                    'message-1',
                    'message-2',
                ])
                expect(read).toHaveBeenCalledTimes(2)
                read.mockRestore()
            }
            const operations = createSelectedConversationOperations({
                captureSelectedConversationTarget: () =>
                    runtime.captureSelectedConversationTarget(),
                acquireCompleteConversation: (reason, target) =>
                    runtime.acquireCompleteConversation(reason, target),
                captureCurrent: () => ({
                    character: workingCopy.characters[0],
                    conversation: workingCopy.characters[0].chats[0],
                }),
                getCurrentSession: () => runtime.getActiveConversationSession(),
                getCurrentViewportSource: () =>
                    runtime.getActiveConversationViewportSource(),
            })
            const result = await operations.withCompleteSelectedConversation(
                'generation-save',
                async (context) => {
                    const before = context.requireCurrent()
                    if (saveTiming === 'during operation') {
                        workingCopy.username = 'Committed root edit'
                        runtime.markPersistentDataDirty(1)
                        await runtime.flushPendingData('complete-root-edit')
                    }
                    const after = context.requireCurrent()
                    expect(after.session).toBe(before.session)
                    expect(after.conversation).toBe(before.conversation)
                    expect(after.selection.storeRevision).toBe(
                        initial.revision + 1,
                    )
                    expect(runtime.getSelectedConversationMode()).toBe(
                        'complete',
                    )
                    return true
                },
            )
            expect(result).toBe(true)

            expect(runtime.captureSelectedConversationTarget()).toMatchObject({
                storeRevision: initial.revision + 1,
            })
            await vi.waitFor(() => {
                expect(runtime.getSelectedConversationMode()).toBe('windowed')
            })
        },
    )

    it('reads rows a receive appended to the open windowed conversation', async () => {
        const database = {
            username: 'Receive fixture',
            characters: [makeCharacter(makeChat(20))],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        const store = new IndexedDbPersistentDataStore(
            `selected-receive-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureWorkingSetDatabase: () => workingCopy,
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        await receive(runtime, store, 'chat-a', () =>
            insertMessage(store, 'chat-a', 20, { role: 'char', data: 'remote tail', chatId: 'remote-tail' }))

        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const source = runtime.getActiveConversationViewportSource()!
        await source.ensureRange({ startIndex: 20, limit: 1, reason: 'viewport' })
        expect(runtime.captureSelectedConversationAuthority()).toMatchObject({ totalMessages: 21 })
        expect(source.snapshot().totalMessages).toBe(21)
        expect(source.snapshot().rowAt(20)?.message).toMatchObject({ data: 'remote tail' })
        await runtime.flushPendingDataLocally('after-windowed-receive')
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
    })

    function insertMessage(store: IndexedDbPersistentDataStore, conversationId: string, start: number, message: Message) {
        return replaceRows(store, conversationId, start, 0, [message])
    }

    async function replaceRows(
        store: IndexedDbPersistentDataStore,
        conversationId: string,
        start: number,
        deleteCount: number,
        messages: readonly Message[],
    ) {
        const { revision } = await store.readRoot()
        return store.commit({
            expectedRevision: revision,
            conversations: [{
                type: 'replace-range', characterId: 'char-a', conversationId, start, deleteCount, messages: [...messages],
            }],
        })
    }

    async function receive(
        runtime: PersistentDataRuntime,
        store: IndexedDbPersistentDataStore,
        conversationId: string,
        commit: () => ReturnType<typeof insertMessage>,
    ): Promise<void> {
        const key = JSON.stringify(['messages', 'char-a', conversationId])
        const native = store as PersistentDataStore
        native.lwwStageReceive = async () => undefined
        native.lwwFinishReceive = async () => undefined
        native.lwwApplyReceive = async () => ({
            ...await commit(), affectedKeys: [key], heldKeys: [], deferredKeys: [],
        })
        await runtime.applyLwwReceive({
            bindingAuthority: 'remote',
            requestId: crypto.randomUUID(),
            changes: [{
                key,
                stamp: { physicalMs: '1', logical: '0', writerId: 'remote' },
                value: { kind: 'deleted' },
            }],
            progress: { kind: 'server', cursor: '1' },
            admittedTimeUpperMs: '100',
        })
    }

    async function createWindowedEditRuntime(options: {
        clock?: SaveCoordinatorClock
        otherChat?: Chat
        messages?: Message[]
        onLocalSaveFailure?: (error: unknown | null) => void
    } = {}) {
        const database = {
            username: 'Direct edit fixture',
            characters: [makeCharacter({ ...makeChat(20), ...(options.messages && { message: options.messages }) })],
        } as unknown as Database
        if (options.otherChat) database.characters[0].chats.push(options.otherChat)
        let workingCopy = structuredClone(database)
        const store = new IndexedDbPersistentDataStore(
            `selected-direct-edit-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureWorkingSetDatabase: () => workingCopy,
            captureCharacters: () => workingCopy.characters,
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
            clock: options.clock,
            onLocalSaveFailure: options.onLocalSaveFailure,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        return { store, runtime, selected: () => workingCopy.characters[0] }
    }

    it('saves a direct edit of the open windowed chat with its recorded message edits', async () => {
        const failures: unknown[] = []
        const { store, runtime, selected } = await createWindowedEditRuntime({
            onLocalSaveFailure: (error) => failures.push(error),
        })
        const controller = await runtime.captureWindowedMessageMutation(
            runtime.captureSelectedConversationTarget()!,
            5,
            { role: 'char', data: 'message-5', chatId: 'message-5' },
        )
        expect(controller?.applyRange(
            0,
            1,
            [{ role: 'char', data: 'edited five', chatId: 'message-5' }],
            'edit',
        )).toBe(true)
        controller!.release()
        selected().chats[0].note = 'direct note'
        runtime.markPersistentDataDirty(1)

        await runtime.flushPendingDataLocally('direct-shell-edit')

        const stored = await store.readConversation('char-a', 'chat-a')
        expect(stored?.value.note).toBe('direct note')
        expect(stored?.value.message.map((message) => message.data)).toEqual(
            Array.from({ length: 20 }, (_, index) => index === 5 ? 'edited five' : `message-${index}`),
        )
        expect(failures.filter((failure) => failure !== null)).toEqual([])
        const lease = await runtime.acquireCompleteConversation('character-tab')
        expect(selected().chats[0].note).toBe('direct note')
        expect(selected().chats[0].message[5]).toMatchObject({ data: 'edited five' })
        lease.release()
    })

    describe('while a newer revision is installed', () => {
        const otherChat = (): Chat => ({ ...makeChat(2), id: 'chat-b' })
        const five: Message = { role: 'char', data: 'message-5', chatId: 'message-5' }
        const edited: Message = { ...five, data: 'edited five' }
        const received = (): Message => ({ role: 'user', data: 'received', chatId: crypto.randomUUID() })

        async function createMovingRuntime(messages?: Message[]) {
            const { store, runtime, selected } = await createWindowedEditRuntime({ otherChat: otherChat(), messages })
            const move = (change: string, beforeCommit = () => {}, afterCommit = () => {}): Promise<void> => {
                const [conversationId, start] = change === 'a receive that adds a row above' ? ['chat-a', 2] as const : ['chat-b', 0] as const
                const commit = async () => {
                    beforeCommit()
                    const committed = await insertMessage(store, conversationId, start, received())
                    afterCommit()
                    return committed
                }
                return change === 'a storage-only write'
                    ? runtime.runStorageOnlyMutation(async () => (await commit()).revision)
                    : receive(runtime, store, conversationId, commit)
            }
            const storedMessages = async () => {
                await runtime.flushPendingDataLocally('after-moves')
                return (await store.readConversation('char-a', 'chat-a'))!.value.message.filter((message) => message.data !== 'received')
            }
            return { store, runtime, selected, move, storedMessages }
        }

        /**
         * Runs `during` once `moving` has installed its rows, and gives the lease it read them with back afterwards.
         * The lookup of an editor opened by `open` reads the rows before that and ends after it.
         */
        async function duringInstallation<T>(
            { store, runtime }: Awaited<ReturnType<typeof createMovingRuntime>>,
            moving: () => Promise<void>,
            during: () => Promise<T>,
            open?: () => Promise<T>,
            heldRead = 2,
        ): Promise<T> {
            const { overlay } = runtime.captureSelectedConversationAuthority()!
            const acquire = store.acquireRevision.bind(store)
            const installed = deferred<void>()
            const finish = deferred<void>()
            let editor = open !== undefined
            const acquisitions = vi.spyOn(store, 'acquireRevision').mockImplementation(async (revision) => {
                const opening = editor
                editor = false
                const newer = overlay!.revision < revision
                const lease = await acquire(revision)
                let reads = 0
                return Object.assign(Object.create(lease), {
                    async readConversationWindow(query: Parameters<typeof lease.readConversationWindow>[0]) {
                        const window = await lease.readConversationWindow(query)
                        if (opening && ++reads === heldRead) await installed.promise
                        return window
                    },
                    async release() {
                        if (newer && overlay!.revision === revision) {
                            installed.resolve()
                            await finish.promise
                        }
                        return lease.release()
                    },
                })
            })
            const opened = open?.()
            const moved = moving()
            await installed.promise
            try {
                return await (opened ?? during())
            } finally {
                finish.resolve()
                await moved
                acquisitions.mockRestore()
            }
        }

        it.each(['a receive in another chat', 'a receive that adds a row above', 'a storage-only write'].flatMap((change) =>
            ['at once', 'while the next change arrives', 'after the next change'].map((saved) => [change, saved] as const)),
        )('stores an edit of a message whose editor opened during %s and saved %s', async (change, saved) => {
            const fixture = await createMovingRuntime()
            const { runtime, move, storedMessages } = fixture
            const open = () => runtime.captureWindowedMessageMutation(runtime.captureSelectedConversationTarget()!, 5, five)
            const controller = await duringInstallation(fixture, () => move(change), open, open)
            const save = () => expect(controller?.applyRange(0, 1, [edited], 'edit')).toBe(true)

            if (saved === 'at once') save()
            await move(change, saved === 'while the next change arrives' ? save : undefined)
            if (saved === 'after the next change') save()
            expect(controller!.editorRow!()?.message).toEqual(edited)
            controller!.release()

            expect(await storedMessages()).toEqual(makeChat(20).message.map((message, index) => index === 5 ? edited : message))
        })

        it('stores an edit of a message whose editor opened while a save left its row alone', async () => {
            const { store, runtime, selected, storedMessages } = await createMovingRuntime()
            const acquire = store.acquireRevision.bind(store)
            const looked = deferred<void>()
            const saved = deferred<void>()
            vi.spyOn(store, 'acquireRevision').mockImplementationOnce(async (revision) => {
                const lease = await acquire(revision)
                return Object.assign(Object.create(lease), {
                    async readConversationWindow(query: Parameters<typeof lease.readConversationWindow>[0]) {
                        const window = await lease.readConversationWindow(query)
                        looked.resolve()
                        await saved.promise
                        return window
                    },
                    release: () => lease.release(),
                })
            })
            const opened = runtime.captureWindowedMessageMutation(runtime.captureSelectedConversationTarget()!, 5, five)
            await looked.promise
            const authority = runtime.captureSelectedConversationAuthority()!
            expect(runtime.recordSelectedCharacterLastInteraction(authority, selected().lastInteraction, 5)).toBe(true)
            await runtime.flushPendingDataLocally('during-lookup')
            expect(authority.overlay!.revision).toBeGreaterThan(authority.storeRevision)
            saved.resolve()

            const controller = await opened
            expect(controller?.applyRange(0, 1, [edited], 'edit')).toBe(true)
            controller!.release()
            expect(await storedMessages()).toEqual(makeChat(20).message.map((message, index) => index === 5 ? edited : message))
        })

        it.each([
            ['its message moved with a new text', 'during the ID lookup', 2, [received(), { ...five, data: 'text from elsewhere' }], 'saved'],
            ['its message moved with a new text', 'after the ID lookup', 3, [received(), { ...five, data: 'text from elsewhere' }], 'saved'],
            ['only another message with the same ID was left', 'during the ID lookup', 2, [], 'refused'],
            ['only another message with the same ID was left', 'before the ID lookup', null, [], 'refused'],
        ] as const)('decides an editor opened while %s by its ID and its text (%s)', async (_change, _moment, heldRead, replacement, outcome) => {
            const messages = makeChat(20).message
            if (outcome === 'refused') messages[6] = { ...messages[6], chatId: five.chatId }
            const fixture = await createMovingRuntime(messages)
            const { store, runtime } = fixture
            const open = () => runtime.captureWindowedMessageMutation(runtime.captureSelectedConversationTarget()!, 5, five)

            const controller = await duringInstallation(fixture,
                () => receive(runtime, store, 'chat-a', () => replaceRows(store, 'chat-a', 5, 1, replacement)),
                open, heldRead === null ? undefined : open, heldRead ?? undefined)
            controller?.applyRange(0, 1, [edited], 'edit')
            controller?.release()
            await runtime.flushPendingDataLocally('after-moves')

            expect((await store.readConversation('char-a', 'chat-a'))!.value.message).toEqual(outcome === 'saved'
                ? [...messages.slice(0, 5), replacement[0], edited, ...messages.slice(6)]
                : [...messages.slice(0, 5), ...messages.slice(6)])
        })

        it.each(['a receive that adds a row above', 'a storage-only write'])('prepares an editor opened after %s was stored and before it is installed', async (change) => {
            const { runtime, move, storedMessages } = await createMovingRuntime()
            let opened: ReturnType<typeof runtime.captureWindowedMessageMutation> | undefined
            await move(change, undefined, () => {
                opened = runtime.captureWindowedMessageMutation(runtime.captureSelectedConversationTarget()!, 5, five)
            })
            const controller = await opened

            expect(controller?.applyRange(0, 1, [edited], 'edit')).toBe(true)
            controller!.release()
            expect(await storedMessages()).toEqual(makeChat(20).message.map((message, index) => index === 5 ? edited : message))
        })

        it('writes to the row a message is shown at before the installation has finished', async () => {
            const fixture = await createMovingRuntime()
            const { runtime, move, storedMessages } = fixture
            const source = runtime.getActiveConversationViewportSource()!
            const shown = async () => {
                await source.ensureRange({ startIndex: 0, limit: 21, reason: 'viewport' })
                const { totalMessages, rowAt } = source.snapshot()
                return Array.from({ length: totalMessages }, (_, index) => rowAt(index)!.message as Message)
            }
            await shown()

            await duringInstallation(fixture, () => move('a receive that adds a row above'), async () => {
                const messages = await shown()
                const index = messages.findIndex((message) => message.chatId === 'message-5')
                const controller = runtime.captureWindowedConversationMutationController(
                    runtime.captureSelectedConversationTarget()!, { ...makeChat(0), message: messages.slice(index) }, index)
                expect(controller?.applyRange(0, 1, [edited], 'edit')).toBe(true)
                controller!.release()
            })

            expect(await storedMessages()).toEqual(makeChat(20).message.map((message, index) => index === 5 ? edited : message))
        })

        it('loads the complete chat with the message that was shown when a row is added above it', async () => {
            const { runtime, selected, move } = await createMovingRuntime()
            const operations = createSelectedConversationOperations({
                captureSelectedConversationTarget: () => runtime.captureSelectedConversationTarget(),
                acquireCompleteConversation: (reason, target) => runtime.acquireCompleteConversation(reason, target),
                captureCurrent: () => ({ character: selected(), conversation: selected().chats[0] }),
                getCurrentSession: () => runtime.getActiveConversationSession(),
                getCurrentViewportSource: () => runtime.getActiveConversationViewportSource(),
            })
            const moving = move('a receive that adds a row above')
            const acquired = await operations.acquireCompleteMessageTarget(5, 'remove-message', five)
            await moving
            expect(acquired?.target).toMatchObject({ absoluteIndex: 6, message: five })
            acquired!.release()
        })
    })

    it('opens the complete chat when the save before it writes a direct edit whole', async () => {
        const { store, runtime, selected } = await createWindowedEditRuntime()
        selected().chats[0].note = 'direct note'
        runtime.markPersistentDataDirty(1)

        const lease = await runtime.acquireCompleteConversation('character-tab')

        expect(runtime.getSelectedConversationMode()).toBe('complete')
        expect(selected().chats[0].message).toHaveLength(20)
        expect((await store.readConversation('char-a', 'chat-a'))?.value.note).toBe('direct note')
        lease.release()
    })

    it('reports the current chat and stops retrying when its direct edit cannot be saved', async () => {
        const timers = new Map<number, () => void>()
        let nextTimer = 0
        const clock: SaveCoordinatorClock = {
            setTimeout: (callback) => {
                timers.set(++nextTimer, callback)
                return nextTimer
            },
            clearTimeout: (handle) => {
                timers.delete(handle as number)
            },
        }
        const failures: unknown[] = []
        const { store, runtime, selected } = await createWindowedEditRuntime({
            clock,
            onLocalSaveFailure: (error) => failures.push(error),
        })
        const failure = new DOMException('Cannot write selected conversation metadata', 'QuotaExceededError')
        vi.spyOn(store, 'commit').mockRejectedValueOnce(failure)
        selected().chats[0].note = 'direct note'
        expect(timers.size).toBe(0)
        runtime.markPersistentDataDirty(1)
        expect(timers.size).toBe(1)
        const [[debounce, flush]] = timers
        timers.delete(debounce)
        flush()

        await vi.waitFor(() => {
            expect(failures.at(-1)).toBe(failure)
        })
        expect(timers.size).toBe(0)
        expect((await store.readConversation('char-a', 'chat-a'))?.value.note).toBe('note')
        await runtime.flushPendingData('retry-selected-edit')
        expect((await store.readConversation('char-a', 'chat-a'))?.value.note).toBe('direct note')
    })

    it('keeps a windowed selected conversation authoritative across a root module append', async () => {
        const database = {
            username: 'Windowed module append fixture',
            modules: [],
            characters: [makeCharacter(makeChat(10_000))],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        const store = new IndexedDbPersistentDataStore(
            `selected-windowed-module-append-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        const initial = await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureWorkingSetDatabase: () => workingCopy,
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')

        await runtime.appendPersistentRootModule('windowed-module-append', {
            module: {
                id: 'module-a',
                name: 'Imported module',
                description: '',
            },
            assetAliases: [],
            ownerHead: {
                present: false,
                manifestHash: null,
                entryCount: 0,
            },
        })

        const expectedRevision = initial.revision + 1
        expect(runtime.revision).toBe(expectedRevision)
        expect(runtime.getActiveConversationViewportSource()?.snapshot()).toMatchObject({
            storeRevision: expectedRevision,
            totalMessages: 10_000,
        })
        expect(runtime.captureSelectedConversationAuthority()).toMatchObject({
            characterId: 'char-a',
            conversationId: 'chat-a',
            storeRevision: expectedRevision,
            totalMessages: 10_000,
        })
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        expect(workingCopy.modules).toEqual([
            expect.objectContaining({ id: 'module-a', name: 'Imported module' }),
        ])
        expect((await store.readRoot()).value.modules).toEqual(workingCopy.modules)
    })

    it('keeps an exact sibling summary replacement aligned through a root flush and restart', async () => {
        const selectedChat = makeChat(10_000)
        const siblingChat = {
            ...makeChat(2),
            id: 'chat-b',
            name: 'Sibling',
        }
        const selected = makeCharacter(selectedChat)
        selected.chats.push(siblingChat)
        const database = {
            username: 'Windowed sibling fixture',
            characters: [selected],
        } as unknown as Database
        const databaseName = 'selected-windowed-sibling-' + crypto.randomUUID()
        const store = new IndexedDbPersistentDataStore(
            databaseName,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(database)
        let workingCopy = structuredClone(database)
        workingCopy.characters[0].chats[1] = createConversationSummaryStubFromChat(
            'char-a',
            siblingChat,
            1,
        )
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            publishConversationReplacement: (result) => {
                publishPersistentConversationReplacementToWorkingSet(workingCopy, result)
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const replacement = {
            ...structuredClone(siblingChat),
            name: 'Updated sibling',
            note: 'exact sibling replacement',
        }

        await runtime.replacePersistentConversation(
            'char-a',
            'chat-b',
            'windowed-sibling-replacement',
            replacement,
        )
        workingCopy.username = 'Unrelated root after sibling'
        runtime.markPersistentDataDirty(1)
        await runtime.flushPendingData('windowed-sibling-root')

        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const reopened = new IndexedDbPersistentDataStore(
            databaseName,
            indexedDB,
            IDBKeyRange,
        )
        await reopened.open()
        const persisted = await reopened.materializeDatabase()
        expect(persisted.username).toBe('Unrelated root after sibling')
        expect(persisted.characters[0].chats[1]).toEqual(replacement)
    })

    it('fails persistence closed after both demotion publication and rollback diverge', async () => {
        const database = {
            username: 'Demotion rollback fixture',
            characters: [makeCharacter(makeChat(3))],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        let publicationCount = 0
        const store = new IndexedDbPersistentDataStore(
            `selected-demotion-rollback-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        const initial = await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () => workingCopy.characters[0]?.chats[0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, _conversation, nextCharacter) => {
                publicationCount++
                if (publicationCount === 1 && nextCharacter) {
                    workingCopy.characters[0] = {
                        ...nextCharacter,
                        name: 'Diverged publication',
                    } as character
                    return
                }
                throw new Error('rollback publication failed')
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)

        expect(runtime.tryDemoteSelectedConversation()).toBe(false)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        expect(runtime.captureSelectedConversationAuthority()).not.toBeNull()
        workingCopy.username = 'Must not commit'
        runtime.markPersistentDataDirty(1)

        await expect(runtime.flushPendingData('failed-demotion-rollback')).rejects.toThrow(
            /compatibility/i,
        )
        expect((await store.readRoot()).revision).toBe(initial.revision)
        expect((await store.readConversation('char-a', 'chat-a')).value.message).toHaveLength(3)
    })

    it('promotes for conversation navigation then automatically demotes the destination', async () => {
        const chatA = makeChat(3)
        const chatB = { ...makeChat(2), id: 'chat-b', name: 'Second' }
        const selected = makeCharacter(chatA)
        selected.chats.push(chatB)
        const database = {
            username: 'Conversation navigation fixture',
            characters: [selected],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        const store = new IndexedDbPersistentDataStore(
            `selected-conversation-navigation-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () => workingCopy.characters[0] ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => workingCopy.characters[0]?.chaId,
            getSelectedConversationId: () =>
                workingCopy.characters[0]?.chats[workingCopy.characters[0].chatPage ?? 0]?.id,
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                workingCopy.characters[0] = next
            },
            publishConversation: (_characterId, conversation, nextCharacter) => {
                if (nextCharacter) workingCopy.characters[0] = nextCharacter
                else workingCopy.characters[0].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const previousSource = runtime.getActiveConversationViewportSource()!

        await expect(runtime.activateConversation('chat-b')).resolves.toBe(true)

        expect(previousSource.snapshot().totalMessages).toBe(0)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        expect(() => workingCopy.characters[0].chats[1].message).toThrow('metadata-only')
        expect(runtime.captureSelectedConversationTarget()).toMatchObject({
            characterId: 'char-a',
            conversationId: 'chat-b',
        })
    })

    it('promotes for character navigation then automatically demotes the destination', async () => {
        const characterA = makeCharacter(makeChat(3))
        const characterB = {
            ...makeCharacter({ ...makeChat(2), id: 'chat-b' }),
            chaId: 'char-b',
            name: 'Beta',
        }
        const database = {
            username: 'Character navigation fixture',
            characters: [characterA, characterB],
        } as unknown as Database
        let workingCopy = structuredClone(database)
        let selectedCharacterId = 'char-a'
        const store = new IndexedDbPersistentDataStore(
            `selected-character-navigation-${crypto.randomUUID()}`,
            indexedDB,
            IDBKeyRange,
        )
        await store.open()
        await store.replaceFromDatabase(database)
        const state: PersistentDataRuntimeStateAdapter = {
            captureRoot: () => capturePersistentRoot(workingCopy),
            captureSelectedCharacter: () =>
                workingCopy.characters.find((entry) => entry.chaId === selectedCharacterId) ?? null,
            captureCharacter: (id) =>
                workingCopy.characters.find((character) => character.chaId === id) ?? null,
            getSelectedCharacterId: () => selectedCharacterId,
            getSelectedConversationId: () => {
                const selectedCharacter = workingCopy.characters.find(
                    (entry) => entry.chaId === selectedCharacterId,
                )
                return selectedCharacter?.chats[selectedCharacter.chatPage ?? 0]?.id
            },
            replaceDatabase: (next) => {
                workingCopy = next
            },
            publishCharacter: (next) => {
                const index = workingCopy.characters.findIndex(
                    (entry) => entry.chaId === next.chaId,
                )
                workingCopy.characters[index] = next
                selectedCharacterId = next.chaId
            },
            publishConversation: (characterId, conversation, nextCharacter) => {
                const index = workingCopy.characters.findIndex(
                    (entry) => entry.chaId === characterId,
                )
                if (nextCharacter) workingCopy.characters[index] = nextCharacter
                else workingCopy.characters[index].chats[0] = conversation
            },
            canUseWindowedSelectedConversation: () => true,
            isConversationOperationActive: () => false,
        }
        const runtime = createPersistentDataRuntime({
            store,
            state,
            prepareDatabase: async (candidate) => candidate,
        })
        await runtime.initializeActiveWorkingSet(workingCopy)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const previousSource = runtime.getActiveConversationViewportSource()!

        await expect(runtime.activateCharacter('char-b')).resolves.toBe(true)

        expect(previousSource.snapshot().totalMessages).toBe(0)
        expect(runtime.getSelectedConversationMode()).toBe('windowed')
        const selected = workingCopy.characters.find((entry) => entry.chaId === 'char-b')!
        expect(() => selected.chats[selected.chatPage ?? 0].message).toThrow('metadata-only')
        expect(runtime.captureSelectedConversationTarget()).toMatchObject({
            characterId: 'char-b',
            conversationId: 'chat-b',
        })
    })

})

it('saves a retained edit after a root-only save of unchanged messages', async () => {
    const h = makeHarness(3)
    h.setOperationActive(true)
    const operations = createSelectedConversationOperations({
        captureSelectedConversationTarget: () => h.workingSet.captureSelectedConversationTarget(),
        acquireCompleteConversation: (reason, target) =>
            h.workingSet.acquireCompleteConversation(reason, target),
        captureCurrent: () => ({
            character: h.getResident(),
            conversation: h.getResident().chats[0],
        }),
        getCurrentSession: () => h.workingSet.activeConversationSession,
        getCurrentViewportSource: () => h.workingSet.activeConversationViewportSource,
    })
    await h.workingSet.activeConversationViewportSource!.ensureRange({
        startIndex: 0,
        limit: 1,
        reason: 'viewport',
    })
    const snapshot = h.workingSet.activeConversationViewportSource!.snapshot()
    const row = snapshot.rowAt(0)!
    const intent = operations.captureMessageEditIntent({
        absoluteIndex: 0,
        sourceToken: snapshot.sourceToken,
        sourceVersion: snapshot.version,
        rowKey: row.key,
        message: row.message,
    })!
    expect(intent).not.toBeNull()
    h.setCoordinatorRevision(8)
    h.workingSet.advanceStoreRevision(8)
    expect(h.workingSet.activeConversationSession!.version).toBe(0)
    const acquired = await operations.acquireCompleteMessageTargetForIntent(intent, 'edit-message')
    expect(acquired).not.toBeNull()
    acquired!.target.session.edit(acquired!.target.locator, {
        ...acquired!.target.message,
        data: 'edited after save',
    })
    acquired!.release()
    expect(h.getResident().chats[0].message[0].data).toBe('edited after save')
})
