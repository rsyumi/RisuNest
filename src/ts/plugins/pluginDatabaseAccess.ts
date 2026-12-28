import { PluginStorageObservation, type PluginStorageWriteCheck } from './pluginStorageProtection'
import type { PluginStorageValueCursor } from "../storage/persistentDataStore"
import { reconcilePluginListUpdate } from './pluginListUpdate'
import { getGenerationOutputPhase, type GenerationOutputPhase, type GenerationOutputWrite } from '../process/generationOutputPhase'
import { alignRerollStart, rerollAfterPluginRanges, rerollProtectedIndexes } from '../responseVariants'
import { planGenerationSetterRanges } from './generationSetterMessages'
import { bindPluginAdmissionMessages, getPluginMessageBaseline, getPluginReadToken, intentConversation, pluginMessageDigest, type PluginFieldIntent, type PluginMessageFingerprints, type PluginReadKind, type PluginReadPositionProof } from './pluginReadBaselines'
import { cloneConversationMetadata, ConversationSessionInactiveError } from '../storage/activeConversationSession'
import { applyGenerationConversationRanges, readGenerationConversation } from './generationConversationOwner'
import { captureGenerationPublicWrite } from '../process/generationRequestPhase'
import type { RisuPlugin } from "./plugins.svelte"
import type { Chat, Database, Message } from '../storage/database.svelte'
import type { ConversationViewportSource, PersistentConversationWindowReader } from '../conversationViewportSource'
import type {
    CompleteConversationLease,
    SelectedConversationTarget,
} from '../storage/activeWorkingSet.svelte'
import type { ActiveConversationSession } from '../storage/activeConversationSession'
import type { PersistentDataRuntime, PersistentUnitIntentProjectionObserver } from '../storage/persistentDataRuntime'
import { getPersistentDataStore } from '../storage/persistentDataStoreFactory'
import { isWorkingSetCharacterStub } from '../storage/workingSetCatalog'
import type {
    CharacterPage,
    ConversationPage,
    ConversationWindow,
    DataRevision,
    PersistentRevisionLease,
    PluginStorageValue,
    ConversationMutation,
    RootMemberField,
    RootSelectionResult,
} from '../storage/persistentDataStore'
import { readCurrentRevision, RevisionConflictError, ROOT_MEMBER_IDENTITIES } from '../storage/persistentDataStore'
import {
    iterateRootMembers,
    readRootSelection,
    type ScopedPersistentDataStore,
    type ScopedRevisionLease,
    type ScopedRevisionReader,
} from '../storage/storeSelectors'
import {
    acquireCurrentRevisionWithRetry,
    assertPinnedRevision,
    iterateUnarchivedPinnedCharacterSummaries,
    iteratePinnedCharacters,
    iteratePinnedConversations,
    releasePersistentRevisionLease,
    withPersistentRevisionLease,
} from '../storage/persistentRecordIterator'
import { defineOwnEnumerableProperty } from '../storage/ownEnumerableProperty'
import { isConversationSummaryStub } from '../storage/conversationResidency'
import { isMetadataOnlySelectedConversation } from '../storage/selectedConversationLifecycle'
import { fitWriteToStore, queryShownConversations, readingShownDefaults, readShownConversationWindow, storeWrittenFirstChats } from '../storage/shownDefaults'
import { resolveLifecyclePluginStorageOwner, toPluginStorageJsonValue } from './pluginStorageStore'
import { assertDbFieldFilter, FIELD_FILTERED_KEYS_TAG, projectDbValue, type DatabasePatchOptions, type DbFieldFilter } from './apiV3/databaseFieldAccess'
import { patchAddressesCharacters, patchedSettings, patchTestsAreOutdated, planPluginDatabasePatch, repeatConversationPatch, type PluginDatabasePatchPlan } from './pluginDatabasePatch'
import type { PluginStorageMeta } from './pluginOwner'
import { attachPluginReadProvenance, PluginReadBaselineError, PluginReadBaselines, collectPluginReadProvenance, type PluginReadProvenance } from './pluginReadBaselines'
import type { PluginSnapshotChunk } from './pluginReadBaselines'
import { createPluginSnapshotStream, type PluginSnapshotFrame } from './pluginSnapshotStream'
import { pluginUnitIntents, type PluginUnitMutation, type PluginWholeMessageIntent } from './pluginUnitIntents'
import {
    readPinnedConversationContext,
    type ConversationContext,
    type ConversationContextRequest,
} from './conversationContext'
import {
    PLUGIN_SUMMARY_QUERY_DEFAULT_LIMIT,
    PLUGIN_SUMMARY_QUERY_MAX_LIMIT,
    PLUGIN_MESSAGE_QUERY_MAX_LIMIT,
    pluginMessageWindow,
    positiveLimit,
    requiredId,
} from './pluginQueryInput'

export interface PluginCharacterQuery {
    search?: string
    order?: 'configured' | 'recent'
    trash?: boolean
    limit?: number
    cursor?: string
}

export interface PluginConversationQuery {
    characterId: string
    order?: 'configured' | 'recent'
    limit?: number
    cursor?: string
}

export interface PluginConversationMessageQuery {
    characterId: string
    conversationId: string
    startIndex?: number
    limit?: number
    anchorMessageId?: string
    before?: number
    after?: number
    signal?: AbortSignal
}

export interface PluginConversationWindow extends ConversationWindow {
    revision: DataRevision
}

export type PluginCompleteCharacter = Database['characters'][number]

/** `current` omits the `message` property of every conversation in `char.chats`. */
export type PluginChatOutputHistory = 'full' | 'current'

export interface PluginChatOutputProjectionInput {
    characterId: string
    conversationId: string
    liveCharacter: PluginCompleteCharacter
    liveConversation: Chat
    /** Absolute index of `liveConversation.message[0]`. */
    windowStart: number
    history: PluginChatOutputHistory
}

export interface PluginChatOutputProjection {
    char: PluginCompleteCharacter
    chat: Chat
    messageIndex?: number
}

export type PluginChatOutputProjector = (
    input: PluginChatOutputProjectionInput,
) => Promise<PluginChatOutputProjection>

export interface PluginFullObjectCallContext {
    pluginName: string
    signal: AbortSignal
}

export interface PluginResolvedCharacterTarget {
    revision: DataRevision
    characterId: string
}

export interface PluginResolvedConversationTarget extends PluginResolvedCharacterTarget {
    conversationId: string
}

export type PluginIdentityReplacementOperation =
    | 'setCharacter'
    | 'setCharacterToIndex'
    | 'setChatToIndex'

export interface PluginIdentityReplacementDiagnostic {
    kind: 'plugin-identity-replacement-rejected'
    pluginName: string
    operation: PluginIdentityReplacementOperation
    targetId: string
    attemptedId: string
}

export class PluginIdentityReplacementRejectedError extends Error {
    readonly diagnostic: PluginIdentityReplacementDiagnostic

    constructor(diagnostic: PluginIdentityReplacementDiagnostic) {
        super(`${diagnostic.operation} cannot replace identity ${diagnostic.targetId}`)
        this.name = 'PluginIdentityReplacementRejectedError'
        this.diagnostic = diagnostic
    }
}

export class PluginFullObjectTargetStaleError extends Error {
    constructor(characterId: string, conversationId?: string) {
        super(
            conversationId
                ? `Plugin full-object target became stale: ${characterId}/${conversationId}`
                : `Plugin full-object target became stale: ${characterId}`,
        )
        this.name = 'PluginFullObjectTargetStaleError'
    }
}

export interface PluginDatabaseAccessDependencies {
    /** The plugin every call in this instance is confined to. */
    owner: string
    store: ScopedPersistentDataStore
    getPersistentRevision(): DataRevision
    commitPersistentUnitIntent(
        reason: string,
        units: readonly PluginUnitMutation[],
        conversations?: readonly ConversationMutation[],
        wholeMessages?: readonly PluginWholeMessageIntent[],
        projectionObserver?: PersistentUnitIntentProjectionObserver,
        check?: PluginStorageWriteCheck,
    ): Promise<void>
    getLiveRuntime?(): PersistentDataRuntime
    flushPendingData(reason: string): Promise<void>
    getCompatibilityDatabase(): Database
    getSelectedCharacterId(): string | null
    captureSelectedConversationTarget(): SelectedConversationTarget | null
    acquireCompleteConversation(
        reason: string,
        target?: SelectedConversationTarget | null,
        assertPublicationAllowed?: () => void,
    ): Promise<CompleteConversationLease>
    refreshSelectedConversationAfterReplacement(
        target: SelectedConversationTarget,
        expectedSession: ActiveConversationSession,
    ): boolean
    invalidateActiveConversationSession?(): void
    reportIdentityReplacementRejected(
        diagnostic: PluginIdentityReplacementDiagnostic,
    ): void
    getNavigationGeneration(): number
    getStorageAuthorityEpoch(): number
    assertPersistentMutationAllowed(expectedAuthorityEpoch?: number): void
    storageObservation?: PluginStorageObservation
    readPluginStorageSnapshot(): Promise<Record<string, unknown>>
    prepareAuthoritativeDatabaseUpdate?(
        database: Record<string, unknown>,
    ): Promise<Record<string, unknown>>
    snapshot<T>(value: T): T
}

export interface PluginDatabaseAccess {
    expireReadBaselines(): void
    closeReadBaselines(): void
    getFullObjectSnapshotStream(
        target: { characterIndex?: number; chatIndex?: number },
        context: PluginFullObjectCallContext,
    ): Promise<PluginIframeSnapshot | null | undefined>
    getCurrentCharacter(
        context: PluginFullObjectCallContext,
    ): Promise<PluginCompleteCharacter | undefined>
    getCharacterFromIndex(
        index: number,
        context: PluginFullObjectCallContext,
    ): Promise<PluginCompleteCharacter | null>
    getChatFromIndex(
        characterIndex: number,
        chatIndex: number,
        context: PluginFullObjectCallContext,
    ): Promise<Chat | null>
    setCurrentCharacter(
        character: PluginCompleteCharacter,
        context: PluginFullObjectCallContext,
    ): Promise<void>
    setCharacterToIndex(
        index: number,
        character: PluginCompleteCharacter,
        context: PluginFullObjectCallContext,
    ): Promise<void>
    setChatToIndex(
        characterIndex: number,
        chatIndex: number,
        chat: Chat,
        context: PluginFullObjectCallContext,
    ): Promise<void>
    queryCharacters(input?: PluginCharacterQuery): Promise<CharacterPage>
    queryConversations(input: PluginConversationQuery): Promise<ConversationPage>
    queryConversationMessages(
        input: PluginConversationMessageQuery,
    ): Promise<PluginConversationWindow | null>
    readConversationContext(
        request: ConversationContextRequest,
        options: { allowPrivate: boolean; signal?: AbortSignal },
    ): Promise<ConversationContext | null>
    /** A key that `filter` took a field from is listed under `FIELD_FILTERED_KEYS_TAG`. */
    getDatabaseSnapshot(
        includeOnly: string[] | 'all',
        allowedKeys: readonly string[],
        filter?: DbFieldFilter,
    ): Promise<Record<string, unknown>>
    getDatabaseSnapshotStream(
        includeOnly: string[] | 'all',
        allowedKeys: readonly string[],
        filter?: DbFieldFilter,
    ): Promise<ReadableStream<PluginSnapshotFrame>>
    setDatabaseLite(
        database: Record<string, unknown>,
        allowedKeys: readonly string[],
    ): void | Promise<void>
    setDatabase(
        database: Record<string, unknown>,
        allowedKeys: readonly string[],
    ): Promise<void>
    /** Checks every operation against the database as it is now, then stores all of the writes or none. */
    patchDatabase(
        operations: unknown,
        options: DatabasePatchOptions,
        context: PluginFullObjectCallContext,
    ): Promise<void>
}

export interface PluginIframeSnapshot {
    __type: 'IFRAME_OBJECT_STREAM'
    value: ReadableStream<PluginSnapshotFrame>
    select: 'character' | 'conversation'
}

export type PluginDatabaseSnapshotChunk = PluginSnapshotChunk

// A whole-database read takes these keys from their own records, never from the root.
const RECORD_DATABASE_KEYS = new Set(['characters', 'botPresets', 'pluginCustomStorage'])

function isRootCollection(key: string): key is RootMemberField {
    return Object.hasOwn(ROOT_MEMBER_IDENTITIES, key) && ROOT_MEMBER_IDENTITIES[key as RootMemberField] !== null
}

/**
 * The member order and sizes of each collection a whole-database read streams; the members are
 * then read in batches. A collection without an order, because it is absent, `null` or kept as some
 * other value, comes back as a field, as the complete reader returns it.
 */
async function readPinnedCollections(
    reader: ScopedRevisionReader,
    collections: readonly RootMemberField[],
): Promise<{
    fields: Record<string, unknown>
    orders: Partial<Record<RootMemberField, (string | null)[]>>
    sizes: Partial<Record<RootMemberField, number[]>>
}> {
    let parts: RootSelectionResult<never, RootMemberField>
    try {
        parts = await readRootSelection(reader, { orders: collections, sizes: collections })
    } catch {
        return { fields: (await readRootSelection(reader, { fields: collections })).fields, orders: {}, sizes: {} }
    }
    const unordered = collections.filter((key) => !Object.hasOwn(parts.orders, key))
    return {
        fields: unordered.length ? (await readRootSelection(reader, { fields: unordered })).fields : {},
        orders: parts.orders,
        sizes: parts.sizes ?? {},
    }
}

async function* streamPinnedPluginValues(reader: ScopedRevisionReader, owner: string): AsyncGenerator<PluginStorageValue> {
    let afterKey: PluginStorageValueCursor | undefined
    do {
        const page = await reader.readPluginStorageValues({ owner, afterKey })
        assertPinnedRevision(reader.revision, page.revision, 'Plugin storage values')
        for (const item of page.items) {
            if (item.owner !== owner) throw new Error('Plugin storage page contains a foreign owner')
            yield item
        }
        afterKey = page.nextCursor ?? undefined
    } while (afterKey !== undefined)
}

async function* streamPinnedConversation(
    reader: ScopedRevisionReader,
    characterId: string,
    conversationId: string,
): AsyncGenerator<PluginDatabaseSnapshotChunk> {
    const metadata = await reader.readConversationMetadata(characterId, conversationId)
    if (!metadata) throw new Error(`Missing conversation ${conversationId}`)
    assertPinnedRevision(reader.revision, metadata.revision, 'Conversation metadata')
    yield { type: 'conversationStart', key: 'characters', value: metadata.value.conversation }
    for (let startIndex = 0; startIndex < metadata.value.totalMessages; startIndex += PLUGIN_MESSAGE_QUERY_MAX_LIMIT) {
        const page = await reader.readConversationWindow({
            characterId, conversationId, startIndex, limit: PLUGIN_MESSAGE_QUERY_MAX_LIMIT,
        })
        if (!page) throw new Error(`Missing conversation ${conversationId}`)
        assertPinnedRevision(reader.revision, page.revision, 'Conversation messages')
        if (page.value.startIndex !== startIndex || page.value.messages.length !== Math.min(PLUGIN_MESSAGE_QUERY_MAX_LIMIT, metadata.value.totalMessages - startIndex)
            || page.value.totalMessages !== metadata.value.totalMessages) {
            throw new Error('Incomplete plugin snapshot message page')
        }
        for (const message of page.value.messages) {
            yield { type: 'message', key: 'characters', value: message }
        }
    }
}

async function* streamPinnedCharacter(
    reader: ScopedRevisionReader,
    characterId: string,
    detail: unknown,
): AsyncGenerator<PluginDatabaseSnapshotChunk> {
    yield { type: 'characterStart', key: 'characters', value: detail }
    let cursor: string | undefined
    do {
        const page = await reader.queryConversations({
            characterId, order: 'configured', limit: 100, cursor,
        })
        assertPinnedRevision(reader.revision, page.revision, 'Conversation catalog')
        for (const summary of page.items) {
            yield* streamPinnedConversation(reader, characterId, summary.id)
        }
        cursor = page.nextCursor
    } while (cursor !== undefined)
}

/** Projects the values of the database keys in parts, and collects the keys that lost a field. */
function createFieldProjection(filter: DbFieldFilter | undefined, onFiltered?: (key: string) => void) {
    const filteredKeys: string[] = []
    const project = <T>(key: string, value: T): T => {
        const projected = projectDbValue(key, value, filter)
        if (projected.filtered && !filteredKeys.includes(key)) {
            filteredKeys.push(key)
            onFiltered?.(key)
        }
        return projected.value as T
    }
    return {
        filteredKeys,
        project,
        item: <T>(key: string, item: T): T => project(key, [item])[0],
        character<T extends object>(detail: T): { detail: T; keepsChats: boolean } {
            const { chats, ...kept } = project('characters', [{ ...detail, chats: true }])[0]
            return { detail: kept as unknown as T, keepsChats: chats === true }
        },
        keepsEntry: (key: string, name: string) => Object.hasOwn(project(key, { [name]: null }), name),
    }
}

const SYNCHRONOUS_CHARACTER_SET_ERROR =
    'Synchronous plugin character updates are unavailable. Use async setDatabase().'
const STALE_DATABASE_SET_ERROR =
    'Plugin database update became stale because navigation state changed.'
class PluginApprovalOvertakenError extends Error {}
class PluginOutputPhaseStarted extends Error {}
const DANGEROUS_DATABASE_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

export function linkPluginQueryAbortSignals(
    ...signals: Array<AbortSignal | undefined>
): {
    signal: AbortSignal
    dispose(): void
} {
    const activeSignals = signals.filter((signal): signal is AbortSignal => Boolean(signal))
    if (activeSignals.length === 1) {
        return { signal: activeSignals[0], dispose() {} }
    }

    const controller = new AbortController()
    const listeners = activeSignals.map((signal) => {
        const listener = () => controller.abort(signal.reason)
        if (signal.aborted) listener()
        else signal.addEventListener('abort', listener, { once: true })
        return { signal, listener }
    })
    return {
        signal: controller.signal,
        dispose() {
            for (const { signal, listener } of listeners) {
                signal.removeEventListener('abort', listener)
            }
        },
    }
}

function throwIfQueryAborted(signal: AbortSignal | undefined): void {
    if (!signal?.aborted) return
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

function throwIfFullObjectCallAborted(signal: AbortSignal): void {
    if (!signal.aborted) return
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

async function resolvePinnedCharacterTarget(
    reader: ScopedRevisionReader,
    index: number,
): Promise<PluginResolvedCharacterTarget | null> {
    if (!Number.isSafeInteger(index) || index < 0) return null
    let position = 0
    // The position API walks the same filtered sequence the full database read
    // walks, so an index means the same character in both.
    for await (const summary of iterateUnarchivedPinnedCharacterSummaries(reader)) {
        if (position++ === index) {
            return { revision: reader.revision, characterId: summary.id }
        }
    }
    return null
}

async function resolvePinnedConversationTarget(
    reader: ScopedRevisionReader,
    characterIndex: number,
    chatIndex: number,
): Promise<PluginResolvedConversationTarget | null> {
    if (!Number.isSafeInteger(chatIndex) || chatIndex < 0) return null
    const character = await resolvePinnedCharacterTarget(reader, characterIndex)
    if (!character) return null
    let position = 0
    let cursor: string | undefined
    do {
        const page = await reader.queryConversations({
            characterId: character.characterId,
            order: 'configured',
            limit: 128,
            cursor,
        })
        assertPinnedRevision(
            reader.revision,
            page.revision,
            `Conversation page for ${character.characterId}`,
        )
        for (const summary of page.items) {
            if (position++ === chatIndex) {
                return { ...character, conversationId: summary.id }
            }
        }
        cursor = page.nextCursor
    } while (cursor !== undefined)
    return null
}

async function readPinnedCompleteCharacter(
    reader: ScopedRevisionReader,
    characterId: string,
    live?: { target: SelectedConversationTarget; chat: Promise<Chat> } | null,
): Promise<PluginCompleteCharacter | null> {
    const detail = await reader.readCharacter(characterId)
    if (!detail) return null
    assertPinnedRevision(reader.revision, detail.revision, `Character ${characterId}`)
    const chats: Chat[] = []
    if (live && live.target.characterId === characterId) {
        let cursor: string | undefined
        do {
            const page = await reader.queryConversations({ characterId, order: 'configured', limit: 100, cursor })
            assertPinnedRevision(reader.revision, page.revision, 'Plugin admission conversation catalog')
            for (const summary of page.items) {
                if (summary.id === live.target.conversationId) chats.push(await live.chat)
                else {
                    const chat = await reader.readConversation(characterId, summary.id)
                    if (!chat) throw new PluginReadBaselineError('target')
                    assertPinnedRevision(reader.revision, chat.revision, 'Plugin admission conversation')
                    chats.push(chat.value)
                }
            }
            cursor = page.nextCursor
        } while (cursor !== undefined)
    } else {
        for await (const conversation of iteratePinnedConversations(reader, characterId)) chats.push(conversation.value)
    }
    return { ...detail.value, chats } as PluginCompleteCharacter
}

/** Completes a copy of the open chat, which has no messages while the page holds only a part of them. */
function withStoredMessages(captured: Chat, stored: Chat): Chat {
    return Object.hasOwn(captured, 'message') ? captured : { ...captured, message: stored.message }
}

function hasCharacterUpdate(database: Record<string, unknown>): boolean {
    return Object.prototype.hasOwnProperty.call(database, 'characters')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false
    const prototype = Object.getPrototypeOf(value)
    return prototype === Object.prototype || prototype === null
}

function validateSafeKeys(database: Record<string, unknown>): void {
    for (const key of Object.keys(database)) {
        if (DANGEROUS_DATABASE_KEYS.has(key)) {
            throw new TypeError(`Unsafe plugin database key: ${key}`)
        }
    }
}

export function validatePluginDatabaseUpdate(
    database: unknown,
): asserts database is Record<string, unknown> {
    if (!isPlainRecord(database)) {
        throw new TypeError('Plugin database update must be a plain record')
    }
    validateSafeKeys(database)
    if (Object.prototype.hasOwnProperty.call(database, 'plugins')) {
        if (!Array.isArray(database.plugins) || database.plugins.some((plugin) =>
            !isPlainRecord(plugin) || typeof plugin.name !== 'string' || typeof plugin.script !== 'string')) {
            throw new TypeError('plugins must be an array of plugin records')
        }
    }
    if (Object.prototype.hasOwnProperty.call(database, 'pluginCustomStorage')) {
        if (!isPlainRecord(database.pluginCustomStorage)) {
            throw new TypeError('pluginCustomStorage must be a plain record')
        }
        validateSafeKeys(database.pluginCustomStorage)
    }
}

/** Plugin storage values in a detached submission become what `pluginStorage.setItem` would store. */
function normalizeSubmittedPluginStorage(
    submitted: Record<string, unknown>,
    allowedKeys: readonly string[],
): void {
    const storage = submitted.pluginCustomStorage
    if (isPlainRecord(storage)) {
        for (const key of Object.keys(storage)) {
            if (storage[key] !== undefined) defineOwnEnumerableProperty(storage, key, toPluginStorageJsonValue(storage[key]))
        }
    }
    // Keys outside allowedKeys are stored as plugin storage, as databaseUnitChanges routes them.
    for (const key of Object.keys(submitted)) {
        if (key === 'pluginCustomStorage' || allowedKeys.includes(key) || submitted[key] === undefined) continue
        defineOwnEnumerableProperty(submitted, key, toPluginStorageJsonValue(submitted[key]))
    }
}

function validatePluginCompleteChat(value: unknown): asserts value is Chat {
    if (!value || typeof value !== 'object') {
        throw new TypeError('Plugin conversation replacement must be a complete object')
    }
    const record = value as Record<string, unknown>
    if (typeof record.id !== 'string' || record.id.length === 0) {
        throw new TypeError('Plugin conversation replacement must have a nonempty ID')
    }
    if (!Array.isArray(record.message)) {
        throw new TypeError('Plugin conversation replacement messages must be an array')
    }
}

export function validatePluginCompleteCharacter(
    value: unknown,
): asserts value is PluginCompleteCharacter {
    if (!value || typeof value !== 'object') {
        throw new TypeError('Plugin character replacement must be a complete object')
    }
    const record = value as Record<string, unknown>
    if (typeof record.chaId !== 'string' || record.chaId.length === 0) {
        throw new TypeError('Plugin character replacement must have a nonempty character ID')
    }
    if (isWorkingSetCharacterStub(value as PluginCompleteCharacter)) {
        throw new TypeError('Plugin database characters cannot contain catalog working-set stubs')
    }
    if (!Array.isArray(record.chats)) {
        throw new TypeError(`Plugin database character ${record.chaId} is not fully hydrated`)
    }
    const conversationIds = new Set<string>()
    for (const conversation of record.chats) {
        if (
            !conversation ||
            typeof conversation !== 'object' ||
            typeof (conversation as Record<string, unknown>).id !== 'string' ||
            (conversation as Record<string, unknown>).id === '' ||
            !Array.isArray((conversation as Record<string, unknown>).message)
        ) {
            throw new TypeError(`Plugin database character ${record.chaId} is not fully hydrated`)
        }
        if (conversationIds.has(conversation.id!)) {
            throw new TypeError(`Plugin character contains duplicate conversation ID ${conversation.id}`)
        }
        conversationIds.add(conversation.id!)
    }
}

function validateCompleteCharacters(value: unknown): asserts value is Database['characters'] {
    if (!Array.isArray(value)) {
        throw new TypeError('Plugin database characters must be an array')
    }
    const characterIds = new Set<string>()
    for (const character of value) {
        validatePluginCompleteCharacter(character)
        if (characterIds.has(character.chaId)) {
            throw new TypeError(`Plugin database contains duplicate character ID ${character.chaId}`)
        }
        characterIds.add(character.chaId)
    }
}

/**
 * A full replacement writes the flat projection back, so the ownership sidecar
 * has to ride along or every row would land unowned. Keys the calling plugin
 * supplied belong to it; the rest keep the owner the store already records. A
 * plugin that sends an explicit `pluginCustomStorage` replaces its own keys
 * only, because the snapshot it read never showed it anyone else's.
 */
export function applyPluginDatabaseUpdate(
    candidate: Database,
    update: Record<string, unknown>,
    allowedKeys: readonly string[],
    owner: string,
    ownerOf: (key: string) => string = resolveLifecyclePluginStorageOwner,
): void {
    validatePluginDatabaseUpdate(update)
    const mutableCandidate = candidate as unknown as Record<string, unknown>
    const allowedKeySet = new Set(allowedKeys)
    const hasExplicitCustomStorage = Object.prototype.hasOwnProperty.call(
        update,
        'pluginCustomStorage',
    ) && allowedKeySet.has('pluginCustomStorage')
    const existingCustomStorage = candidate.pluginCustomStorage ?? {}
    if (!isPlainRecord(existingCustomStorage)) {
        throw new TypeError('Existing pluginCustomStorage must be a plain record')
    }
    const customStorage: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(existingCustomStorage)) {
        if (hasExplicitCustomStorage && ownerOf(key) === owner) continue
        customStorage[key] = value
    }
    if (hasExplicitCustomStorage) {
        Object.assign(customStorage, update.pluginCustomStorage as Record<string, unknown>)
    }

    for (const key of Object.keys(update).filter((key) => allowedKeySet.has(key)).sort()) {
        if (key === 'plugins') {
            const reconciled = reconcilePluginListUpdate(candidate.plugins ?? [], update.plugins as RisuPlugin[])
            candidate.plugins = [...reconciled.installed, ...reconciled.additions]
        } else if (key !== 'pluginCustomStorage') mutableCandidate[key] = update[key]
    }
    const updatedKeys = new Set<string>()
    for (const key of Object.keys(update).filter((key) => !allowedKeySet.has(key)).sort()) {
        customStorage[key] = update[key]
        updatedKeys.add(key)
    }
    if (hasExplicitCustomStorage) {
        for (const key of Object.keys(update.pluginCustomStorage as Record<string, unknown>)) {
            updatedKeys.add(key)
        }
    }
    candidate.pluginCustomStorage = customStorage
    const meta: PluginStorageMeta = {}
    const now = Date.now()
    for (const key of Object.keys(customStorage)) {
        meta[key] = { plugin: updatedKeys.has(key) ? owner : ownerOf(key), updatedAt: now }
    }
    ;(candidate as Database & { pluginStorageMeta?: PluginStorageMeta }).pluginStorageMeta = meta
}

export function createPluginDatabaseAccess(
    dependencies: PluginDatabaseAccessDependencies,
): PluginDatabaseAccess {
    const storageObservation = dependencies.storageObservation ?? new PluginStorageObservation(dependencies.owner)
    const storageWriteCheck = (prepare: ReturnType<PluginStorageObservation['captureWrite']>, units: readonly PluginUnitMutation[]) => prepare(units.flatMap(unit => {
        const [kind, owner, key] = JSON.parse(unit.key) as string[]
        if (kind !== 'plugin' || owner !== dependencies.owner) return []
        return [unit.type === 'set' ? { type: 'set' as const, owner, key, value: unit.value } : { type: 'delete' as const, owner, key }]
    }))
    const readBaselines = new PluginReadBaselines(dependencies.owner, dependencies.getStorageAuthorityEpoch)
    const acquirePin = async (revision: DataRevision) => readingShownDefaults(await dependencies.store.acquireRevision(revision))
    // A database diff never looks past the submitted keys, so admission copies only those from the working copy.
    const admissionDatabase = (submitted: Record<string, unknown>) => {
        const live = dependencies.getCompatibilityDatabase() as unknown as Record<string, unknown>
        const picked: Record<string, unknown> = {}
        for (const key of Object.keys(submitted)) if (Object.hasOwn(live, key)) defineOwnEnumerableProperty(picked, key, live[key])
        return dependencies.snapshot(picked)
    }
    const snapshotWithProvenance = <T>(value: T): T => {
        const detached = dependencies.snapshot(value)
        attachPluginReadProvenance(detached, collectPluginReadProvenance(value))
        return detached
    }
    /** The baseline of a stored write, which the plugin's own object keeps for its next save. */
    const saveBaseline = (value: unknown, candidate: unknown, kind: PluginReadKind, target: string, authority: number) => ({
        kind, characterId: kind === 'character' ? target : undefined,
        accept(intents: readonly PluginFieldIntent[], rows?: PluginMessageFingerprints) {
            readBaselines.acceptSaved(candidate, kind, target, intents, authority, rows)
            const token = getPluginReadToken(candidate)
            if (token && value && typeof value === 'object') attachPluginReadProvenance(value, [{ path: [], token }])
        },
    })
    const saveTurns = new Map<string, Promise<void>>()
    /** The target of a patch that names characters by index: it takes its turn among the saves of all of them. */
    const EVERY_CHARACTER = 'characters'
    /** Each save is compared with what the one before it stored, so saves of one target run in call order. */
    const takeSaveTurn = (characters: unknown, ...others: string[]) => {
        const targets = [...others]
        for (const character of Array.isArray(characters) ? characters : []) {
            targets.push(`character:${character?.chaId}`)
            for (const chat of Array.isArray(character?.chats) ? character.chats : []) targets.push(`chat:${chat?.id}`)
        }
        const earlier = others.includes(EVERY_CHARACTER) ? saveTurns.keys() : [...targets, EVERY_CHARACTER]
        const previous = new Set([...earlier].flatMap(target => saveTurns.get(target) ?? []))
        let finish!: () => void
        const turn = new Promise<void>(resolve => { finish = resolve })
        for (const target of targets) saveTurns.set(target, turn)
        return {
            ready: previous.size ? Promise.all(previous).then(() => {}) : null,
            finish() {
                for (const target of targets) if (saveTurns.get(target) === turn) saveTurns.delete(target)
                finish()
            },
        }
    }
    const databaseUnitChanges = (intents: ReturnType<PluginReadBaselines['intent']>, submitted: Record<string, unknown>, allowedKeys: readonly string[]) => {
        const normalized = intents.map(intent => allowedKeys.includes(String(intent.path[0])) || intent.path[0] === 'pluginCustomStorage'
            ? intent
            : { ...intent, path: ['pluginCustomStorage', ...intent.path] })
        return pluginUnitIntents(normalized, 'database', dependencies.owner, submitted, undefined, undefined,
            () => dependencies.snapshot(dependencies.getCompatibilityDatabase().characterOrder ?? []))
    }
    const captureLiveAdmission = (characterId?: string, conversationId?: string) => {
        if (!dependencies.getLiveRuntime) return null
        const target = dependencies.captureSelectedConversationTarget()
        if (!target || (characterId && characterId !== target.characterId) ||
            (conversationId && conversationId !== target.conversationId) || !getGenerationOutputPhase(target)) return null
        const shell = dependencies.getCompatibilityDatabase().characters.find(char => char.chaId === target.characterId)
            ?.chats.find(chat => chat.id === target.conversationId)
        if (!shell) return null
        const runtime = dependencies.getLiveRuntime()
        const view = runtime.getActiveConversationViewportSource()?.snapshot()
        const chat = readGenerationConversation(target, shell, dependencies.store, runtime).then(projected => {
            if (view) bindPluginAdmissionMessages(projected.message, view.positionKeyAt ?? view.keyAt)
            return projected
        })
        // Whoever needs the chat awaits it later, and a call that ends before that has no use for the failure.
        chat.catch(() => {})
        return { target, chat }
    }
    type Changes = ReturnType<typeof pluginUnitIntents>
    /** What a patch writes into a conversation, once it is known what that holds. False writes nothing. */
    type FitPatch = (chat: Chat, phase: GenerationOutputPhase) => false | ReturnType<typeof repeatConversationPatch> & { list?: ListBesideReplies }
    /** A message list with the newer text of the replies it is written beside, and where those are. */
    interface ListBesideReplies { messages: Message[]; replies: Set<number> }
    /** Writes the changes of one conversation while a response is written to it. `attempt` runs in the save queue. */
    const createGeneratingWrite = (
        runtime: PersistentDataRuntime, target: SelectedConversationTarget, changes: Changes,
        assertCurrent: () => void, reserved: GenerationOutputWrite | null, lite = false, fit?: FitPatch,
    ) => {
        const metadataFields = changes.units.flatMap(unit => {
            const [kind, characterId, conversationId, field] = JSON.parse(unit.key) as string[]
            return kind === 'conversation' && target.characterId === characterId && target.conversationId === conversationId
                ? [{ unit, field }] : []
        })
        const whole = changes.wholeMessages.find(intent => intent.characterId === target.characterId && intent.conversationId === target.conversationId)
        if (lite && (changes.wholeMessages.some(intent => intent !== whole) || changes.units.some(unit => {
            const [kind, owner] = JSON.parse(unit.key) as string[]
            return (kind === 'character' || kind === 'conversation' ||
                (['order', 'exists'].includes(kind) && ['characters', 'conversations', 'character', 'conversation'].includes(owner))) &&
                !metadataFields.some(entry => entry.unit === unit)
        }))) throw new Error(SYNCHRONOUS_CHARACTER_SET_ERROR)
        let local: GenerationOutputWrite | undefined
        let rows: PluginMessageFingerprints | undefined
        const saveFailed = whole || metadataFields.length
            ? (error: unknown) => (reserved ?? local)?.failIntervalSave(error) : undefined
        return {
            saveFailed,
            async attempt(): Promise<boolean | { wait: Promise<void> } | { retry: true }> {
                assertCurrent()
                const selected = dependencies.captureSelectedConversationTarget()
                const phase = getGenerationOutputPhase(target)
                const write = reserved ?? local
                write?.assertIntervalOwner()
                if (write && phase && write.phase !== phase) throw new PluginReadBaselineError('stale')
                if (!phase || selected?.navigationGeneration !== target.navigationGeneration ||
                    selected.characterId !== target.characterId || selected.conversationId !== target.conversationId) return false
                const admission = write ?? (local = phase.holdWrite())
                if (admission.scriptWait) return { wait: admission.scriptWait }
                if (!whole && !metadataFields.length) return true
                const shell = dependencies.getCompatibilityDatabase().characters.find(char => char.chaId === target.characterId)
                    ?.chats.find(chat => chat.id === target.conversationId)
                if (!shell) return false
                const source = runtime.getActiveConversationViewportSource()
                const overlay = runtime.captureSelectedConversationAuthority()?.overlay
                const epoch = overlay?.epoch
                const readsMessages = whole || fit
                const chat = readsMessages && overlay ? await readGenerationConversation(selected, shell, dependencies.store, runtime) : shell
                assertCurrent()
                admission.assertIntervalOwner()
                if (getGenerationOutputPhase(target) !== phase) return false
                if (admission.scriptWait) return { wait: admission.scriptWait }
                if (readsMessages && overlay) {
                    if (runtime.captureSelectedConversationAuthority()?.overlay !== overlay || overlay.epoch !== epoch ||
                        overlay.revision !== selected.storeRevision) return { retry: true }
                    // A long read may span many stream chunks. Overlay bodies remain available after viewport eviction.
                    for (const interval of overlay.intervals(0, overlay.count)) {
                        if ('messages' in interval) interval.messages.forEach((message, offset) => {
                            chat.message[interval.start + offset] = message
                        })
                    }
                }
                const fitted = fit?.(chat, phase)
                if (fitted === false) return false
                const valueOf = ({ unit, field }: typeof metadataFields[number]) =>
                    fitted?.fields.has(field) ? fitted.fields.get(field) : unit.type === 'set' ? unit.value : undefined
                const protectedRows = new Set<number>([phase.messageIndex, ...fitted?.list?.replies ?? []])
                const recovery = shell.rerollRecovery
                const reroll = whole && recovery ? alignRerollStart(chat.message, recovery) : recovery
                if (whole && reroll?.phase === 'generating') {
                    for (const index of rerollProtectedIndexes(chat.message, reroll, phase.messageIndex)) protectedRows.add(index)
                }
                const metadata = cloneConversationMetadata(shell)
                for (const entry of metadataFields) {
                    if (entry.unit.type === 'delete') delete metadata[entry.field]
                    else defineOwnEnumerableProperty(metadata, entry.field, valueOf(entry))
                }
                const baseline = whole && getPluginMessageBaseline(whole.messages)
                const positionView = source?.snapshot()
                const plan = whole && !fitted?.rows && planGenerationSetterRanges(baseline,
                    fitted?.list?.messages ?? whole.messages, chat.message, protectedRows,
                    index => {
                        const key = (positionView?.positionKeyAt ?? positionView?.keyAt)?.(index)
                        const proof = baseline?.known.positionKeys?.get(index)
                        return key !== undefined && proof !== undefined && pluginMessageDigest(key) === proof
                    })
                const ranges = fitted?.rows ? [...fitted.rows].sort(([a], [b]) => a - b).map(([start, message]) =>
                    ({ start, before: [chat.message[start]], messages: [message], anchor: chat.message[start] })) : plan?.ranges ?? []
                rows = plan?.rows
                if (reroll?.phase === 'generating') metadata.rerollRecovery = rerollAfterPluginRanges(reroll, ranges)
                return applyGenerationConversationRanges(selected, shell, phase, ranges, metadata, runtime) ? true : { retry: true }
            },
            /** Takes what was written out of the changes. */
            accept(): Pick<PluginStorageWriteCheck, 'saveFailed'> & { rows?: PluginMessageFingerprints } {
                const routed = new Set(metadataFields.map(item => item.unit))
                changes.units = changes.units.filter(unit => !routed.has(unit))
                changes.wholeMessages = changes.wholeMessages.filter(intent => intent !== whole)
                return { saveFailed, rows }
            },
            release() { local?.release() },
        }
    }
    const routeGeneratingWrite = async (
        reason: string, target: SelectedConversationTarget | null, changes: Changes,
        assertCurrent: () => void, reserved: GenerationOutputWrite | null, lite = false, fit?: FitPatch,
    ) => {
        reserved?.assertIntervalOwner()
        if (!target || !dependencies.getLiveRuntime) return false
        const runtime = dependencies.getLiveRuntime()
        const write = createGeneratingWrite(runtime, target, changes, assertCurrent, reserved, lite, fit)
        try {
            for (;;) {
                const result = await runtime.withLiveConversationWrite(reason, write.attempt, write.saveFailed)
                if (typeof result === 'boolean') return result && write.accept()
                if ('wait' in result) await result.wait
            }
        } finally {
            write.release()
        }
    }
    const captureCharacterAdmission = (characterId: string, characterIndex?: number): Promise<unknown> => {
        const live = dependencies.getCompatibilityDatabase().characters?.find(value => value.chaId === characterId)
        const hydratedDetail = Boolean(live && !isWorkingSetCharacterStub(live))
        const hydratedChats = new Set(live?.chats.filter(chat => !isConversationSummaryStub(chat)).map(chat => chat.id))
        const liveAdmission = captureLiveAdmission(characterId)
        const admission = live ? dependencies.snapshot(live) : undefined
        const project = async (character: typeof admission) => {
            if (character && liveAdmission) {
                const projected = await liveAdmission.chat
                character.chats = character.chats.map(chat => chat.id === projected.id ? projected : chat)
            }
            return character
        }
        if (admission && hydratedDetail && admission.chats.every(chat => hydratedChats.has(chat.id) &&
            (Object.hasOwn(chat, 'message') || chat.id === liveAdmission?.target.conversationId))) return project(admission)
        const revision = dependencies.getPersistentRevision()
        const authority = dependencies.getStorageAuthorityEpoch()
        const pin = acquirePin(revision)
        return pin.then(reader => withPersistentRevisionLease(reader, async reader => {
            assertPinnedRevision(revision, reader.revision, 'Plugin admission')
            dependencies.assertPersistentMutationAllowed(authority)
            const target = characterIndex === undefined ? { characterId } : await resolvePinnedCharacterTarget(reader, characterIndex)
            if (!target) return {}
            const persisted = await readPinnedCompleteCharacter(reader, target.characterId, liveAdmission)
            dependencies.assertPersistentMutationAllowed(authority)
            if (!persisted) throw new PluginReadBaselineError('target')
            if (!admission || !hydratedDetail) return project(dependencies.snapshot(persisted))
            const { chats, ...detail } = admission
            return project({
                ...dependencies.snapshot(persisted), ...detail,
                chats: persisted.chats.map(chat => {
                    const captured = chats.find(value => value.id === chat.id)
                    return captured && hydratedChats.has(captured.id)
                        ? withStoredMessages(captured, dependencies.snapshot(chat)) : dependencies.snapshot(chat)
                }),
            })
        })).catch(error => {
            if (error instanceof PluginReadBaselineError) throw error
            throw new PluginReadBaselineError('stale')
        })
    }
    const captureConversationAdmission = (characterIndex: number, conversationId: string): Promise<{
        characterId: string
        conversation: Chat | undefined
    } | null> => {
        const selected = dependencies.captureSelectedConversationTarget()
        if (selected?.conversationId === conversationId &&
            readBaselines.hasRead('conversation', JSON.stringify([selected.characterId, conversationId]))) {
            const character = dependencies.getCompatibilityDatabase().characters?.[characterIndex]
            if (character?.chaId === selected.characterId) return Promise.resolve({ characterId: selected.characterId, conversation: undefined })
        }
        const liveAdmission = selected ? captureLiveAdmission(selected.characterId, conversationId) : null
        if (liveAdmission && dependencies.getCompatibilityDatabase().characters?.[characterIndex]?.chaId === liveAdmission.target.characterId) {
            return liveAdmission.chat.then(conversation => ({ characterId: liveAdmission.target.characterId, conversation }))
        }
        const captured = new Map<string, Chat>()
        for (const character of dependencies.getCompatibilityDatabase().characters ?? []) {
            if (readBaselines.hasRead('conversation', JSON.stringify([character.chaId, conversationId]))) continue
            const conversation = character.chats.find(chat => chat.id === conversationId)
            if (conversation && !isConversationSummaryStub(conversation)) {
                captured.set(character.chaId, dependencies.snapshot(conversation))
            }
        }
        const revision = dependencies.getPersistentRevision()
        const authority = dependencies.getStorageAuthorityEpoch()
        const pin = acquirePin(revision)
        return pin.then(reader => withPersistentRevisionLease(reader, async reader => {
            assertPinnedRevision(revision, reader.revision, 'Plugin conversation admission')
            dependencies.assertPersistentMutationAllowed(authority)
            const target = await resolvePinnedCharacterTarget(reader, characterIndex)
            dependencies.assertPersistentMutationAllowed(authority)
            if (!target) return null
            if (readBaselines.hasRead('conversation', JSON.stringify([target.characterId, conversationId]))) {
                return { characterId: target.characterId, conversation: undefined }
            }
            let conversation = liveAdmission?.target.characterId === target.characterId ? await liveAdmission.chat : captured.get(target.characterId)
            if (!conversation || !Object.hasOwn(conversation, 'message')) {
                const persisted = await reader.readConversation(target.characterId, conversationId)
                dependencies.assertPersistentMutationAllowed(authority)
                if (persisted) {
                    assertPinnedRevision(revision, persisted.revision, 'Plugin conversation admission')
                    const stored = dependencies.snapshot(persisted.value)
                    conversation = conversation ? withStoredMessages(conversation, stored) : stored
                }
            }
            return { characterId: target.characterId, conversation }
        })).catch(error => {
            if (error instanceof PluginReadBaselineError) throw error
            throw new PluginReadBaselineError('stale')
        })
    }
    const captureDatabaseAdmission = (submitted: Record<string, unknown>): Promise<Record<string, unknown>> => {
        const submitsCharacters = Object.hasOwn(submitted, 'characters')
        const liveAdmission = submitsCharacters ? captureLiveAdmission() : null
        const liveHydration = new Map(submitsCharacters ? dependencies.getCompatibilityDatabase().characters?.map(character => [character.chaId, { detail: !isWorkingSetCharacterStub(character), chats: new Set(character.chats.filter(chat => !isConversationSummaryStub(chat)).map(chat => chat.id)) }]) : [])
        const captured = admissionDatabase(submitted) as unknown as Record<string, any>
        const needsPinned = ['characters', 'botPresets', 'pluginCustomStorage'].some(key => Object.hasOwn(submitted, key))
        if (!needsPinned) return Promise.resolve(captured)
        const revision = dependencies.getPersistentRevision()
        const authority = dependencies.getStorageAuthorityEpoch()
        const pin = acquirePin(revision)
        return pin.then(reader => withPersistentRevisionLease(reader, async reader => {
            assertPinnedRevision(revision, reader.revision, 'Plugin database admission')
            dependencies.assertPersistentMutationAllowed(authority)
            if (Object.hasOwn(submitted, 'characters')) {
                const characters: PluginCompleteCharacter[] = []
                for await (const item of iteratePinnedCharacters(reader)) {
                    const character = await readPinnedCompleteCharacter(reader, item.summary.id, liveAdmission)
                    if (!character) throw new PluginReadBaselineError('target')
                    const live = (captured.characters as PluginCompleteCharacter[] | undefined)?.find(value => value.chaId === item.summary.id)
                    const hydration = live && liveHydration.get(live.chaId)
                    const complete = dependencies.snapshot(character)
                    if (live && hydration) {
                        const chats = complete.chats.map(chat => hydration.chats.has(chat.id) ? withStoredMessages(live.chats.find(value => value.id === chat.id)!, chat) : chat)
                        characters.push(hydration.detail ? { ...live, chats } : { ...complete, chats })
                    } else characters.push(complete)
                }
                if (liveAdmission) {
                    const projected = await liveAdmission.chat
                    const character = characters.find(value => value.chaId === liveAdmission.target.characterId)
                    if (character) character.chats = character.chats.map(chat => chat.id === projected.id ? projected : chat)
                }
                captured.characters = characters
            }
            if (Object.hasOwn(submitted, 'botPresets')) {
                const catalog = await reader.queryPresets()
                assertPinnedRevision(revision, catalog.revision, 'Plugin preset admission')
                const presets: unknown[] = []
                for (const item of catalog.items) {
                    const preset = await reader.readPreset(item.id)
                    if (!preset) throw new PluginReadBaselineError('target')
                    assertPinnedRevision(revision, preset.revision, 'Plugin preset admission')
                    presets.push(dependencies.snapshot(preset.value))
                }
                captured.botPresets = presets
            }
            if (Object.hasOwn(submitted, 'pluginCustomStorage')) {
                const storage: Record<string, unknown> = {}
                for await (const item of streamPinnedPluginValues(reader, dependencies.owner)) defineOwnEnumerableProperty(storage, item.key, dependencies.snapshot(item.value))
                captured.pluginCustomStorage = storage
            }
            dependencies.assertPersistentMutationAllowed(authority)
            return captured
        })).catch(error => {
            if (error instanceof PluginReadBaselineError) throw error
            throw new PluginReadBaselineError('stale')
        })
    }
    let openPromise: Promise<void> | undefined
    const openStore = () => (openPromise ??= dependencies.store.open().finally(() => {
        openPromise = undefined
    }))
    const positionProofs = new WeakMap<ScopedRevisionReader, PluginReadPositionProof>()
    // A setting comes from the working copy in every database read, as a subset read without
    // characters takes it: the stored root keeps preset and persona mirrors and the selected
    // persona in their persisted form.
    const acquireDatabaseReader = async (rootKeys: string[]) => {
        const keys = rootKeys.filter((key) => !isRootCollection(key))
        let settings!: Map<string, unknown>
        const reader = await acquireCurrentRevisionReader(() => {
            const database = dependencies.getCompatibilityDatabase() as unknown as Record<string, unknown>
            settings = new Map(keys.map((key) => [key, dependencies.snapshot(database[key])]))
        })
        return { reader, settings }
    }
    const acquireCurrentRevisionReader = async (beforePin?: () => void): Promise<ScopedRevisionLease> => {
        const reader = await acquireCurrentRevisionWithRetry(
            (revision) => {
                beforePin?.()
                return acquirePin(revision)
            },
            () => readCurrentRevision(dependencies.store),
        )
        try {
            const selected = dependencies.getLiveRuntime ? dependencies.captureSelectedConversationTarget() : null
            if (dependencies.getLiveRuntime && selected && selected.storeRevision === reader.revision) {
                const runtime = dependencies.getLiveRuntime()
                const authority = runtime.captureSelectedConversationAuthority()
                const session = runtime.getActiveConversationSession()
                const clean = session ? session.version === session.persistedVersion : authority && authority.sessionVersion === authority.persistedSessionVersion
                const view = clean ? runtime.getActiveConversationViewportSource()?.snapshot() : undefined
                if (view && view.storeRevision === reader.revision) {
                    const target = JSON.stringify([selected.characterId, selected.conversationId])
                    positionProofs.set(reader, (conversation, index) => conversation === target ? (view.positionKeyAt ?? view.keyAt)(index) : undefined)
                }
            }
        } catch (error) {
            await releasePersistentRevisionLease(reader)
            throw error
        }
        return reader
    }
    const prepareQuery = async (signal?: AbortSignal) => {
        throwIfQueryAborted(signal)
        await dependencies.flushPendingData('plugin-database-query')
        throwIfQueryAborted(signal)
        await openStore()
        throwIfQueryAborted(signal)
    }
    const rejectIdentityReplacement = (
        context: PluginFullObjectCallContext,
        operation: PluginIdentityReplacementOperation,
        targetId: string,
        attemptedId: string,
    ): never => {
        const diagnostic = {
            kind: 'plugin-identity-replacement-rejected',
            pluginName: context.pluginName,
            operation,
            targetId,
            attemptedId,
        } satisfies PluginIdentityReplacementDiagnostic
        dependencies.reportIdentityReplacementRejected(diagnostic)
        throw new PluginIdentityReplacementRejectedError(diagnostic)
    }
    // Reserve admission before the setter starts its asynchronous index and baseline reads.
    // The script can then finish and commit; the generation releases its reply after the admitted write.
    const holdProcessingWrite = (target: SelectedConversationTarget | null) => {
        const phase = target && dependencies.getLiveRuntime && getGenerationOutputPhase(target)
        return phase?.scriptRunning ? phase.holdWrite() : null
    }
    const flushScopedSetter = async (write: GenerationOutputWrite | null) => {
        try { await dependencies.flushPendingData('plugin-full-object-write') }
        catch (error) { write?.failIntervalSave(error); throw error }
    }
    const acquireSelectedLease = async (
        selectedTarget: SelectedConversationTarget | null,
        characterId: string,
        conversationId?: string,
        assertPublicationAllowed?: () => void,
    ): Promise<CompleteConversationLease | null> => {
        if (!selectedTarget || selectedTarget.characterId !== characterId) return null
        if (conversationId !== undefined && selectedTarget.conversationId !== conversationId) {
            return null
        }
        if (assertPublicationAllowed) {
            return dependencies.acquireCompleteConversation('plugin-full-object-setter', selectedTarget, assertPublicationAllowed)
        }
        return dependencies.acquireCompleteConversation(
            'plugin-full-object-setter',
            selectedTarget,
        )
    }
    const captureSelectedCallBoundary = () => {
        const authorityEpoch = dependencies.getStorageAuthorityEpoch()
        dependencies.assertPersistentMutationAllowed(authorityEpoch)
        return {
            authorityEpoch,
            characterId: dependencies.getSelectedCharacterId(),
            navigationGeneration: dependencies.getNavigationGeneration(),
            target: dependencies.captureSelectedConversationTarget(),
        }
    }
    const recaptureSelectedTarget = (boundary: ReturnType<
        typeof captureSelectedCallBoundary
    >): SelectedConversationTarget | null => {
        dependencies.assertPersistentMutationAllowed(boundary.authorityEpoch)
        const target = dependencies.captureSelectedConversationTarget()
        if (
            !boundary.target ||
            !target ||
            boundary.characterId !== boundary.target.characterId ||
            boundary.navigationGeneration !== boundary.target.navigationGeneration ||
            dependencies.getSelectedCharacterId() !== boundary.characterId ||
            dependencies.getNavigationGeneration() !== boundary.navigationGeneration ||
            target.navigationGeneration !== boundary.navigationGeneration ||
            target.characterId !== boundary.target.characterId ||
            target.conversationId !== boundary.target.conversationId
        ) return null
        return target
    }
    // A leaseless scoped write is durably fenced by expectedRevision, but if
    // it lands on the currently selected conversation (stale call boundary
    // after navigating away and back), the published working-set replacement
    // detaches any live session from its conversation object. Invalidate the
    // session so it re-establishes against the replaced object.
    const invalidateLeaselessSelectedWrite = (
        characterId: string,
        conversationId?: string,
    ): void => {
        if (dependencies.getSelectedCharacterId() !== characterId) return
        if (conversationId !== undefined) {
            const current = dependencies.captureSelectedConversationTarget()
            if (!current || current.conversationId !== conversationId) return
        }
        dependencies.invalidateActiveConversationSession?.()
    }

    /** The part that went into the streaming conversation is stored even when the rest fails. Returns the rest. */
    const acceptRouted = (
        saved: ReturnType<typeof saveBaseline>, intents: readonly PluginFieldIntent[],
        target: SelectedConversationTarget, rows: PluginMessageFingerprints | undefined,
    ) => {
        const conversation = JSON.stringify([target.characterId, target.conversationId])
        const inConversation = (intent: PluginFieldIntent) =>
            saved.kind === 'conversation' || intentConversation(intent, saved.kind, saved.characterId) === conversation
        saved.accept(intents.filter(inConversation), rows)
        return intents.filter(intent => !inConversation(intent))
    }
    const commitScopedChanges = async (
        reason: string, boundary: ReturnType<typeof captureSelectedCallBoundary>,
        target: PluginResolvedCharacterTarget | PluginResolvedConversationTarget, changes: Changes,
        intents: readonly PluginFieldIntent[], saved: ReturnType<typeof saveBaseline>,
        context: PluginFullObjectCallContext, reserved: GenerationOutputWrite | null,
        publicWrite?: ReturnType<typeof captureGenerationPublicWrite>,
    ) => {
        const conversationId = 'conversationId' in target ? target.conversationId : undefined
        const assertCurrent = () => {
            throwIfFullObjectCallAborted(context.signal)
            dependencies.assertPersistentMutationAllowed(boundary.authorityEpoch)
            readBaselines.assertOpen()
            reserved?.assertIntervalOwner()
        }
        for (;;) {
            const selected = recaptureSelectedTarget(boundary)
            const current = dependencies.getLiveRuntime ? dependencies.captureSelectedConversationTarget() : selected
            const scoped = current?.characterId === target.characterId &&
                (conversationId === undefined || current.conversationId === conversationId) ? current : null
            const routed = await routeGeneratingWrite(reason, scoped, changes, assertCurrent, reserved)
            if (routed) {
                const rest = acceptRouted(saved, intents, scoped!, routed.rows)
                if (changes.units.length || changes.wholeMessages.length)
                    await dependencies.commitPersistentUnitIntent(reason, changes.units, [], changes.wholeMessages, undefined,
                        { saveFailed: routed.saveFailed, validate: assertCurrent, committed() {} })
                saved.accept(rest)
                return true
            }
            const assertOrdinary = () => {
                assertCurrent()
                if (dependencies.getLiveRuntime && scoped && getGenerationOutputPhase(scoped)) throw new PluginOutputPhaseStarted()
            }
            let lease: CompleteConversationLease | null = null
            let redirected = false
            try {
                assertOrdinary()
                lease = await acquireSelectedLease(selected, target.characterId, conversationId,
                    scoped && dependencies.getLiveRuntime ? assertOrdinary : undefined)
                assertOrdinary()
                if (publicWrite && 'conversationId' in target) publicWrite.prepare(target)
                if (scoped && dependencies.getLiveRuntime) {
                    await dependencies.commitPersistentUnitIntent(reason, changes.units, [], changes.wholeMessages, publicWrite ?? undefined,
                        { validate: assertOrdinary, committed() {} })
                } else if (publicWrite) {
                    await dependencies.commitPersistentUnitIntent(reason, changes.units, [], changes.wholeMessages, publicWrite)
                } else await dependencies.commitPersistentUnitIntent(reason, changes.units, [], changes.wholeMessages)
                if (!lease) invalidateLeaselessSelectedWrite(target.characterId, conversationId)
                saved.accept(intents)
                return true
            } catch (error) {
                if (!(error instanceof PluginOutputPhaseStarted)) throw error
                redirected = true
            } finally {
                lease?.release()
                if (lease && !redirected) dependencies.refreshSelectedConversationAfterReplacement(lease.target, lease.session)
            }
        }
    }

    return {
        expireReadBaselines: () => readBaselines.expire(),
        closeReadBaselines: () => { readBaselines.close(); if (!dependencies.storageObservation) storageObservation.dispose() },
        async getFullObjectSnapshotStream(target, context) {
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            throwIfFullObjectCallAborted(context.signal)
            await dependencies.flushPendingData('plugin-full-object-read')
            throwIfFullObjectCallAborted(context.signal)
            const selectedId = dependencies.getSelectedCharacterId()
            if (target.characterIndex === undefined && selectedId === null) return undefined
            await openStore()
            const reader = await acquireCurrentRevisionReader()
            let transferred = false
            try {
                throwIfFullObjectCallAborted(context.signal)
                const resolved = target.characterIndex === undefined
                    ? { characterId: selectedId! }
                    : target.chatIndex === undefined
                        ? await resolvePinnedCharacterTarget(reader, target.characterIndex)
                        : await resolvePinnedConversationTarget(reader, target.characterIndex, target.chatIndex)
                if (!resolved) return null
                const detail = await reader.readCharacter(resolved.characterId)
                if (!detail) return target.characterIndex === undefined ? undefined : null
                assertPinnedRevision(reader.revision, detail.revision, 'Character')
                const chunks = (async function* (): AsyncGenerator<PluginDatabaseSnapshotChunk> {
                    yield { type: 'arrayStart', key: 'characters' }
                    if ('conversationId' in resolved) {
                        yield { type: 'characterStart', key: 'characters', value: detail.value }
                        yield* streamPinnedConversation(reader, resolved.characterId, String(resolved.conversationId))
                    } else {
                        yield* streamPinnedCharacter(reader, resolved.characterId, detail.value)
                    }
                })()
                const baseline = 'conversationId' in resolved
                    ? readBaselines.beginSnapshot('conversation', JSON.stringify([resolved.characterId, resolved.conversationId]), readAuthority, positionProofs.get(reader))
                    : readBaselines.beginSnapshot('character', resolved.characterId, readAuthority, positionProofs.get(reader))
                const value = createPluginSnapshotStream(chunks, baseline, () => releasePersistentRevisionLease(reader), { signal: context.signal })
                transferred = true
                return {
                    __type: 'IFRAME_OBJECT_STREAM', value,
                    select: target.chatIndex === undefined ? 'character' : 'conversation',
                }
            } finally {
                if (!transferred) await releasePersistentRevisionLease(reader)
            }
        },

        async getCurrentCharacter(context) {
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            throwIfFullObjectCallAborted(context.signal)
            await dependencies.flushPendingData('plugin-full-object-read')
            throwIfFullObjectCallAborted(context.signal)
            const characterId = dependencies.getSelectedCharacterId()
            if (characterId === null) {
                return undefined
            }
            await openStore()
            const lease = await acquireCurrentRevisionReader()
            return withPersistentRevisionLease(lease, async (reader) => {
                throwIfFullObjectCallAborted(context.signal)
                const value = await readPinnedCompleteCharacter(reader, characterId)
                throwIfFullObjectCallAborted(context.signal)
                return value === null ? undefined : readBaselines.track(dependencies.snapshot(value), 'character', characterId, reader.revision, readAuthority, positionProofs.get(reader))
            })
        },

        async getCharacterFromIndex(index, context) {
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            throwIfFullObjectCallAborted(context.signal)
            await dependencies.flushPendingData('plugin-full-object-read')
            throwIfFullObjectCallAborted(context.signal)
            await openStore()
            const lease = await acquireCurrentRevisionReader()
            return withPersistentRevisionLease(lease, async (reader) => {
                throwIfFullObjectCallAborted(context.signal)
                const target = await resolvePinnedCharacterTarget(reader, index)
                const value = target
                    ? await readPinnedCompleteCharacter(reader, target.characterId)
                    : null
                throwIfFullObjectCallAborted(context.signal)
                return value === null ? null : readBaselines.track(dependencies.snapshot(value), 'character', target!.characterId, reader.revision, readAuthority, positionProofs.get(reader))
            })
        },

        async getChatFromIndex(characterIndex, chatIndex, context) {
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            throwIfFullObjectCallAborted(context.signal)
            await dependencies.flushPendingData('plugin-full-object-read')
            throwIfFullObjectCallAborted(context.signal)
            await openStore()
            const lease = await acquireCurrentRevisionReader()
            return withPersistentRevisionLease(lease, async (reader) => {
                throwIfFullObjectCallAborted(context.signal)
                const target = await resolvePinnedConversationTarget(
                    reader,
                    characterIndex,
                    chatIndex,
                )
                const found = target
                    ? await reader.readConversation(target.characterId, target.conversationId)
                    : null
                if (found) {
                    assertPinnedRevision(
                        reader.revision,
                        found.revision,
                        `Conversation ${target!.conversationId}`,
                    )
                }
                throwIfFullObjectCallAborted(context.signal)
                return found === null ? null : readBaselines.track(dependencies.snapshot(found.value), 'conversation', JSON.stringify([target!.characterId, target!.conversationId]), reader.revision, readAuthority, positionProofs.get(reader))
            })
        },

        async setCurrentCharacter(character, context) {
            const hold = holdProcessingWrite(dependencies.captureSelectedConversationTarget())
            let turn: ReturnType<typeof takeSaveTurn> | undefined
            try {
                validatePluginCompleteCharacter(character)
                turn = takeSaveTurn([character])
                const candidate = snapshotWithProvenance(character)
                const selectedBoundary = captureSelectedCallBoundary()
                const selectedId = dependencies.getSelectedCharacterId()
                if (turn.ready) await turn.ready
                throwIfFullObjectCallAborted(context.signal)
                const admission = readBaselines.hasRead('character', candidate.chaId) ? undefined : captureCharacterAdmission(selectedId ?? candidate.chaId)
                const intents = readBaselines.intent(candidate, 'character', candidate.chaId, admission ? await admission : {})
                const changesChat = intents.some(intent => intent.path[0] === 'chats' && intent.path[1] === selectedBoundary.target?.conversationId)
                await flushScopedSetter(changesChat && candidate.chaId === selectedBoundary.characterId ? hold : null)
                throwIfFullObjectCallAborted(context.signal)
                dependencies.assertPersistentMutationAllowed(selectedBoundary.authorityEpoch)
                const characterId = selectedBoundary.characterId
                if (characterId === null) return
                await openStore()
                const lease = await acquireCurrentRevisionReader()
                const target = await withPersistentRevisionLease(lease, async (reader) => {
                    const found = await reader.readCharacter(characterId)
                    if (!found) return null
                    assertPinnedRevision(reader.revision, found.revision, `Character ${characterId}`)
                    return { revision: reader.revision, characterId }
                })
                if (!target) throw new PluginFullObjectTargetStaleError(characterId)
                throwIfFullObjectCallAborted(context.signal)
                if (candidate.chaId !== target.characterId) {
                    rejectIdentityReplacement(
                        context,
                        'setCharacter',
                        target.characterId,
                        candidate.chaId,
                    )
                }
                const changes = pluginUnitIntents(intents, 'character', dependencies.owner, candidate, target.characterId)
                await commitScopedChanges('plugin-setCharacter', selectedBoundary, target, changes, intents,
                    saveBaseline(character, candidate, 'character', target.characterId, selectedBoundary.authorityEpoch), context, hold)
            } finally {
                turn?.finish()
                hold?.release()
            }
        },

        async setCharacterToIndex(index, character, context) {
            validatePluginCompleteCharacter(character)
            const hold = holdProcessingWrite(character.chaId === dependencies.getSelectedCharacterId() ? dependencies.captureSelectedConversationTarget() : null)
            const turn = takeSaveTurn([character])
            try {
                const candidate = snapshotWithProvenance(character)
                const selectedBoundary = captureSelectedCallBoundary()
                if (turn.ready) await turn.ready
                throwIfFullObjectCallAborted(context.signal)
                const admission = readBaselines.hasRead('character', candidate.chaId) ? undefined : captureCharacterAdmission(candidate.chaId, index)
                const intents = readBaselines.intent(candidate, 'character', candidate.chaId, admission ? await admission : {})
                const changesChat = intents.some(intent => intent.path[0] === 'chats' && intent.path[1] === selectedBoundary.target?.conversationId)
                await flushScopedSetter(changesChat && candidate.chaId === selectedBoundary.characterId ? hold : null)
                throwIfFullObjectCallAborted(context.signal)
                dependencies.assertPersistentMutationAllowed(selectedBoundary.authorityEpoch)
                await openStore()
                const lease = await acquireCurrentRevisionReader()
                const target = await withPersistentRevisionLease(lease, async (reader) =>
                    resolvePinnedCharacterTarget(reader, index))
                if (!target) return
                throwIfFullObjectCallAborted(context.signal)
                if (candidate.chaId !== target.characterId) {
                    rejectIdentityReplacement(
                        context,
                        'setCharacterToIndex',
                        target.characterId,
                        candidate.chaId,
                    )
                }
                const changes = pluginUnitIntents(intents, 'character', dependencies.owner, candidate, target.characterId)
                await commitScopedChanges('plugin-setCharacterToIndex', selectedBoundary, target, changes, intents,
                    saveBaseline(character, candidate, 'character', target.characterId, selectedBoundary.authorityEpoch), context, hold)
            } finally {
                turn.finish()
                hold?.release()
            }
        },

        async setChatToIndex(characterIndex, chatIndex, chat, context) {
            validatePluginCompleteChat(chat)
            const hold = holdProcessingWrite(chat.id === dependencies.captureSelectedConversationTarget()?.conversationId ? dependencies.captureSelectedConversationTarget() : null)
            const turn = takeSaveTurn([], `chat:${chat.id}`)
            try {
                const candidate = snapshotWithProvenance(chat)
                const selectedBoundary = captureSelectedCallBoundary()
                const publicWrite = captureGenerationPublicWrite(selectedBoundary.target)
                let committed = false
                try {
                    if (turn.ready) await turn.ready
                    throwIfFullObjectCallAborted(context.signal)
                    const admission = captureConversationAdmission(characterIndex, candidate.id!)
                    const admitted = await admission
                    await flushScopedSetter(admitted && admitted.characterId === selectedBoundary.characterId ? hold : null)
                    throwIfFullObjectCallAborted(context.signal)
                    dependencies.assertPersistentMutationAllowed(selectedBoundary.authorityEpoch)
                    await openStore()
                    const lease = await acquireCurrentRevisionReader()
                    const target = await withPersistentRevisionLease(lease, async (reader) =>
                        resolvePinnedConversationTarget(reader, characterIndex, chatIndex))
                    if (!target) return
                    throwIfFullObjectCallAborted(context.signal)
                    if (candidate.id !== target.conversationId) {
                        rejectIdentityReplacement(
                            context,
                            'setChatToIndex',
                            target.conversationId,
                            candidate.id!,
                        )
                    }
                    if (admitted && admitted.characterId !== target.characterId) throw new PluginReadBaselineError('target')
                    const conversation = JSON.stringify([target.characterId, target.conversationId])
                    const intents = readBaselines.intent(candidate, 'conversation', conversation, admitted?.conversation ?? {})
                    const changes = pluginUnitIntents(intents, 'conversation', dependencies.owner, candidate, target.characterId, target.conversationId)
                    committed = await commitScopedChanges('plugin-setChatToIndex', selectedBoundary, target, changes, intents,
                        saveBaseline(chat, candidate, 'conversation', conversation, selectedBoundary.authorityEpoch), context, hold, publicWrite)
                } finally {
                    await publicWrite?.finish(committed)
                }
            } finally {
                turn.finish()
                hold?.release()
            }
        },

        async queryCharacters(input = {}) {
            const limit = positiveLimit(
                input.limit,
                PLUGIN_SUMMARY_QUERY_DEFAULT_LIMIT,
                PLUGIN_SUMMARY_QUERY_MAX_LIMIT,
            )
            await prepareQuery()
            return dependencies.store.queryCharacters({
                search: input.search,
                order: input.order ?? 'configured',
                trash: input.trash ?? false,
                limit,
                cursor: input.cursor,
            })
        },

        async queryConversations(input) {
            requiredId(input.characterId, 'characterId')
            const limit = positiveLimit(
                input.limit,
                PLUGIN_SUMMARY_QUERY_DEFAULT_LIMIT,
                PLUGIN_SUMMARY_QUERY_MAX_LIMIT,
            )
            await prepareQuery()
            return queryShownConversations(dependencies.store, {
                characterId: input.characterId,
                order: input.order ?? 'configured',
                limit,
                cursor: input.cursor,
            })
        },

        async queryConversationMessages(input) {
            requiredId(input.characterId, 'characterId')
            requiredId(input.conversationId, 'conversationId')
            const query = {
                characterId: input.characterId,
                conversationId: input.conversationId,
                ...pluginMessageWindow(input),
            }

            await prepareQuery(input.signal)
            throwIfQueryAborted(input.signal)
            const result = await readShownConversationWindow(dependencies.store, query)
            throwIfQueryAborted(input.signal)
            return result ? { ...result.value, revision: result.revision } : null
        },

        async readConversationContext(request, options) {
            throwIfQueryAborted(options.signal)
            await dependencies.flushPendingData('plugin-conversation-context-read')
            throwIfQueryAborted(options.signal)
            await openStore()
            throwIfQueryAborted(options.signal)
            const lease = await acquireCurrentRevisionReader()
            return withPersistentRevisionLease(lease, async (reader) => {
                // The selected conversation is resolved after the pin, so it and every part agree.
                const selected = dependencies.captureSelectedConversationTarget()
                return readPinnedConversationContext(reader, request, {
                    selected: selected && {
                        characterId: selected.characterId,
                        conversationId: selected.conversationId,
                    },
                    allowPrivate: options.allowPrivate,
                    signal: options.signal,
                })
            })
        },

        async getDatabaseSnapshotStream(includeOnly, allowedKeys, filter) {
            assertDbFieldFilter(filter, allowedKeys)
            const observeStorage = storageObservation.beginSnapshot()
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            const requestedKeys =
                includeOnly === 'all'
                    ? [...allowedKeys]
                    : allowedKeys.filter((key) => includeOnly.includes(key))
            const rootKeys = [...new Set(requestedKeys.filter((key) => !RECORD_DATABASE_KEYS.has(key)))]
            const collectionKeys = rootKeys.filter(isRootCollection)
            await dependencies.flushPendingData('plugin-full-database-snapshot')
            await openStore()
            const { reader, settings } = await acquireDatabaseReader(rootKeys)
            const baseline = readBaselines.beginSnapshot('database', 'database', readAuthority, positionProofs.get(reader))
            // A key that loses a field is not a complete read, which a later whole-database write could be compared with.
            const fields = createFieldProjection(filter, (key) => baseline.ignore(key))
            let releasePromise: Promise<void> | undefined
            const release = () => releasePromise ??= releasePersistentRevisionLease(reader)
            const iterator = (async function* (): AsyncGenerator<PluginDatabaseSnapshotChunk> {
                let failed = false
                try {
                    const root = collectionKeys.length ? await readPinnedCollections(reader, collectionKeys) : { fields: {}, orders: {}, sizes: {} }
                    for (const key of requestedKeys) {
                        if (key === 'characters') {
                            yield { type: 'arrayStart', key }
                            for await (const character of iteratePinnedCharacters(reader)) {
                                const { detail, keepsChats } = fields.character(character.detail)
                                if (keepsChats) yield* streamPinnedCharacter(reader, character.summary.id, detail)
                                else yield { type: 'arrayPush', key, value: detail }
                            }
                        } else if (key === 'botPresets') {
                            yield { type: 'arrayStart', key }
                            const catalog = await reader.queryPresets()
                            assertPinnedRevision(reader.revision, catalog.revision, 'Preset catalog')
                            for (const summary of catalog.items) {
                                const preset = await reader.readPreset(summary.id)
                                if (!preset) throw new Error(`Missing preset ${summary.id}`)
                                assertPinnedRevision(
                                    reader.revision,
                                    preset.revision,
                                    `Preset ${summary.id}`,
                                )
                                yield { type: 'arrayPush', key, value: fields.item(key, preset.value) }
                            }
                        } else if (key === 'pluginCustomStorage') {
                            observeStorage([])
                            yield { type: 'recordStart', key }
                            for await (const item of streamPinnedPluginValues(reader, dependencies.owner)) {
                                if (!fields.keepsEntry(key, item.key)) continue
                                observeStorage([item.key])
                                yield { type: 'recordSet', key, entryKey: item.key, value: item.value }
                            }
                        } else if (Object.hasOwn(root.orders, key)) {
                            yield { type: 'arrayStart', key }
                            const known = { order: root.orders[key as RootMemberField]!, sizes: root.sizes[key as RootMemberField] }
                            for await (const member of iterateRootMembers(reader, key as RootMemberField, {}, known)) {
                                yield { type: 'arrayPush', key, value: fields.item(key, member) }
                            }
                        } else {
                            yield { type: 'set', key, value: fields.project(key, settings.has(key) ? settings.get(key) : Object.hasOwn(root.fields, key) ? root.fields[key] : undefined) }
                        }
                    }
                    if (fields.filteredKeys.length) {
                        yield { type: 'set', key: FIELD_FILTERED_KEYS_TAG, value: fields.filteredKeys }
                    }
                } catch (error) {
                    failed = true
                    throw error
                } finally {
                    try {
                        await release()
                    } catch (error) {
                        if (!failed) throw error
                    }
                }
            })()
            return createPluginSnapshotStream(iterator, baseline, release)
        },

        async getDatabaseSnapshot(includeOnly, allowedKeys, filter) {
            assertDbFieldFilter(filter, allowedKeys)
            const observeStorage = storageObservation.beginSnapshot()
            const readAuthority = dependencies.getStorageAuthorityEpoch()
            const requestedKeys =
                includeOnly === 'all'
                    ? [...allowedKeys]
                    : allowedKeys.filter((key) => includeOnly.includes(key))
            const needsCharacters = requestedKeys.includes('characters')
            const needsPersistentPresets = requestedKeys.includes('botPresets')
            const fields = createFieldProjection(filter)
            const { filteredKeys } = fields
            // Only complete values become the baseline of a later whole-database write.
            const track = (result: Record<string, unknown>, revision: DataRevision, proof?: PluginReadPositionProof) => {
                if (!filteredKeys.length) return readBaselines.track(result, 'database', 'database', revision, readAuthority, proof)
                const complete = Object.fromEntries(Object.entries(result).filter(([key]) => !filteredKeys.includes(key)))
                const token = getPluginReadToken(readBaselines.track(complete, 'database', 'database', revision, readAuthority, proof))!
                result[FIELD_FILTERED_KEYS_TAG] = filteredKeys
                attachPluginReadProvenance(result, [{ path: [], token }])
                return result
            }
            if (!needsCharacters && !needsPersistentPresets) {
                const compatibilityDatabase = dependencies.getCompatibilityDatabase()
                const result: Record<string, unknown> = {}
                for (const key of requestedKeys) {
                    if (key === 'pluginCustomStorage') {
                        await dependencies.flushPendingData('plugin-storage-snapshot')
                        result[key] = fields.project(key, await dependencies.readPluginStorageSnapshot())
                        observeStorage(Object.keys(result[key] as object))
                    } else {
                        result[key] = dependencies.snapshot(
                            fields.project(key, (compatibilityDatabase as unknown as Record<string, unknown>)[key]),
                        )
                    }
                }
                return track(result, dependencies.getPersistentRevision())
            }
            const rootKeys = [...new Set(requestedKeys.filter((key) => !RECORD_DATABASE_KEYS.has(key)))]
            const collectionKeys = rootKeys.filter(isRootCollection)
            await dependencies.flushPendingData('plugin-full-database-snapshot')
            await openStore()
            const { reader, settings } = await acquireDatabaseReader(rootKeys)
            return withPersistentRevisionLease(reader, async (reader) => {
                const root: Record<string, unknown> = collectionKeys.length
                    ? (await readRootSelection(reader, { fields: collectionKeys })).fields
                    : {}
                const result: Record<string, unknown> = {}
                for (const key of requestedKeys) {
                    if (key === 'characters') {
                        const characters: Database['characters'] = []
                        for await (const character of iteratePinnedCharacters(reader)) {
                            const { detail, keepsChats } = fields.character(character.detail)
                            if (!keepsChats) {
                                characters.push(dependencies.snapshot(detail as unknown as Database['characters'][number]))
                                continue
                            }
                            const chats: Database['characters'][number]['chats'] = []
                            for await (const conversation of iteratePinnedConversations(
                                reader,
                                character.summary.id,
                            )) {
                                chats.push(conversation.value)
                            }
                            characters.push(dependencies.snapshot({
                                ...detail,
                                chats,
                            } as Database['characters'][number]))
                        }
                        result[key] = characters
                        continue
                    }
                    if (key === 'botPresets') {
                        const catalog = await reader.queryPresets()
                        assertPinnedRevision(
                            reader.revision,
                            catalog.revision,
                            'Preset catalog',
                        )
                        const presets: Database['botPresets'] = []
                        for (const summary of catalog.items) {
                            const preset = await reader.readPreset(summary.id)
                            if (!preset) throw new Error(`Missing preset ${summary.id}`)
                            assertPinnedRevision(
                                reader.revision,
                                preset.revision,
                                `Preset ${summary.id}`,
                            )
                            presets.push(dependencies.snapshot(fields.item(key, preset.value)))
                        }
                        result[key] = presets
                        continue
                    }
                    if (key === 'pluginCustomStorage') {
                        const storage: Record<string, unknown> = {}
                        observeStorage([])
                        for await (const item of streamPinnedPluginValues(reader, dependencies.owner)) {
                            if (!fields.keepsEntry(key, item.key)) continue
                            observeStorage([item.key])
                            defineOwnEnumerableProperty(storage, item.key, dependencies.snapshot(item.value))
                        }
                        result[key] = storage
                        continue
                    }
                    result[key] = fields.project(key, settings.has(key) ? settings.get(key) : dependencies.snapshot(Object.hasOwn(root, key) ? root[key] : undefined))
                }
                return track(result, reader.revision, positionProofs.get(reader))
            })
        },

        setDatabaseLite(database, allowedKeys) {
            const prepareStorageWrite = storageObservation.captureWrite()
            const authority = dependencies.getStorageAuthorityEpoch()
            dependencies.assertPersistentMutationAllowed(authority)
            validatePluginDatabaseUpdate(database)
            const hasCharacters = hasCharacterUpdate(database)
            const target = hasCharacters && dependencies.getLiveRuntime ? dependencies.captureSelectedConversationTarget() : null
            if (hasCharacters) {
                if (!target || !getGenerationOutputPhase(target) || !allowedKeys.includes('characters')) throw new Error(SYNCHRONOUS_CHARACTER_SET_ERROR)
                validateCompleteCharacters(database.characters)
            }
            const submitted = snapshotWithProvenance(database)
            normalizeSubmittedPluginStorage(submitted, allowedKeys)
            const hold = holdProcessingWrite(target)
            const turn = takeSaveTurn(database.characters, 'database')
            const saved = saveBaseline(database, submitted, 'database', 'database', authority)
            const commit = (baseline: unknown) => {
                dependencies.assertPersistentMutationAllowed(authority)
                const intents = readBaselines.intent(submitted, 'database', 'database', baseline).filter(intent => intent.path[0] !== 'plugins')
                const changes = databaseUnitChanges(intents, submitted, allowedKeys)
                const check = storageWriteCheck(prepareStorageWrite, changes.units)
                if (hasCharacters) {
                    const validate = () => {
                        dependencies.assertPersistentMutationAllowed(authority)
                        readBaselines.assertOpen()
                        hold?.assertIntervalOwner()
                        check.validate()
                    }
                    return routeGeneratingWrite('plugin-setDatabaseLite', target, changes, validate, hold, true).then(async handled => {
                        if (!handled) throw new Error(SYNCHRONOUS_CHARACTER_SET_ERROR)
                        const rest = acceptRouted(saved, intents, target!, handled.rows)
                        if (changes.units.length) await dependencies.commitPersistentUnitIntent('plugin-setDatabaseLite', changes.units, [], [], undefined, { ...check, saveFailed: handled.saveFailed, validate })
                        saved.accept(rest)
                    })
                }
                return dependencies.commitPersistentUnitIntent('plugin-setDatabaseLite', changes.units, [], changes.wholeMessages, undefined, check)
                    .then(() => saved.accept(intents))
            }
            const start = () => {
                if (hasCharacters) {
                    return (async () => {
                        try {
                            const baseline = readBaselines.hasRead('database', 'database') ? {} : await captureDatabaseAdmission(submitted)
                            return await commit(baseline)
                        } finally {
                            hold?.release()
                        }
                    })()
                }
                if (Object.hasOwn(submitted, 'pluginCustomStorage') && !readBaselines.hasRead('database', 'database')) return captureDatabaseAdmission(submitted).then(commit)
                return commit(admissionDatabase(submitted))
            }
            // Without an earlier save the write is queued before this call returns.
            try { return (turn.ready ? turn.ready.then(start) : start()).finally(turn.finish) }
            catch (error) { turn.finish(); throw error }
        },

        async setDatabase(database, allowedKeys) {
            validatePluginDatabaseUpdate(database)
            const selected = hasCharacterUpdate(database) && dependencies.getLiveRuntime
                ? dependencies.captureSelectedConversationTarget() : null
            const hold = holdProcessingWrite(selected)
            const turn = takeSaveTurn(database.characters, 'database')
            try {
                const prepareStorageWrite = storageObservation.captureWrite()
                const authorityEpoch = dependencies.getStorageAuthorityEpoch()
                dependencies.assertPersistentMutationAllowed(authorityEpoch)
                if (hasCharacterUpdate(database)) validateCompleteCharacters(database.characters)
                allowedKeys = [...allowedKeys]
                const initialNavigationGeneration = dependencies.getNavigationGeneration()
                const detachedSubmission = snapshotWithProvenance(database)
                normalizeSubmittedPluginStorage(detachedSubmission, allowedKeys)
                if (turn.ready) await turn.ready
                const admission = readBaselines.hasRead('database', 'database') ? undefined : captureDatabaseAdmission(detachedSubmission)
                const intents = readBaselines.intent(detachedSubmission, 'database', 'database', admission ? await admission : {})
                readBaselines.assertOpen()
                if (hasCharacterUpdate(detachedSubmission)) {
                    validateCompleteCharacters(detachedSubmission.characters)
                }
                const changedKeys = new Set(intents.map(intent => String(intent.path[0])))
                const detachedUpdate = Object.fromEntries(Object.entries(detachedSubmission).filter(([key]) => changedKeys.has(key)))
                const isPluginRecordSet = (intent: (typeof intents)[number]) =>
                    intent.path[0] === 'plugins' && intent.path.length === 2 && intent.path[1] !== '$order' && intent.type === 'set'
                // Only records the plugin changed are requested: omissions, reordering and unchanged copies are ignored.
                const requestedPlugins = intents.filter(isPluginRecordSet).map(intent => intent.value as RisuPlugin)
                if (requestedPlugins.length) {
                    detachedUpdate.plugins = requestedPlugins
                    // The user is asked about them, and other saves do not wait for the answer.
                    turn.finish()
                } else delete detachedUpdate.plugins
                const scriptsBeforeConfirmation = new Map((dependencies.getCompatibilityDatabase().plugins ?? []).map(plugin => [plugin.name, plugin.script]))
                const preparedUpdate = dependencies.prepareAuthoritativeDatabaseUpdate
                    ? await dependencies.prepareAuthoritativeDatabaseUpdate(detachedUpdate)
                    : detachedUpdate
                dependencies.assertPersistentMutationAllowed(authorityEpoch)
                readBaselines.assertOpen()
                validatePluginDatabaseUpdate(preparedUpdate)
                if (dependencies.getNavigationGeneration() !== initialNavigationGeneration) {
                    throw new Error(STALE_DATABASE_SET_ERROR)
                }
                if (hasCharacterUpdate(preparedUpdate)) {
                    validateCompleteCharacters(preparedUpdate.characters)
                }
                const approved = new Map((preparedUpdate.plugins as RisuPlugin[] | undefined ?? []).map(plugin => [plugin.name, plugin]))
                const installedPlugins = () => dependencies.getCompatibilityDatabase().plugins ?? []
                // An approval applies only to the list it was asked about: an install while the name is
                // still free, a replacement while the installed script is still the one it replaces.
                const approvalHolds = (name: string, installed: readonly RisuPlugin[]) => {
                    const current = installed.find(plugin => plugin.name === name)
                    return scriptsBeforeConfirmation.has(name)
                        ? !!current && current.script === scriptsBeforeConfirmation.get(name)
                        : !current
                }
                const saved = saveBaseline(database, detachedSubmission, 'database', 'database', authorityEpoch)
                let unsaved = intents.filter(intent => intent.path[0] !== 'plugins')
                let routed: Awaited<ReturnType<typeof routeGeneratingWrite>> = false
                while (true) {
                    let acceptedIntents = intents
                    let acceptedNames: string[] = []
                    if (changedKeys.has('plugins')) {
                        const installed = installedPlugins()
                        acceptedNames = intents
                            .filter(intent => isPluginRecordSet(intent) && approved.has(String(intent.path[1])))
                            .map(intent => String(intent.path[1]))
                            .filter(name => approvalHolds(name, installed))
                        const accepted = intents.filter(intent => isPluginRecordSet(intent) && acceptedNames.includes(String(intent.path[1])))
                            .map(intent => ({ ...intent, value: approved.get(String(intent.path[1]))! }))
                        // Whole-list API submissions request installation or replacement, while addressed storage deletes remain independent.
                        acceptedIntents = [...intents.filter(intent => intent.path[0] !== 'plugins'), ...accepted]
                        const addedNames = new Set(acceptedNames.filter(name => !installed.some(plugin => plugin.name === name)))
                        if (addedNames.size) {
                            acceptedIntents.push({ path: ['plugins', '$order'], type: 'set', value: [...installed.map(plugin => plugin.name), ...[...approved.keys()].filter(name => addedNames.has(name))] })
                        }
                    }
                    const changes = databaseUnitChanges(acceptedIntents, preparedUpdate, allowedKeys)
                    const storageCheck = storageWriteCheck(prepareStorageWrite, changes.units)
                    if (hasCharacterUpdate(detachedSubmission) && !routed) {
                        routed = await routeGeneratingWrite('plugin-setDatabase', selected, changes, () => {
                            dependencies.assertPersistentMutationAllowed(authorityEpoch)
                            readBaselines.assertOpen()
                            storageCheck.validate()
                        }, hold)
                        if (routed) unsaved = acceptRouted(saved, unsaved, selected!, routed.rows)
                    } else if (routed && selected) {
                        changes.wholeMessages = changes.wholeMessages.filter(intent => intent.characterId !== selected.characterId || intent.conversationId !== selected.conversationId)
                        changes.units = changes.units.filter(unit => {
                            const [kind, owner, chat] = JSON.parse(unit.key)
                            return !(kind === 'conversation' && owner === selected.characterId && chat === selected.conversationId)
                        })
                    }
                    if (routed && !changes.units.length && !changes.wholeMessages.length) break
                    try {
                        await dependencies.commitPersistentUnitIntent('plugin-setDatabase', changes.units, [], changes.wholeMessages, undefined, {
                            saveFailed: routed ? routed.saveFailed : undefined,
                            // The write can wait behind other saves, so every attempt checks the approvals again.
                            validate: () => {
                                dependencies.assertPersistentMutationAllowed(authorityEpoch)
                                hold?.assertIntervalOwner()
                                if (dependencies.getLiveRuntime && !routed && hasCharacterUpdate(detachedSubmission) && selected && getGenerationOutputPhase(selected))
                                    throw new PluginOutputPhaseStarted()
                                const installed = installedPlugins()
                                if (!acceptedNames.every(name => approvalHolds(name, installed))) throw new PluginApprovalOvertakenError()
                                storageCheck.validate()
                            },
                            committed: storageCheck.committed,
                        })
                        break
                    } catch (error) {
                        // Nothing was written; commit again without the approvals the plugin list overtook.
                        if (!(error instanceof PluginApprovalOvertakenError || error instanceof PluginOutputPhaseStarted)) throw error
                    }
                }
                saved.accept(unsaved)
                dependencies.assertPersistentMutationAllowed(authorityEpoch)
            } finally {
                turn.finish()
                hold?.release()
            }
        },

        async patchDatabase(operations, options, context) {
            const runtime = dependencies.getLiveRuntime?.()
            if (!runtime) throw new Error('patchDatabase needs the persistent data runtime')
            const reason = 'plugin-patchDatabase'
            const authorityEpoch = dependencies.getStorageAuthorityEpoch()
            const target = patchAddressesCharacters(operations, true) ? dependencies.captureSelectedConversationTarget() : null
            const prepareStorageWrite = storageObservation.captureWrite()
            let hold = holdProcessingWrite(target)
            const publicWrite = captureGenerationPublicWrite(target)
            const turn = takeSaveTurn([], 'database', ...patchAddressesCharacters(operations) ? [EVERY_CHARACTER] : [])
            const assertCurrent = () => {
                throwIfFullObjectCallAborted(context.signal)
                dependencies.assertPersistentMutationAllowed(authorityEpoch)
                readBaselines.assertOpen()
                hold?.assertIntervalOwner()
            }
            /** Pending while a script holds an edit of the reply that a write to the conversation would discard. */
            const scriptWait = (phase: GenerationOutputPhase) => {
                const write = hold ?? phase.holdWrite()
                try { return write.scriptWait } finally { if (write !== hold) write.release() }
            }
            /**
             * The replies that were written during the call. What a list holds of one counts only when the reply was complete
             * at the call and did not change since, and when the plugin did not pass back what it read before.
             */
            const replies: { target: SelectedConversationTarget; phase: GenerationOutputPhase; messageId?: string; text?: string; read?: number }[] = []
            const noteReply = (target: SelectedConversationTarget | null, atCall = false) => {
                const phase = target && getGenerationOutputPhase(target)
                if (!phase || replies.some((reply) => reply.phase === phase)) return
                const { messageId } = phase
                replies.push({ target, phase, messageId, ...(atCall && phase.phase === 'processing' ? {
                    text: phase.text, read: readBaselines.readMessageDigest(target.characterId, target.conversationId, messageId),
                } : {}) })
            }
            noteReply(target, true)
            const listBesideReplies = ({ characterId, conversationId, messages }: PluginWholeMessageIntent, now: Message[]): ListBesideReplies => {
                const kept = new Set<number>(), current = new Map<string, { row: Message; read?: number; newer: boolean }>()
                for (const { target, phase, messageId, text, read } of replies) {
                    if (target.characterId !== characterId || target.conversationId !== conversationId || !phase.messageId) continue
                    const index = now.findIndex(({ chatId }) => chatId === phase.messageId), row = now[index]
                    if (!row) continue
                    kept.add(index)
                    const newer = row.data !== text || messageId !== phase.messageId
                    for (const id of [phase.messageId, messageId]) if (id) current.set(id, { row, read, newer })
                }
                return {
                    messages: current.size ? messages.map((message) => {
                        const reply = current.get(message.chatId!)
                        return reply && (reply.newer || pluginMessageDigest(message) === reply.read) ? reply.row : message
                    }) : messages,
                    replies: kept,
                }
            }
            /** Also after a response ended, a list replaces the messages around its reply. */
            const rangesBesideReplies = (intent: PluginWholeMessageIntent, now: Message[]): ConversationMutation[] | null => {
                const { characterId, conversationId } = intent, list = listBesideReplies(intent, now)
                return list.replies.size ? planGenerationSetterRanges(undefined, list.messages, now, list.replies).ranges.map(({ start, before, messages }) => (
                    { type: 'replace-range', characterId, conversationId, start, deleteCount: before.length, messages })) : null
            }
            let committed = false
            try {
                if (turn.ready) await turn.ready
                for (;;) {
                    assertCurrent()
                    // It belongs to a response that ended while this patch waited.
                    if (hold && getGenerationOutputPhase(target!) !== hold.phase) {
                        hold.release()
                        hold = null
                    }
                    let storage: PluginStorageWriteCheck | undefined
                    let again = false
                    let wait: Promise<void> | null = null
                    /** The selected conversation, once the patch is known to write to it. */
                    let written: SelectedConversationTarget | null = null
                    /** What the patch writes to the conversation of a response. The page holds that, so it is not part of the commit. */
                    let live: { target: SelectedConversationTarget; changes: Changes; position: ReturnType<PluginDatabasePatchPlan['positionOf']>; planned: Chat } | undefined
                    let liveWrite: ReturnType<typeof createGeneratingWrite> | undefined
                    let liveWritten = false
                    const repeat = (now: Chat, replyIndex?: number) => {
                        const [whole] = live!.changes.wholeMessages
                        return { ...repeatConversationPatch(operations, live!.position, live!.planned, now, dependencies.snapshot, replyIndex),
                            list: whole && listBesideReplies(whole, now.message) }
                    }
                    try {
                        // The tests and the writes meet the same revision, after every earlier save.
                        await runtime.commitPreparedUnitIntent(reason, async (pinned) => {
                            // Another save can make the queue prepare again, when the tests would meet what is written.
                            if (liveWritten) return null
                            assertCurrent()
                            written = null
                            live = undefined
                            liveWrite?.release()
                            liveWrite = undefined
                            const reader = readingShownDefaults(pinned)
                            const selected = dependencies.captureSelectedConversationTarget()
                            const admission = patchAddressesCharacters(operations) ? captureLiveAdmission() : null
                            const elsewhere = await runtime.readSettingsChangedElsewhere(pinned, patchedSettings(operations, options.allowedKeys))
                            const page = dependencies.getCompatibilityDatabase() as unknown as Record<string, unknown>
                            const plan = await planPluginDatabasePatch({
                                reader,
                                owner: dependencies.owner,
                                options,
                                readCompleteCharacter: (id) => readPinnedCompleteCharacter(reader, id, admission),
                                readLiveConversation: (characterId, conversationId) => admission?.target.characterId === characterId &&
                                    admission.target.conversationId === conversationId ? admission.chat : null,
                                async readStorage(key) {
                                    const values: Record<string, unknown> = {}
                                    if (key === undefined) {
                                        for await (const item of streamPinnedPluginValues(reader, dependencies.owner)) defineOwnEnumerableProperty(values, item.key, item.value)
                                    } else {
                                        const found = await reader.readPluginStorage(dependencies.owner, key)
                                        if (found) defineOwnEnumerableProperty(values, key, found.value)
                                    }
                                    return values
                                },
                                readSetting: (key) => dependencies.snapshot((Object.hasOwn(elsewhere, key) ? elsewhere : page)[key]),
                                snapshot: dependencies.snapshot,
                                validateCharacters: validateCompleteCharacters,
                            }, operations)
                            // The page still shows a chat that only opening created, so the page has to store it first.
                            again = storeWrittenFirstChats(plan.units, plan.wholeMessages)
                            if (again) return null
                            const fitted = await fitWriteToStore(pinned, plan.units, plan.wholeMessages)
                            const inSelected = (characterId: string, conversationId: string) =>
                                selected?.characterId === characterId && selected.conversationId === conversationId
                            const isSelectedUnit = ({ key }: PluginUnitMutation) => {
                                const [kind, characterId, conversationId] = JSON.parse(key) as string[]
                                return kind === 'conversation' && inSelected(characterId, conversationId)
                            }
                            const changes: Changes = {
                                units: fitted.units.filter(isSelectedUnit),
                                wholeMessages: fitted.messages.filter((intent) => inSelected(intent.characterId, intent.conversationId)),
                            }
                            storage = storageWriteCheck(prepareStorageWrite, fitted.units)
                            let { units, messages } = fitted
                            if (changes.units.length || changes.wholeMessages.length) {
                                if (admission) {
                                    const position = plan.positionOf(admission.target.characterId, admission.target.conversationId)
                                    noteReply(admission.target)
                                    const planned = await admission.chat
                                    live = { target: admission.target, changes, position, planned }
                                    units = units.filter((unit) => !changes.units.includes(unit))
                                    messages = messages.filter((intent) => !changes.wholeMessages.includes(intent))
                                    if (!units.length && !messages.length) {
                                        // The write follows the tests in the same turn of the save queue.
                                        liveWrite = createGeneratingWrite(runtime, admission.target, changes, assertCurrent, hold, false, (now, phase) =>
                                            !patchTestsAreOutdated(operations, position, planned, now) && repeat(now, phase.messageIndex))
                                        const result = await liveWrite.attempt()
                                        liveWritten = result === true
                                        again = !liveWritten
                                        if (typeof result === 'object' && 'wait' in result) wait = result.wait
                                        return null
                                    }
                                } else {
                                    written = selected
                                    publicWrite?.prepare(selected!)
                                }
                            }
                            const conversations: ConversationMutation[] = []
                            for (const intent of messages) {
                                const { characterId, conversationId } = intent
                                const stored = !plan.writesRows(intent) && replies.some(({ target }) => target.characterId === characterId && target.conversationId === conversationId)
                                    ? await reader.readConversation(characterId, conversationId) : null
                                conversations.push(...stored && rangesBesideReplies(intent, stored.value.message) || plan.messageRanges(intent))
                            }
                            return { unitMutations: units, conversations }
                        }, undefined, undefined, {
                            projectionObserver: publicWrite ?? undefined,
                            check: {
                                validate() {
                                    assertCurrent()
                                    if (written && getGenerationOutputPhase(written)) throw new PluginOutputPhaseStarted()
                                    if (live) {
                                        const phase = getGenerationOutputPhase(live.target)
                                        wait = phase && scriptWait(phase)
                                        if (!phase || wait) throw new PluginOutputPhaseStarted()
                                    }
                                    storage?.validate()
                                },
                                committed() {
                                    storage?.committed()
                                    committed = true
                                },
                                saveFailed: hold ? (error) => hold.failIntervalSave(error) : undefined,
                            },
                        })
                        if (again) {
                            await wait
                            continue
                        }
                        if (liveWrite) {
                            await runtime.withLiveConversationWrite(reason, async () => {}, liveWrite.saveFailed)
                            return
                        }
                    } catch (error) {
                        if (!(error instanceof PluginOutputPhaseStarted)) throw error
                        await wait
                        continue
                    } finally {
                        liveWrite?.release()
                    }
                    if (!live) return
                    // The other writes are stored, so what is left no longer depends on the tests or on the call.
                    const { target: generating, changes } = live
                    const assertLibrary = () => dependencies.assertPersistentMutationAllowed(authorityEpoch)
                    for (;;) {
                        const phase = getGenerationOutputPhase(generating)
                        const selected = dependencies.captureSelectedConversationTarget()
                        const current = selected?.characterId === generating.characterId && selected.conversationId === generating.conversationId ? selected : generating
                        try {
                            if (phase && await routeGeneratingWrite(reason, current, changes, assertLibrary, hold?.phase === phase ? hold : null, false,
                                (now, { messageIndex }) => repeat(now, messageIndex))) return
                            // The response ended. Its conversation is now stored like any other.
                            await runtime.commitPreparedUnitIntent(reason, async (pinned) => {
                                const found = await readingShownDefaults(pinned).readConversation(generating.characterId, generating.conversationId)
                                if (!found) return null
                                const { rows, fields } = repeat(found.value)
                                const place = { type: 'replace-range' as const, characterId: generating.characterId, conversationId: generating.conversationId }
                                return {
                                    unitMutations: changes.units.map((unit) => {
                                        const field = (JSON.parse(unit.key) as string[])[3]
                                        return unit.type === 'set' && fields.has(field) ? { ...unit, value: fields.get(field) } : unit
                                    }),
                                    conversations: rows ? [...rows].map(([start, message]) => ({ ...place, start, deleteCount: 1, messages: [message] }))
                                        : changes.wholeMessages.flatMap((intent) => rangesBesideReplies(intent, found.value.message) ??
                                            [{ ...place, start: 0, deleteCount: found.value.message.length, messages: intent.messages }]),
                                }
                            }, undefined, undefined, {
                                check: {
                                    validate() {
                                        assertLibrary()
                                        if (getGenerationOutputPhase(generating)) throw new PluginOutputPhaseStarted()
                                    },
                                    committed() {},
                                },
                            })
                            return
                        } catch (error) {
                            // The response ended, or another one started.
                            if (!(error instanceof PluginOutputPhaseStarted || error instanceof ConversationSessionInactiveError)) throw error
                        }
                    }
                }
            } finally {
                turn.finish()
                hold?.release()
                await publicWrite?.finish(committed)
            }
        },
    }
}

export function createProductionPluginDatabaseAccess(
    dependencies: Omit<PluginDatabaseAccessDependencies, 'store'>,
): PluginDatabaseAccess {
    return createPluginDatabaseAccess({
        ...dependencies,
        store: getPersistentDataStore(),
    })
}

function withoutMessages(chat: Chat): Chat {
    const { message: _message, ...metadata } = chat
    return metadata as Chat
}

async function readListenerMessages(
    reader: PersistentConversationWindowReader, revision: number, count: number,
    input: PluginChatOutputProjectionInput,
): Promise<Chat['message']> {
    const messages: Chat['message'] = []
    for (let startIndex = 0; startIndex < count; startIndex += PLUGIN_MESSAGE_QUERY_MAX_LIMIT) {
        const limit = Math.min(PLUGIN_MESSAGE_QUERY_MAX_LIMIT, count - startIndex)
        const page = await reader.readConversationWindow({
            characterId: input.characterId, conversationId: input.conversationId, startIndex, limit,
        })
        if (!page) throw new Error(`Missing listener conversation ${input.conversationId}`)
        assertPinnedRevision(revision, page.revision, 'Listener messages')
        if (page.value.startIndex !== startIndex || page.value.messages.length !== limit) {
            throw new Error('Incomplete listener message page')
        }
        for (const message of page.value.messages) messages.push(message)
    }
    return messages
}

export function createProductionPluginChatOutputProjector(
    snapshot: <T>(value: T) => T,
    captureOwner?: (input: PluginChatOutputProjectionInput) => {
        chat: Chat
        messageIndex: number
        source?: ConversationViewportSource
        adoptRevision(revision: number): Promise<void>
    } | null,
): PluginChatOutputProjector {
    let openPromise: Promise<void> | undefined
    return async (input) => {
        const persistentStore = getPersistentDataStore()
        await (openPromise ??= persistentStore.open().finally(() => {
            openPromise = undefined
        }))
        let lease: PersistentRevisionLease
        let effective: PersistentConversationWindowReader | undefined
        let count = 0
        let chat: Chat
        let messageIndex: number | undefined
        for (;;) {
            const owner = captureOwner?.(input)
            if (owner && owner.messageIndex < 0) throw new Error('Listener output is no longer owned')
            messageIndex = owner?.messageIndex
            const view = owner?.source?.snapshot()
            // Snapshot the row overlay and the reply's index in the same turn as its metadata.
            effective = owner?.source?.captureProjectedReader?.({ readConversationWindow: query => lease.readConversationWindow(query) })
            count = view?.totalMessages ?? 0
            chat = snapshot(effective ? { ...owner.chat, message: [] } : owner?.chat ?? input.liveConversation)
            if (!effective) {
                lease = await acquireCurrentRevisionWithRetry(
                    revision => persistentStore.acquireRevision(revision), () => readCurrentRevision(persistentStore))
                break
            }
            try {
                lease = await persistentStore.acquireRevision(view.storeRevision)
                break
            } catch (error) {
                if (!(error instanceof RevisionConflictError)) throw error
                await owner.adoptRevision(error.actualRevision)
            }
        }
        return withPersistentRevisionLease(readingShownDefaults(lease), async (reader) => {
            const detail = await reader.readCharacter(input.characterId)
            if (!detail) throw new Error(`Missing listener character ${input.characterId}`)
            assertPinnedRevision(reader.revision, detail.revision, 'Listener character')

            // Store reads are already detached values; only live state is copied.
            if (effective) {
                chat.message = await readListenerMessages(effective, reader.revision, count, input)
            } else if (messageIndex === undefined && input.windowStart > 0) {
                chat.message = (await readListenerMessages(reader, reader.revision, input.windowStart, input)).concat(chat.message)
            }
            const { chats: liveChats, ...liveFields } = input.liveCharacter
            const hydrated = new Map(
                liveChats
                    .filter((candidate) => !isConversationSummaryStub(candidate) && !isMetadataOnlySelectedConversation(candidate) &&
                        candidate.id && candidate.id !== input.conversationId)
                    .map((candidate) => [candidate.id!, candidate]),
            )
            const full = input.history === 'full'
            const chats: Chat[] = []
            let foundCurrent = false
            let cursor: string | undefined
            do {
                const page = await reader.queryConversations({ characterId: input.characterId, order: 'configured', limit: 100, cursor })
                assertPinnedRevision(reader.revision, page.revision, 'Listener conversations')
                for (const summary of page.items) {
                    if (summary.id === input.conversationId) {
                        foundCurrent = true
                        // A separate copy, so the event's `chat` never aliases `char.chats`.
                        chats.push(snapshot(full ? chat : withoutMessages(chat)))
                        continue
                    }
                    const live = hydrated.get(summary.id)
                    if (live) {
                        chats.push(full ? snapshot(live) : snapshot(withoutMessages(live)))
                    } else if (full) {
                        const conversation = await reader.readConversation(input.characterId, summary.id)
                        if (!conversation) throw new Error(`Missing listener conversation ${summary.id}`)
                        assertPinnedRevision(reader.revision, conversation.revision, 'Listener conversation')
                        chats.push(conversation.value as Chat)
                    } else {
                        const metadata = await reader.readConversationMetadata(input.characterId, summary.id)
                        if (!metadata) throw new Error(`Missing listener conversation ${summary.id}`)
                        assertPinnedRevision(reader.revision, metadata.revision, 'Listener conversation')
                        chats.push(metadata.value.conversation as Chat)
                    }
                }
                cursor = page.nextCursor
            } while (cursor !== undefined)
            if (!foundCurrent) throw new Error(`Missing listener conversation ${input.conversationId}`)
            const char = {
                ...detail.value,
                ...snapshot(liveFields),
                chats,
            } as PluginCompleteCharacter
            return messageIndex === undefined ? { char, chat } : { char, chat, messageIndex }
        })
    }
}
