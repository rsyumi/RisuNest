import { getGenerationOutputPhase, recheckGenerationOutputOwners } from '../process/generationOutputPhase'
import { advancePluginStorageRemoteChanges, fenceUnknownPluginStorageDrain } from '../plugins/pluginStorageProtection'
import type { PluginStorageWriteCheck } from '../plugins/pluginStorageProtection'
import { canonicalClone, canonicalValuesEqual } from './saveCoordinatorHelpers'
import {claimCommittedWorkingSetRecovery, continueCommittedWorkingSetRefresh, hasRetryableCommittedWorkingSetContinuation, rebaseCommittedWorkingSetContinuation, registerCommittedWorkingSetContinuation} from './committedWorkingSetContinuation'
import { captureEntryValue, captureRootEntries, changedRootKeys, derivedBaselineValue, rootDraftMutations, sameEntryValue, type RootEntries } from './entryBaselines'
import { generatingConversations } from './generatingConversationRegistry'
import { captureLwwWorkingSetBaseline, applyLwwWorkingSetUnits } from './lwwWorkingSetApply'
import { protectedPresetGroups } from './effectiveIdentityState'
import { translatePersistentRootUnitIntents, type SelectionElsewhere } from './persistentIdentityHooks'
import type { LwwStageReceive, LwwApplyResult, PersistentUnitMutation, ConversationMutation, WholeMessageIntent, GeneratingConversation } from './persistentDataStore'
import { isTauri } from '../platform'
import type { PersistenceCanonicalCapture } from './reactivePersistenceCapture.svelte'
import type { Chat, Database, Message, botPreset, character } from './database.svelte'
import {
    ActiveWorkingSet,
    type ActiveConversationViewportSourceListener,
    type CharacterActivationOptions,
    type ConversationPublicationOptions,
    type CompleteConversationLease,
    type SelectedConversationTarget,
    type WindowedChatListEditResult,
    type WindowedConversationMutationController,
} from './activeWorkingSet.svelte'
import type { ActiveConversationSession } from './activeConversationSession'
import type { ConversationViewportSource } from '../conversationViewportSource'
import type {
    CharacterDetail,
    DataRevision,
    PersistentDataStore,
    PersistentRevisionLease,
    PersistentRoot,
    PersistentConversationMetadata,
    PluginStorageMutation,
} from './persistentDataStore'
import { readCurrentRevision, RevisionConflictError } from './persistentDataStore'
import { readRootSelection, type ScopedRevisionReader } from './storeSelectors'
import type { PresetBodyScope } from './presetMutationScope'
import {
    SaveCoordinator,
    PersistentMutationFencedError,
    type CharacterAdditionRequest,
    type OfficialRevisionPublisher,
    type PersistentPresetMutation,
    type PersistentPresetMutationResult,
    type PersistentCharacterDetailMutation,
    type PersistentCharacterDetailOptions,
    type PersistentCharacterMutationResult,
    type PersistentDatabaseMaterializationOptions,
    type PersistentDatabaseSnapshot,
    type PersistentMutationToken,
    type PersistentSelectedConversation,
    type PersistentCompleteCharacterMutation,
    type PersistentCompleteCharacterUpsert,
    type PersistentCompleteCharacterUpsertOptions,
    type PersistentConversationReplacementResult,
    type PersistentReplacementOptions,
    type PersistentScopedReplacementOptions,
    type PreparedUnitIntent,
    type PreparedUnitPublicationLifecycle,
    type SaveCoordinatorClock,
    type SaveCoordinatorDependencies,
    type WindowedConversationPersistenceAuthority,
} from './saveCoordinator'
import {
    type WorkingSetResidencyRegistry,
    workingSetResidency,
} from './workingSetResidency'
import {
    createCatalogCharacterStub,
    getCatalogCharacterMetadata,
    hasIncompletePersistentWorkingSet,
    isArchivedCharacter,
    isCatalogCharacterStub,
    isWorkingSetCharacterStub,
    isCatalogPresetWorkingSet,
    lacksResidentPresetBody,
    patchWorkingSetCharacterDetail,
    projectPinnedScalableWorkingSet,
    projectScalableWorkingSetAtRevision,
} from './workingSetCatalog'
import {
    applyTargetedWorkingSetInvalidation,
    isProjectedWorkingSet,
    readWorkingSetChangeWindow,
} from './targetedWorkingSetInvalidation'
import {
    assertPinnedRevision,
    releasePersistentRevisionLease,
} from './persistentRecordIterator'
import {
    createConversationSummaryStubFromChat,
    isConversationSummaryStub,
    reconcileConversationSummaries,
} from './conversationResidency'
import { createMetadataOnlySelectedConversation, isMetadataOnlySelectedConversation } from './selectedConversationLifecycle'
import { conversationPatchKeys, unitKeysChangeDisplayedData } from './displayedDataChanges'

type CompleteCharacter = character
type RootDatabase = PersistentRoot
type UnitProjectionBaseline = Omit<ReturnType<typeof captureLwwWorkingSetBaseline>, 'characters'>

export type CommittedApplyOutcome = Readonly<{
    kind: 'committed'
    revision: DataRevision
    projection: 'applied' | 'refresh-required'
}>

export type ReplacementChangeSet = Readonly<{
    root: boolean
    presets: boolean
    pluginStorage: boolean
    characterIds: readonly string[]
    conversations: readonly Readonly<{ characterId: string; conversationId: string }>[]
    wholeLibrary: boolean
}>

export function capturePersistentRoot(database: Database): RootDatabase {
    const {
        characters: _characters,
        botPresets: _botPresets,
        pluginCustomStorage: _pluginCustomStorage,
        pluginStorageMeta: _pluginStorageMeta,
        ...root
    } = database
    if (isTauri) delete root.account
    const presetId = database.botPresets?.[database.botPresetsId]?.['id']
    const personaId = database.personas?.[database.selectedPersona]?.id
    const appearancePresetId = database.appearancePresets?.[database.appearancePresetId]?.id
    return {
        ...root,
        botPresetsId: typeof presetId === 'string' ? presetId : root.botPresetsId,
        selectedPersona: typeof personaId === 'string' ? personaId : root.selectedPersona,
        appearancePresetId: typeof appearancePresetId === 'string' ? appearancePresetId : root.appearancePresetId,
    }
}

export function capturePersistentPluginStorage(
    database: Database,
): Database['pluginCustomStorage'] | null {
    if (isCatalogPresetWorkingSet(database.botPresets)) return null
    return Object.prototype.hasOwnProperty.call(database, 'pluginCustomStorage')
        ? database.pluginCustomStorage ?? {}
        : null
}

export function capturePersistentPresets(database: Database): botPreset[] | null {
    const presets = database.botPresets ?? []
    if (isCatalogPresetWorkingSet(presets)) return null
    return presets
}

export function publishPersistentConversationReplacementToWorkingSet(
    database: Database,
    result: PersistentConversationReplacementResult,
): void {
    const character = database.characters.find(
        (candidate) => candidate.chaId === result.characterId,
    )
    if (!character || isWorkingSetCharacterStub(character)) return
    const index = character.chats.findIndex(
        (candidate) => candidate.id === result.conversationId,
    )
    if (index < 0) return
    // A metadata-only selected-conversation shell is owned by the windowed
    // authority; swapping it for a full clone would defeat eviction and
    // desynchronize the windowed baseline. Rehydration picks up the durable
    // replacement instead.
    if (isMetadataOnlySelectedConversation(character.chats[index])) return
    character.chats[index] = isConversationSummaryStub(character.chats[index])
        ? createConversationSummaryStubFromChat(
            result.characterId,
            result.conversation,
            index,
        )
        : structuredClone(result.conversation)
}

export function captureSelectedPersistentCharacter(
    database: Database,
    selectedIndex: number,
): CompleteCharacter | null {
    return database.characters[selectedIndex] ?? null
}

export function restoreStableWorkingSetSelection(
    database: Database,
    characterId: string | null,
    conversationId: string | null,
    selectCharacterIndex: (index: number) => void,
): void {
    if (!characterId) {
        selectCharacterIndex(-1)
        return
    }
    const characterIndex = database.characters.findIndex(
        (candidate) => candidate.chaId === characterId && !isArchivedCharacter(candidate),
    )
    if (characterIndex < 0) {
        selectCharacterIndex(-1)
        return
    }
    const character = database.characters[characterIndex]
    if (conversationId) {
        const conversationIndex = character.chats.findIndex(
            (candidate) => candidate.id === conversationId,
        )
        if (conversationIndex >= 0) character.chatPage = conversationIndex
    }
    selectCharacterIndex(characterIndex)
}

export function captureResidentPersistentCharacter(
    database: Database,
    id: string,
    residency: WorkingSetResidencyRegistry = workingSetResidency,
): CompleteCharacter | null {
    if (residency.isCharacterReleased(id)) return null
    const character = database.characters.find((candidate) => candidate.chaId === id) ?? null
    if (character && isWorkingSetCharacterStub(character)) return null
    return character
}

export function publishPersistentCharacterMutationToWorkingSet(
    database: Database,
    state: PersistentCharacterMutationResult,
    residency: WorkingSetResidencyRegistry,
    selectedIndex: number,
    selectCharacterIndex: (index: number) => void,
): void {
    const fields = database as unknown as Record<string, unknown>
    for (const mutation of state.rootMutations) {
        if (mutation.type === 'delete') delete fields[mutation.key]
        else if (!canonicalValuesEqual(fields[mutation.key], mutation.value)) fields[mutation.key] = canonicalClone(mutation.value)
    }
    const index = database.characters.findIndex(
        (candidate) => candidate.chaId === state.characterId,
    )
    if (state.kind === 'delete') {

        if (index >= 0) database.characters.splice(index, 1)
        residency.forgetCharacter(state.characterId)
        if (selectedIndex === index) selectCharacterIndex(-1)
        else if (index >= 0 && selectedIndex > index) selectCharacterIndex(selectedIndex - 1)
        return
    }
    if (!state.character) return
    if (state.kind === 'detail') {
        if (index >= 0) patchWorkingSetCharacterDetail(database.characters[index], state.character)
        return
    }

    const complete = state.character as CompleteCharacter
    const keepBounded = residency.allowsEviction && (
        state.kind === 'add' ||
        index < 0 ||
        isCatalogCharacterStub(database.characters[index]) ||
        residency.isCharacterReleased(state.characterId)
    )
    if (keepBounded) {
        const configuredIndex = index >= 0
            ? getCatalogCharacterMetadata(database.characters[index])?.configuredIndex ?? index
            : database.characters.length
        const stub = createCatalogCharacterStub({
            id: complete.chaId,
            name: complete.name,
            image: complete.image,
            configuredIndex,
            recentAt: complete.lastInteraction ?? 0,
            trashed: complete.trashTime !== undefined,
            conversationCount: complete.chats.length,
            type: complete.type,
            creatorNotes: complete.creatorNotes,
            trashTime: complete.trashTime,
        })
        if (index < 0) database.characters.push(stub)
        else database.characters[index] = stub
        residency.markCharacterReleased(state.characterId)
        return
    }
    if (index < 0) database.characters.push(complete)
    else database.characters[index] = complete
    residency.markCharacterHydrated(state.characterId)
}

export interface PersistentDataRuntimeStateAdapter {
    captureCharacters?(): readonly CompleteCharacter[]
    captureCharacterIndex?(): ReadonlyMap<string, CompleteCharacter>
    beforeCapture?(): void
    afterRemoteApply?(): void
    ensureDefaultPersona?(): boolean
    /** Received root fields take the normalized value a load gives them. */
    fillRootFieldDefaults?(fields: readonly string[]): void
    /** Root fields whose working-set value changed when stored units were projected into it. */
    afterRemoteRootChange?(fields: ReadonlySet<string>): void
    /** A received plugin record changed which plugins run or how they are loaded. */
    afterRemotePluginChange?(): void
    /** The working set now holds stored values that rendered messages of the selected conversation can show. */
    afterDisplayedDataChange?(): void
    canonicalCapture?: PersistenceCanonicalCapture
    captureRoot(): RootDatabase
    capturePluginStorage?(): Database['pluginCustomStorage'] | null
    publishPluginStorageWorkingSet?(storage: Database['pluginCustomStorage']): void
    publishPluginStorageMutations?(
        mutations: readonly PluginStorageMutation[],
        keys: readonly string[],
    ): void
    capturePresetRecords?(): readonly botPreset[]
    capturePresets?(): botPreset[] | null
    captureSelectedCharacter(): CompleteCharacter | null
    captureCharacter(id: string): CompleteCharacter | null
    getSelectedCharacterId(): string | null | undefined
    getSelectedConversationId?(): string | null | undefined
    replaceDatabase(
        database: Database,
        activeCharacterIds?: ReadonlySet<string>,
        forceScalableProjection?: boolean,
    ): void
    publishPresetWorkingSet?(state: PersistentPresetMutationResult): void
    publishCharacterMutation?(state: PersistentCharacterMutationResult): void
    publishConversationReplacement?(result: PersistentConversationReplacementResult): void
    installCompleteDatabase?(database: Database): void
    restoreSelection?(characterId: string | null, conversationId: string | null): void
    publishCharacter(character: CompleteCharacter): void
    publishConversation(
        characterId: string,
        conversation: Chat,
        nextCharacter?: CompleteCharacter,
        options?: ConversationPublicationOptions,
    ): void
    captureActivationRollback?(characterIds: readonly string[]): () => void
    shouldHydrateFullCharacter?(): boolean
    canReleaseConversation?(
        character: CompleteCharacter,
        conversationId: string,
        nextConversationId: string,
    ): boolean
    canUseWindowedSelectedConversation?(): boolean
    isConversationOperationActive?(): boolean
    subscribeConversationOperationActive?(listener: (active: boolean) => void): () => void
    /** The working set a targeted pass patches in place of a full reprojection. */
    captureWorkingSetDatabase?(): Database | null
    /** Host caches outside the working set that a remote change invalidates. */
    onPluginStorageChanged?(owner: string, key: string): void
    onPluginDeviceStorageChanged?(owner: string): void
    getGeneratingConversations?(): readonly GeneratingConversation[]
    conversationViewportRowBudget?: number
    canActivateWorkingSet?(): boolean
    canDeactivateWorkingSet?(): boolean
    canDeactivateCharacter?(id: string): boolean
    releaseInactiveCharacter?(id: string): void
}

export interface PersistentDataRuntimeDependencies {
    store: PersistentDataStore
    state: PersistentDataRuntimeStateAdapter
    officialPublisher?: OfficialRevisionPublisher | null
    getOfficialPublisher?(): OfficialRevisionPublisher | null
    clock?: SaveCoordinatorClock
    now?(): number
    onLocalRevision?(revision: DataRevision): void
    onFlushPromise?(promise: Promise<void> | null): void
    onBackgroundError?(error: unknown): void
    onLocalSaveFailure?(error: unknown | null): void
    onWorkingSetRefreshRequired?(revision: DataRevision | null): void
    onDestructiveReplacementFenceChanged?(active: boolean): void
    /** Detaches the input synchronously before any asynchronous preparation. */
    prepareDatabase(database: Database): Promise<Database>
    /** Gives a stored root read by a refresh the same preparation boot applies. */
    prepareRoot?(root: PersistentRoot): Promise<PersistentRoot>
    deletedCharacterAssets?: SaveCoordinatorDependencies['deletedCharacterAssets']
    forgetStrongBans?: SaveCoordinatorDependencies['forgetStrongBans']
    diagnostics?: SaveCoordinatorDependencies['diagnostics']
}

export interface PersistentActivatedLibraryGuard {
    complete(): void
    abortUnchanged(): Promise<void>
}

export interface ActivatedLibraryRecoveryLifecycle {
    beforeRefresh(): Promise<number | void>
    afterRefresh(): Promise<void>
}

export interface PersistentUnitIntentProjectionReceipt {
    readonly revision: DataRevision
    readonly authorityEpoch: number
    readonly target: SelectedConversationTarget | null
    readonly session: ActiveConversationSession | null
    readonly sessionVersion: number | null
    readonly generationInvalidationVersion: number | null
}

export interface PersistentUnitIntentProjectionObserver {
    beforeProjection(): void
    afterProjection(receipt: PersistentUnitIntentProjectionReceipt): void
}

export interface PersistentDataRuntime {
    adoptObservedRevision(revision: DataRevision): Promise<void>
    withLiveConversationWrite<T>(reason: string, operation: () => Promise<T>, saveFailed?: (error: unknown) => void): Promise<T>
    withPausedPersistentWrites<T>(reason: string, operation: (token: PersistentMutationToken) => Promise<T>): Promise<T>
    beginActivatedLibraryGuard(token: PersistentMutationToken): PersistentActivatedLibraryGuard
    setActivatedLibraryRecoveryLifecycle(token: PersistentMutationToken, lifecycle: ActivatedLibraryRecoveryLifecycle): void
    refreshActivatedLibraryUnderPause(token: PersistentMutationToken): Promise<CommittedApplyOutcome>
    applyLwwReceive(request: LwwStageReceive): Promise<LwwApplyResult>
    drainLwwDeferred(expectedAuthorityEpoch?: number): Promise<void>
    commitPersistentUnitIntent(reason: string, mutations: readonly PersistentUnitMutation[], conversations?: readonly ConversationMutation[], wholeMessages?: readonly WholeMessageIntent[], projectionObserver?: PersistentUnitIntentProjectionObserver, check?: PluginStorageWriteCheck): Promise<void>
    /** Prepares at the revision the commit expects, through a reader pinned there; `null` commits nothing. */
    commitPreparedUnitIntent(reason: string, prepare: (reader: ScopedRevisionReader) => Promise<PreparedUnitIntent | null>, applyToLive?: (revision: DataRevision) => Promise<void>, lifecycle?: PreparedUnitPublicationLifecycle, write?: { projectionObserver?: PersistentUnitIntentProjectionObserver; check?: PluginStorageWriteCheck }): Promise<DataRevision | null>
    /** Those of the root fields that another writer stored and the page does not hold, with the values the page would show. */
    readSettingsChangedElsewhere(reader: ScopedRevisionReader, fields: readonly string[]): Promise<Record<string, unknown>>

    readonly store: PersistentDataStore
    readonly revision: DataRevision
    getStorageAuthorityEpoch(): number
    assertPersistentMutationAllowed(expectedAuthorityEpoch?: number): void
    markCommittedWorkingSetRefreshRequired(revision: DataRevision, error: unknown): void
    readonly pendingWorkingSetRefreshRevision: DataRevision | null
    initializeActiveWorkingSet(database: Database): Promise<void>
    expirePersistentTrash(now?: number): Promise<number>
    refreshActiveWorkingSetFromStore(revision: DataRevision): Promise<CommittedApplyOutcome>
    retryCommittedWorkingSetRefresh(): Promise<CommittedApplyOutcome | null>
    runStorageOnlyMutation(
        operation: (expectedRevision: DataRevision) => Promise<DataRevision>,
    ): Promise<void>
    markPersistentDataDirty(estimatedBytes: number): void
    flushPendingData(reason: string): Promise<void>
    flushPendingDataLocally(reason: string): Promise<void>
    /** A local flush at a generation checkpoint; false when a storage failure took the background save path. */
    flushPendingDataLocallyForCheckpoint(reason: string, untilSettled?: boolean): Promise<boolean>
    /** Whether complete conversations are saved against immutable captured values. */
    capturesImmutableCharacters(): boolean
    /** Unacknowledged conversation mutation events and the age of the oldest, for diagnostics. */
    pendingConversationMutationDiagnostics(): { pendingEvents: number; unacknowledgedMs?: number }
    acknowledgeGenerationCompletion(expectedAuthorityEpoch?: number): Promise<void>
    commitCharacterAddition(
        request: CharacterAdditionRequest,
        reason: string,
    ): Promise<void>
    activateCharacter(
        id: string,
        options?: CharacterActivationOptions,
    ): Promise<boolean>
    activateConversation(id: string): Promise<boolean>
    getActiveConversationSession(): ActiveConversationSession | null
    getSelectedConversationMode(): 'complete' | 'windowed' | null
    getActiveConversationViewportSource(): ConversationViewportSource | null
    subscribeActiveConversationViewportSource(
        listener: ActiveConversationViewportSourceListener,
    ): () => void
    captureSelectedConversationTarget(): SelectedConversationTarget | null
    captureSelectedConversationAuthority(): WindowedConversationPersistenceAuthority | null
    recordSelectedCharacterLastInteraction(authority: WindowedConversationPersistenceAuthority, before: number | undefined, after: number): boolean
    captureWindowedMessageMutation(target: SelectedConversationTarget, absoluteIndex: number, evidence: Readonly<Message>): Promise<WindowedConversationMutationController | null>
    acquireCompleteConversation(
        reason: string,
        target?: SelectedConversationTarget | null,
        assertPublicationAllowed?: () => void,
    ): Promise<CompleteConversationLease>
    captureWindowedConversationMutationController(
        target: SelectedConversationTarget,
        chat: Chat,
        absoluteStartIndex: number,
    ): WindowedConversationMutationController | null
    editWindowedChatList(
        target: SelectedConversationTarget,
        edit: (character: character) => string | null | false,
    ): WindowedChatListEditResult
    tryDemoteSelectedConversation(
        target?: SelectedConversationTarget | null,
    ): boolean
    refreshSelectedConversationAfterReplacement(
        target: SelectedConversationTarget,
        expectedSession: ActiveConversationSession,
    ): boolean
    invalidateActiveConversationSession(): void
    deactivateActiveWorkingSet(): Promise<boolean>
    reconcileActiveCharacterIds(
        database: Database,
        selectedCharacterId: string | null,
    ): ReadonlySet<string>
    getNavigationGeneration(): number
    fenceNavigation(): number
    invalidateNavigation(): void
    replacePersistentDatabase(
        database: Database,
        reason: string,
        options?: PersistentReplacementOptions,
    ): Promise<CommittedApplyOutcome>
    mutatePersistentPluginStorage(
        reason: string,
        mutations: readonly PluginStorageMutation[],
        check?: PluginStorageWriteCheck,
    ): Promise<void>
    mutatePersistentPresets(
        reason: string,
        mutate: PersistentPresetMutation,
        bodies?: PresetBodyScope,
    ): Promise<void>
    appendPersistentRootModule(
        reason: string,
        input: import('./saveCoordinator').PersistentRootModuleAppend,
        signal?: AbortSignal,
    ): Promise<void>
    mutateConversationBinding(
        characterId: string,
        conversationId: string,
        patch: import('./conversationBinding').ConversationBindingPatch,
        publish: (committedPatch: import('./conversationBinding').ConversationBindingPatch) => void,
        expected?: import('./conversationBinding').ConversationBindingPatch,
    ): Promise<void>
    /** Edits fields of a character's own record without reading its conversations; see `SaveCoordinator.mutateCharacterDetailFields`. */
    mutateCharacterDetailFields(
        characterId: string,
        reason: string,
        mutate: import('./saveCoordinator').CharacterDetailFieldsMutation,
        readResident: import('./saveCoordinator').ResidentCharacterRecord,
    ): Promise<boolean>
    mutatePersistentCharacterDetail<Order extends boolean = false>(
        characterId: string,
        reason: string,
        mutate: PersistentCharacterDetailMutation<Order>,
        options?: PersistentCharacterDetailOptions<Order>,
    ): Promise<boolean>
    deletePersistentCharacters(
        characterIds: readonly string[],
        reason: string,
    ): Promise<number>
    replacePersistentCompleteCharacter(
        characterId: string,
        reason: string,
        mutate: PersistentCompleteCharacterMutation,
        options?: PersistentScopedReplacementOptions,
    ): Promise<boolean>
    replacePersistentConversation(
        characterId: string,
        conversationId: string,
        reason: string,
        replacement: Chat,
        options?: PersistentScopedReplacementOptions,
    ): Promise<boolean>
    upsertPersistentCompleteCharacter(
        characterId: string,
        reason: string,
        createOrMutate: PersistentCompleteCharacterUpsert,
        options?: PersistentCompleteCharacterUpsertOptions,
    ): Promise<boolean>
    readPersistentCharacterDetail(
        characterId: string,
        reason: string,
    ): Promise<CharacterDetail | null>
    readPersistentCompleteCharacter(
        characterId: string,
        reason: string,
    ): Promise<CompleteCharacter | null>
    readPersistentConversation(
        characterId: string,
        conversationId: string,
        reason: string,
    ): Promise<Chat | null>
    readPersistentConversationAt(
        characterId: string,
        orderedPosition: number,
        reason: string,
    ): Promise<Chat | null>
    readPersistentSelectedConversation(
        characterId: string,
        reason: string,
    ): Promise<PersistentSelectedConversation | null>
    capturePersistentMutationToken(
        reason: string,
        options?: { publishOfficial?: boolean },
    ): Promise<PersistentMutationToken>
    /** A revision committed while this fence is held is reported as a local revision on release. */
    acquireDestructiveReplacementFence(
        expected: PersistentMutationToken,
    ): Promise<PersistentDestructiveReplacementFence>
    acquireCommittedWorkingSetRefreshFence(): Promise<PersistentDestructiveReplacementFence>
    materializePersistentDatabaseSnapshot(reason: string): Promise<Database>
    materializePersistentDatabaseSnapshotWithRevision(
        reason: string,
        options?: PersistentDatabaseMaterializationOptions,
    ): Promise<PersistentDatabaseSnapshot>
    releaseInactiveWorkingSet(
        canRelease?: () => boolean | Promise<boolean>,
        isCurrent?: () => boolean,
    ): Promise<boolean>
    publishCurrentOfficialRevision(): Promise<void>
    hasPendingOfficialPublication(): boolean
}

export interface PersistentDestructiveReplacementFence {
    /** Revision the working set is pinned to while the fence is held. */
    readonly revision: DataRevision
    refreshCommittedWorkingSet(
        revision: DataRevision,
        options?: PersistentCommittedWorkingSetRefreshOptions,
    ): Promise<CommittedApplyOutcome>
    release(options?: { verifyStoreRevision: boolean }): void | Promise<void>
}

export interface PersistentCommittedWorkingSetRefreshOptions {
    forceScalableProjection?: boolean
    changeSet?: ReplacementChangeSet
}

function unitIntentAffectedKeys(mutations: readonly PersistentUnitMutation[], conversations: readonly ConversationMutation[]): string[] {
    const affectedKeys = mutations.map((value) => value.key)
    for (const value of conversations) {
        if (value.type === 'delete') affectedKeys.push(JSON.stringify(['exists', 'conversation', value.characterId, value.conversationId]))
        else if (value.type === 'reorder') affectedKeys.push(JSON.stringify(['order', 'conversations', value.characterId]))
        else if (!value.patch || value.messages.length || value.deleteCount) {
            affectedKeys.push(JSON.stringify(['messages', value.characterId, value.conversationId]))
        }
    }
    affectedKeys.push(...conversationPatchKeys(conversations))
    return affectedKeys
}

function createDynamicOfficialPublisher(
    getPublisher: () => OfficialRevisionPublisher | null,
): OfficialRevisionPublisher {
    return {
        async pin(revision) {
            const publisher = getPublisher()
            if (!publisher) {
                return {
                    publish: async () => undefined,
                    dispose: async () => undefined,
                }
            }
            return publisher.pin(revision)
        },
    }
}

export function createPersistentDataRuntime(
    dependencies: PersistentDataRuntimeDependencies,
): PersistentDataRuntime {
    let workingSet: ActiveWorkingSet
    let activatedLibraryGuard: { owner: symbol; ready: boolean; lifecycle?: ActivatedLibraryRecoveryLifecycle } | null = null
    let committedWorkingSetRecovery: Promise<CommittedApplyOutcome | null> | null = null
    let pendingRefreshChangeSet: ReplacementChangeSet | null = null
    const captureChanges = (changes: Partial<ReplacementChangeSet>): ReplacementChangeSet => ({
        root: changes.root ?? false,
        presets: changes.presets ?? false,
        pluginStorage: changes.pluginStorage ?? false,
        wholeLibrary: changes.wholeLibrary ?? false,
        characterIds: [...(changes.characterIds ?? [])],
        conversations: (changes.conversations ?? []).map((target) => ({ ...target })),
    })
    const publishCommittedProjection = (
        changes: Partial<ReplacementChangeSet>,
        publish: () => void,
    ): void => {
        try {
            publish()
        } catch (error) {
            pendingRefreshChangeSet = pendingRefreshChangeSet
                ? captureChanges({ wholeLibrary: true })
                : captureChanges(changes)
            coordinator.markCommittedWorkingSetRefreshRequired(coordinator.revision, error)
        }
    }
    // Rendered messages read settings, presets, character and conversation fields when they are
    // displayed, so a stored change of them re-renders the mounted rows. Call after the working set holds it.
    const notifyDisplayedDataChange = (keys: Iterable<string>): void => {
        const target = workingSet?.captureSelectedConversationTarget()
        const selected = target ?? {
            characterId: dependencies.state.getSelectedCharacterId() ?? null,
            conversationId: dependencies.state.getSelectedConversationId?.() ?? null,
        }
        if (!unitKeysChangeDisplayedData(keys, selected)) return
        try { dependencies.state.afterDisplayedDataChange?.() }
        catch (error) { dependencies.onBackgroundError?.(error) }
    }
    const coordinator = new SaveCoordinator({
        getCompleteGenerationOwner: () => {
            const session = workingSet.activeConversationSession
            const phase = session && getGenerationOutputPhase(session)
            return session && phase ? { session, phase } : null
        },
        onRoutineUnitsCommitted: dependencies.state.captureWorkingSetDatabase ? async (revision, affectedKeys) => {
            await projectAppliedUnits({revision, affectedKeys: [...affectedKeys], heldKeys: [], deferredKeys: []}, undefined, true)
        } : undefined,
        onLiveUnitsCommitted: notifyDisplayedDataChange,
        canonicalCapture: dependencies.state.canonicalCapture,
        diagnostics: dependencies.diagnostics,
        store: dependencies.store,
        captureCharacters: dependencies.state.captureCharacters,
        beforeCapture: dependencies.state.beforeCapture,
        ensureDefaultPersona: dependencies.state.ensureDefaultPersona,
        captureRoot: dependencies.state.captureRoot,
        capturePluginStorage: dependencies.state.capturePluginStorage,
        publishPluginStorageWorkingSet: dependencies.state.publishPluginStorageWorkingSet
            ? (storage) => publishCommittedProjection({ pluginStorage: true }, () =>
                dependencies.state.publishPluginStorageWorkingSet!(storage))
            : undefined,
        publishPluginStorageMutations: dependencies.state.publishPluginStorageMutations
            ? (mutations, keys) => publishCommittedProjection({ pluginStorage: true }, () =>
                dependencies.state.publishPluginStorageMutations!(mutations, keys))
            : undefined,
        capturePresets: dependencies.state.capturePresets,
        capturePresetRecords: dependencies.state.capturePresetRecords,
        captureSelectedCharacter: dependencies.state.captureSelectedCharacter,
        captureSelectedConversationAuthority: () =>
            workingSet.captureSelectedConversationAuthority(),
        captureCharacter: dependencies.state.captureCharacter,
        replaceDatabase: (database) => {
            workingSet.invalidateActiveConversationSession()
            const activeCharacterIds = workingSet.reconcileActiveCharacterIds(
                database,
                dependencies.state.getSelectedCharacterId() ?? null,
            )
            dependencies.state.replaceDatabase(database, activeCharacterIds)
        },
        publishPresetWorkingSet: dependencies.state.publishPresetWorkingSet
            ? (result) => publishCommittedProjection({ root: true, presets: true }, () =>
                dependencies.state.publishPresetWorkingSet!(result))
            : undefined,
        publishCharacterMutation: dependencies.state.publishCharacterMutation
            ? (result) => publishCommittedProjection({
                root: true,
                characterIds: [result.characterId],
            }, () => dependencies.state.publishCharacterMutation!(result))
            : undefined,
        publishConversationReplacement: dependencies.state.publishConversationReplacement
            ? (result) => publishCommittedProjection({
                conversations: [{ characterId: result.characterId, conversationId: result.conversationId }],
            }, () => dependencies.state.publishConversationReplacement!(result))
            : undefined,
        isIncompleteWorkingSet: (database) =>
            hasIncompletePersistentWorkingSet(database, workingSetResidency),
        getNavigationGeneration: () => workingSet.navigationGenerationToken,
        officialPublisher: dependencies.officialPublisher || dependencies.getOfficialPublisher
            ? createDynamicOfficialPublisher(
                dependencies.getOfficialPublisher
                    ?? (() => dependencies.officialPublisher ?? null),
            )
            : undefined,
        clock: dependencies.clock,
        now: dependencies.now,
        onLocalRevision: (revision, storedTotalMessages, rewritten) => publishCommittedProjection({ wholeLibrary: true }, () => {
            workingSet.advanceStoreRevision(revision, undefined, false, storedTotalMessages, rewritten)
            dependencies.onLocalRevision?.(revision)
        }),
        onStorageOnlyRevision: (revision, storedTotalMessages) => workingSet.advanceStoreRevision(revision, undefined, false, storedTotalMessages),
        onWindowedSelectedConversationRevision: (revision, totalMessages, preserveRows, storedTotalMessages, rewritten) =>
            workingSet.advanceStoreRevision(revision, totalMessages, preserveRows, storedTotalMessages, rewritten),
        onSelectedConversationRemoved: (characterId, conversationId, remaining, archived) => {
            const database = dependencies.state.captureWorkingSetDatabase?.()
            const character = dependencies.state.captureCharacter(characterId)
            const pinned = { characterId, conversationId }
            if (!remaining && database) {
                database.characters = archived
                    ? database.characters.map((owner) => owner.chaId === characterId ? createCatalogCharacterStub(archived) : owner)
                    : database.characters.filter((owner) => owner.chaId !== characterId)
            } else if (character && remaining) {
                character.chats = reconcileConversationSummaries(character.chats, remaining)
            }
            if (database) {
                openReconciledConversation(reconcileAppliedSelection(database, pinned))
            } else {
                workingSet.invalidateNavigation()
                const next = remaining?.[0]?.id ?? null
                dependencies.state.restoreSelection?.(remaining ? characterId : null, next)
                openReconciledConversation(next)
            }
        },
        onConversationMutationPersistenceStarted: (event) =>
            workingSet.beginConversationMutationPersistence(event),
        onConversationMutationPersisted: (event) => {
            workingSet.acknowledgeConversationMutationPersisted(event)
        },
        onConversationMutationFallbackPersisted: (event) => {
            workingSet.acknowledgeConversationMutationFallbackPersisted(event)
        },
        onPersistenceIdle: () => workingSet.scheduleSelectedConversationDemotion(),
        onFlushPromise: dependencies.onFlushPromise,
        onBackgroundError: dependencies.onBackgroundError,
        deletedCharacterAssets: dependencies.deletedCharacterAssets,
        forgetStrongBans: dependencies.forgetStrongBans,
        onLocalSaveFailure: dependencies.onLocalSaveFailure,
        onWorkingSetRefreshRequired: (revision) => {
            if (revision === null) pendingRefreshChangeSet = null
            else recheckGenerationOutputOwners()
            dependencies.onWorkingSetRefreshRequired?.(revision)
        },
        onDestructiveReplacementFenceChanged: (active) => {
            if (active) recheckGenerationOutputOwners()
            // A projection can request demotion while its input guard still blocks it.
            // Retry only after the final release, preserving all ordinary demotion checks.
            if (!active) {
                workingSet.scheduleSelectedConversationDemotion()
                queueMicrotask(() => retryDeferredContent())
            }
            dependencies.onDestructiveReplacementFenceChanged?.(active)
        },
        isConversationOperationActive: dependencies.state.isConversationOperationActive,
    })
    workingSet = new ActiveWorkingSet({
        store: dependencies.store,
        coordinator,
        getSelectedCharacterId: dependencies.state.getSelectedCharacterId,
        getResidentCharacter: dependencies.state.captureCharacter,
        publishCharacter: dependencies.state.publishCharacter,
        publishConversation: dependencies.state.publishConversation,
        captureActivationRollback: dependencies.state.captureActivationRollback,
        canActivateWorkingSet: () =>
            coordinator.pendingWorkingSetRefreshRevision === null &&
            dependencies.state.canActivateWorkingSet?.() !== false,
        canDeactivateWorkingSet: () =>
            coordinator.pendingWorkingSetRefreshRevision === null &&
            dependencies.state.canDeactivateWorkingSet?.() !== false,
        canDeactivateCharacter: dependencies.state.canDeactivateCharacter,
        releaseInactiveCharacter: dependencies.state.releaseInactiveCharacter
            ? (id) => {
                dependencies.state.releaseInactiveCharacter!(id)
                coordinator.forgetMaterializedCharacter(id)
            }
            : undefined,
        shouldHydrateFullCharacter: dependencies.state.shouldHydrateFullCharacter,
        canReleaseConversation: dependencies.state.canReleaseConversation,
        canUseWindowedSelectedConversation:
            dependencies.state.canUseWindowedSelectedConversation,
        isConversationOperationActive: dependencies.state.isConversationOperationActive,
        subscribeConversationOperationActive:
            dependencies.state.subscribeConversationOperationActive,
        onConversationOwnerChange: recheckGenerationOutputOwners,
        conversationViewportRowBudget: dependencies.state.conversationViewportRowBudget,
    })
    const activateCharacter = (
        id: string,
        options?: CharacterActivationOptions,
    ): Promise<boolean> => {
        coordinator.assertPersistentMutationAllowed()
        const prepare = options?.prepare
        const normalize = options?.normalize
        const onRetryExhausted = options?.onRetryExhausted
        if (!prepare) {
            return workingSet.activateCharacter(
                id,
                normalize || onRetryExhausted ? { normalize, onRetryExhausted } : undefined,
            )
        }
        return workingSet.activateCharacter(id, {
            normalize,
            onRetryExhausted,
            async prepare() {
                const prepared = await prepare()
                if (!prepared) return null
                return {
                    ...prepared,
                    database: await dependencies.prepareDatabase(prepared.database),
                }
            },
        })
    }
    let deferredContentPending = false
    const commitContentCursor = async (revision: DataRevision, strict = false): Promise<void> => {
        const commit = dependencies.store.commitWorkingSetChangeCursor
        if (!commit) return
        try {
            await commit.call(dependencies.store, revision)
        } catch (error) {
            if (strict) throw error
            // The projection is installed either way; a stale cursor only costs
            // the next window an idempotent replay, so the user has nothing to act on.
            console.warn('The content change cursor was not committed', error)
        }
    }
    /// The change window and every record reprojected for it are read through
    /// one lease, so a targeted pass sees exactly the content it explains.
    const projectRefreshedWorkingSet = async (
        revision: DataRevision,
        pinned: {
            selectedCharacterId: string | null
            selectedConversationId: string | null
            activeCharacterIds: ReadonlySet<string>
        },
        changeSet?: ReplacementChangeSet,
    ): Promise<{ database: Database; deferred: boolean; windowedMetadata?: PersistentConversationMetadata }> => {
        const lease = await dependencies.store.acquireRevision(revision)
        let primaryError: unknown
        try {
            assertPinnedRevision(revision, lease.revision, 'Revision lease')
            const previous = dependencies.state.captureWorkingSetDatabase?.() ?? null
            const authority = workingSet.captureSelectedConversationAuthority()
            let windowedMetadata: PersistentConversationMetadata | undefined
            if (authority?.kind === 'windowed' &&
                authority.sessionVersion === authority.persistedSessionVersion &&
                pinned.selectedCharacterId === authority.characterId &&
                pinned.selectedConversationId === authority.conversationId) {
                const metadata = await lease.readConversationMetadata(authority.characterId, authority.conversationId)
                if (metadata) {
                    assertPinnedRevision(revision, metadata.revision, 'Selected conversation metadata')
                    windowedMetadata = metadata.value
                }
            }
            const shell = windowedMetadata && createMetadataOnlySelectedConversation(windowedMetadata.conversation)
            const keepConversation = shell ? (id: string) => id === shell.id ? shell : null : undefined
            if (previous && isProjectedWorkingSet(previous)) {
                try {
                    const window = changeSet
                        ? (changeSet.wholeLibrary ? null : { keys: [], rootChanges: null })
                        : await readWorkingSetChangeWindow(lease)
                    if (window) {
                        // Only the selected conversation can be held by a targeted pass.
                        const deferredConversation =
                            dependencies.state.isConversationOperationActive?.() === true
                                ? generating().find((target) =>
                                    target.characterId === pinned.selectedCharacterId &&
                                    target.conversationId === pinned.selectedConversationId) ?? null
                                : null
                        const targeted = await applyTargetedWorkingSetInvalidation(
                            previous,
                            window.keys,
                            lease,
                            {
                                ...pinned,
                                keepConversation,
                                prepareRoot: dependencies.prepareRoot,
                                changeSet,
                                rootChanges: window.rootChanges,
                                deferredConversation,
                                onPluginStorageChanged:
                                    dependencies.state.onPluginStorageChanged,
                            },
                        )
                        if (targeted) return { ...targeted, windowedMetadata }
                    }
                } catch (error) {
                    // A failed pass leaves the cursor where it was and the whole
                    // working set is reprojected instead.
                    dependencies.onBackgroundError?.(error)
                }
            }
            return {
                database: await projectPinnedScalableWorkingSet(lease, {
                    ...pinned,
                    keepConversation,
                    prepareRoot: dependencies.prepareRoot,
                }),
                deferred: false,
                windowedMetadata,
            }
        } catch (error) {
            primaryError = error
            throw error
        } finally {
            try {
                await releasePersistentRevisionLease(lease)
            } catch (error) {
                if (primaryError === undefined) throw error
            }
        }
    }
    const captureLiveRootEntries = (): RootEntries =>
        dependencies.state.canonicalCapture?.rootEntries() ?? captureRootEntries(dependencies.state.captureRoot())
    const applyInstalledRootChanges = (before: RootEntries): void => {
        const changedFields = new Set(changedRootKeys(before, captureLiveRootEntries()))
        if (changedFields.size === 0) return
        try { dependencies.state.afterRemoteRootChange?.(changedFields) }
        catch (error) { dependencies.onBackgroundError?.(error) }
        notifyDisplayedDataChange([...changedFields].map((field) => JSON.stringify(['root', field])))
    }
    const requireCommittedRefresh = (
        revision: DataRevision,
        error: unknown,
    ): CommittedApplyOutcome => {
        coordinator.markCommittedWorkingSetRefreshRequired(revision, error)
        return {
            kind: 'committed',
            revision: coordinator.revision,
            projection: 'refresh-required',
        }
    }
    const refreshCommittedWorkingSet = async (
        revision: DataRevision,
        fenceOwner: symbol,
        options?: PersistentCommittedWorkingSetRefreshOptions,
    ): Promise<CommittedApplyOutcome> => {
        const trace = dependencies.diagnostics?.storeOperation('full-refresh')
        try {
            trace?.phase('read', revision)
            coordinator.assertDestructiveReplacementFence(fenceOwner)
            const navigationGeneration = workingSet.navigationGenerationToken
            const selectedCharacterId =
                dependencies.state.getSelectedCharacterId() ?? null
            const selectedConversationId =
                dependencies.state.getSelectedConversationId?.() ?? null
            const activeCharacterIds = activatedLibraryGuard ? new Set<string>() : workingSet.activeCharacterIds
            const project = () => projectRefreshedWorkingSet(revision, {
                selectedCharacterId: activatedLibraryGuard ? null : selectedCharacterId,
                selectedConversationId: activatedLibraryGuard ? null : selectedConversationId,
                activeCharacterIds,
            }, activatedLibraryGuard ? captureChanges({wholeLibrary: true}) : options?.changeSet)
            let projected = await project()
            // A fenced install cannot read a body afterwards, so a preset applied once the presets were read is read again.
            while (lacksResidentPresetBody(projected.database.botPresets)) projected = await project()
            if (activatedLibraryGuard && projected.deferred) {
                throw new Error('Activated library projection is incomplete')
            }
            coordinator.assertDestructiveReplacementFence(fenceOwner)
            if (
                navigationGeneration !== workingSet.navigationGenerationToken ||
                selectedCharacterId !== (dependencies.state.getSelectedCharacterId() ?? null) ||
                selectedConversationId !== (dependencies.state.getSelectedConversationId?.() ?? null)
            ) {
                throw new PersistentMutationFencedError()
            }
            trace?.phase('projection', revision)
            const rootBefore = captureLiveRootEntries()
            workingSet.invalidateNavigation()
            dependencies.state.replaceDatabase(
                projected.database,
                activeCharacterIds,
                options?.forceScalableProjection ?? true,
            )
            if (activatedLibraryGuard) {
                // The activated library has no resident character to keep selected.
                dependencies.state.restoreSelection?.(null, null)
                dependencies.state.afterRemoteApply?.()
            }
            // The identity mirrors the installed working set derives belong to its baseline.
            const installed = dependencies.state.captureWorkingSetDatabase?.() ?? projected.database
            workingSet.installCommittedWorkingSet(installed, revision, projected.windowedMetadata)
            applyInstalledRootChanges(rootBefore)
            deferredContentPending = projected.deferred
            if (!projected.deferred) await commitContentCursor(revision, activatedLibraryGuard !== null)
            if (activatedLibraryGuard) {
                await activatedLibraryGuard.lifecycle?.afterRefresh()
                coordinator.finishActivatedLibraryGuard(activatedLibraryGuard.owner)
                activatedLibraryGuard = null
            }
            trace?.phase('settled', revision)
            return { kind: 'committed', revision, projection: 'applied' }
        } catch (error) {
            trace?.failed(error, revision)
            return requireCommittedRefresh(revision, error)
        }
    }
    const acquireCommittedWorkingSetRefreshFence =
        async (): Promise<PersistentDestructiveReplacementFence> => {
            const owner =
                await coordinator.acquireCommittedWorkingSetRefreshFence()
            const heldRevision = coordinator.revision
            let released = false
            return {
                revision: heldRevision,
                async refreshCommittedWorkingSet(minimumRevision, options) {
                    options = options && {
                        ...options,
                        changeSet: options.changeSet ? captureChanges(options.changeSet) : undefined,
                    }
                    if (released) {
                        throw new Error(
                            'Destructive persistent replacement fence was released',
                        )
                    }
                    try {
                        coordinator.assertDestructiveReplacementFence(owner)
                        const reconciledRevision = await activatedLibraryGuard?.lifecycle?.beforeRefresh()
                        coordinator.assertDestructiveReplacementFence(owner)
                        const latestRevision = await readCurrentRevision(dependencies.store)
                        coordinator.assertDestructiveReplacementFence(owner)
                        const minimum = Math.max(
                            minimumRevision,
                            coordinator.pendingWorkingSetRefreshRevision ?? minimumRevision,
                            typeof reconciledRevision === 'number' ? reconciledRevision : minimumRevision,
                        )
                        if (latestRevision < minimum) {
                            throw new RevisionConflictError(minimum, latestRevision)
                        }
                        return refreshCommittedWorkingSet(latestRevision, owner, {
                            ...options,
                            changeSet: latestRevision === minimumRevision ? options?.changeSet : undefined,
                        })
                    } catch (error) {
                        return requireCommittedRefresh(minimumRevision, error)
                    }
                },
                release() {
                    if (released) return
                    coordinator.releaseDestructiveReplacementFence(owner)
                    released = true
                },
            }
        }
    // A change held back from a generating conversation is applied once that
    // generation ends; until then the cursor stays behind it. The generated
    // reply is persisted first, so reprojecting cannot discard it.
    let deferredRefreshRunning = false
    const retryDeferredContent = () => {
        if (deferredRefreshRunning || !deferredContentPending ||
            dependencies.state.isConversationOperationActive?.() || coordinator.hasDestructiveReplacementFence) return
        deferredRefreshRunning = true
        void (async () => {
            try {
                await coordinator.flushPendingDataLocally('deferred-content-change')
                const token = await coordinator.capturePersistentMutationToken(
                    'deferred-content-change', { publishOfficial: false },
                )
                const owner = await coordinator.acquireDestructiveReplacementFence(token)
                try {
                    await refreshCommittedWorkingSet(token.revision, owner)
                } finally {
                    coordinator.releaseDestructiveReplacementFence(owner)
                }
            } catch (error) {
                if (!(error instanceof PersistentMutationFencedError) && !(error instanceof RevisionConflictError)) {
                    dependencies.onBackgroundError?.(error)
                }
            } finally {
                deferredRefreshRunning = false
            }
        })()
    }
    let deferredConversationOpen: (() => void) | null = null
    dependencies.state.subscribeConversationOperationActive?.((active) => {
        if (active) return
        retryDeferredContent()
        const open = deferredConversationOpen
        deferredConversationOpen = null
        open?.()
    })
    const withCompleteCharacter = async <T>(characterId: string, operation: () => Promise<T>): Promise<T> => {
        const target = workingSet.captureSelectedConversationTarget()
        const lease = target?.characterId === characterId && workingSet.selectedConversationMode === 'windowed'
            ? await workingSet.acquireCompleteConversation('explicit-mutation', target)
            : null
        try {
            return await operation()
        } finally {
            lease?.release()
        }
    }
    const generating = () => [...(dependencies.state.getGeneratingConversations?.() ?? generatingConversations.snapshot())]
    /// Keeps the selection on the same character and conversation after applied
    /// units moved or removed them. A removed or archived character clears the selection and a
    /// removed conversation falls back to the first remaining one, as local removal
    /// does. Returns the conversation that still has to be opened.
    const reconcileAppliedSelection = (
        database: Database,
        pinned: { characterId: string | null; conversationId: string | null },
    ): string | null => {
        if (!pinned.characterId) return null
        const character = database.characters.find((value) => value.chaId === pinned.characterId)
        if (!character || isArchivedCharacter(character)) {
            dependencies.state.restoreSelection?.(null, null)
            workingSet.invalidateNavigation()
            workingSet.reconcileActiveCharacterIds(database, null)
            coordinator.releaseRemovedSelectedConversation(true)
            return null
        }
        dependencies.state.restoreSelection?.(pinned.characterId, pinned.conversationId)
        if (!pinned.conversationId || character.chats.some((value) => value.id === pinned.conversationId)) return null
        character.chatPage = 0
        workingSet.invalidateNavigation()
        coordinator.releaseRemovedSelectedConversation(false)
        return character.chats[0]?.id ?? null
    }
    const openReconciledConversation = (id: string | null) => {
        if (!id) return
        const generation = workingSet.navigationGenerationToken
        const epoch = coordinator.storageAuthorityEpoch
        const open = () => {
            // Activation flushes first. Yield past this save queue operation, and wait out the
            // generation's navigation gate if the removed conversation was still streaming.
            void Promise.resolve().then(() => {
                if (workingSet.navigationGenerationToken !== generation || coordinator.storageAuthorityEpoch !== epoch) return
                // No chat can be opened until a replacement that waits behind this operation had its turn.
                if (coordinator.hasDestructiveReplacementFence) {
                    coordinator.afterReplacement(open)
                    return
                }
                if (dependencies.state.canActivateWorkingSet?.() === false && dependencies.state.isConversationOperationActive?.() &&
                    dependencies.state.subscribeConversationOperationActive) {
                    deferredConversationOpen = open
                    return
                }
                return workingSet.activateConversation(id)
            }).catch((error) => dependencies.onBackgroundError?.(error))
        }
        open()
    }
    const projectAppliedUnits = async (result: LwwApplyResult, baseline?: UnitProjectionBaseline, localIntent = false, projectionObserver?: PersistentUnitIntentProjectionObserver): Promise<void> => {
        const windowed = workingSet.selectedConversationMode === 'windowed'
        const observedRevision = Math.max(result.revision, coordinator.revision)
        if (!localIntent && result.affectedKeys.length === 0 && (!windowed || observedRevision === coordinator.revision)) {
            coordinator.adoptAppliedUnitState(observedRevision, null, null, [])
            await commitContentCursor(result.revision)
            return
        }
        const database = dependencies.state.captureWorkingSetDatabase?.()
        if (!database && !windowed) { coordinator.adoptAppliedUnitState(observedRevision, null, null, []); return }
        let revision = observedRevision
        let lease: PersistentRevisionLease
        for (;;) {
            try {
                lease = await dependencies.store.acquireRevision(revision)
                break
            } catch (error) {
                if (!windowed || !(error instanceof RevisionConflictError) || error.actualRevision <= revision) throw error
                revision = error.actualRevision
            }
        }
        let reopen: string | null = null
        try {
            if (windowed) await coordinator.prepareWindowedRevision(revision, lease)
            if (!database || result.affectedKeys.length === 0) {
                coordinator.adoptAppliedUnitState(revision, null, null, [])
            } else {
                reopen = await projectPinnedUnits(database, lease, result, baseline, localIntent, projectionObserver)
            }
        } finally { await releasePersistentRevisionLease(lease) }
        // Only the reported keys were projected, even if we had to read them at a newer head.
        await commitContentCursor(result.revision)
        openReconciledConversation(reopen)
    }
    const projectPinnedUnits = async (database: Database, lease: PersistentRevisionLease, result: LwwApplyResult, baseline: UnitProjectionBaseline | undefined, localIntent: boolean, projectionObserver?: PersistentUnitIntentProjectionObserver): Promise<string | null> => {
        // The pinned handoff can retire an owner or change its metadata before the received units are applied.
        const characters = coordinator.captureMaterializedBaseline()
        const projectionBaseline = baseline ? { ...baseline, characters } : captureLwwWorkingSetBaseline(
            database, coordinator.capturePersistentBaselineEntries(), dependencies.state.capturePresets?.() ?? null, characters, coordinator.capturePresetRecordBaseline(),
        )
        const selectedTarget = workingSet.captureSelectedConversationTarget()
        const selectedSession = workingSet.activeConversationSession
        // Remote values are patched into the live conversation in place; the
        // session that renders it is told through its own version instead.
        const selectedOwner = selectedTarget ? database.characters.find((value) => value.chaId === selectedTarget.characterId) : undefined
        const selectedChat = selectedOwner?.chats.find((value) => value.id === selectedTarget!.conversationId)
        const selectedFields = selectedChat && selectedSession?.matchesConversation(selectedTarget!.characterId, selectedChat)
            ? new Map(result.affectedKeys.map((key) => JSON.parse(key) as string[])
                .filter(([kind, characterId, conversationId]) => (kind === 'conversation' || kind === 'messages') && characterId === selectedTarget!.characterId && conversationId === selectedTarget!.conversationId)
                .map(([kind, , , field]) => kind === 'messages' ? 'message' : field)
                .map((field) => [field, (selectedChat as unknown as Record<string, unknown>)[field]] as const))
            : undefined
        const authorityEpoch = coordinator.storageAuthorityEpoch
        const refreshSelectedSession = () => {
            if (selectedFields && [...selectedFields].some(([field, value]) => (selectedChat as unknown as Record<string, unknown>)[field] !== value) &&
                selectedSession!.matchesConversation(selectedTarget!.characterId, selectedChat!) &&
                !selectedSession!.adoptPersistedMetadata(selectedChat!, lease.revision)) {
                const index = selectedOwner!.chats.indexOf(selectedChat!)
                if (index >= 0) selectedOwner!.chats[index] = { ...selectedChat! }
            }
            if (selectedTarget && selectedSession) workingSet.refreshSelectedConversationAfterReplacement(selectedTarget, selectedSession)
        }
        const rootFields = [...new Set(result.affectedKeys.flatMap((key) => {
            const [kind, field] = JSON.parse(key) as string[]
            return kind === 'root' ? [field] : []
        }))]
        const rootValue = (field: string) => captureEntryValue(field, (database as unknown as Record<string, unknown>)[field])
        let rootBefore: unknown[] = []
        let derivedKeys: string[] = []
        const receivedPlugins = localIntent ? [] : [...new Set(result.affectedKeys.flatMap((key) => {
            const [kind, collection, name] = JSON.parse(key) as string[]
            return kind === 'record' && collection === 'plugins' ? [name] : []
        }))]
        const pluginLoadInputs = () => receivedPlugins.map((name) => {
            const plugin = database.plugins?.find((value) => value.name === name)
            return plugin ? [plugin.enabled, plugin.script, plugin.version, plugin.arguments, plugin.realArg] : null
        })
        let pluginsBefore: unknown
        let pluginsChanged = false
        // Membership and order units can move the selected entries away from their indexes.
        const reselect = result.affectedKeys.some((key) => {
            const [kind, id] = JSON.parse(key) as string[]
            return kind === 'archive' || (kind === 'exists' ? id === 'character' || id === 'conversation' : kind === 'order' && id === 'conversations')
        })
        let pinnedSelection: { characterId: string | null; conversationId: string | null } | null = null
        let reopenConversation: string | null = null
        // The window already installed its metadata from the same pinned head or local patch.
        const window = workingSet.captureSelectedConversationAuthority()
        const keys = localIntent && window?.overlay?.revision === lease.revision ? result.affectedKeys.filter(key => {
            const [kind, owner, id] = JSON.parse(key)
            return kind !== 'conversation' || owner !== window.characterId || id !== window.conversationId
        }) : result.affectedKeys
        const applied = await applyLwwWorkingSetUnits(database, projectionBaseline, lease, keys, dependencies.state.captureCharacterIndex?.(), localIntent, () => {
            coordinator.assertQueuedMutationAllowed(authorityEpoch)
            if (dependencies.state.captureWorkingSetDatabase?.() !== database) throw new Error('Persistent working set changed during unit projection')
            dependencies.state.beforeCapture?.()
            rootBefore = rootFields.map(rootValue)
            if (receivedPlugins.length) pluginsBefore = canonicalClone(pluginLoadInputs())
            if (reselect) pinnedSelection = {
                characterId: dependencies.state.getSelectedCharacterId() ?? null,
                conversationId: dependencies.state.getSelectedConversationId?.() ?? null,
            }
            projectionObserver?.beforeProjection()
        }, () => {
            // Corrected in the same turn as the projection, before any view reads the indexes.
            if (pinnedSelection) reopenConversation = reconcileAppliedSelection(database, pinnedSelection)
            pluginsChanged = receivedPlugins.length > 0 && !canonicalValuesEqual(pluginsBefore, pluginLoadInputs())
            const beforeDerive = captureLiveRootEntries()
            if (rootFields.length > 0) dependencies.state.fillRootFieldDefaults?.(rootFields)
            dependencies.state.afterRemoteApply?.()
            const afterDerive = captureLiveRootEntries()
            // A field the derive changed holds a stored value, not an edit to save again.
            derivedKeys = changedRootKeys(beforeDerive, afterDerive)
            for (const key of derivedKeys) {
                const root = projectionBaseline.root as unknown as Record<string, unknown>
                if (afterDerive.has(key)) root[key] = derivedBaselineValue(key, root[key], beforeDerive.get(key), afterDerive.get(key))
                else delete root[key]
            }
            coordinator.ensureDefaultPersona()
            if (projectionObserver) {
                // Capture ownership in the publication turn, before lease release or cursor I/O can yield.
                refreshSelectedSession()
                const session = workingSet.activeConversationSession
                projectionObserver.afterProjection({
                    revision: lease.revision,
                    authorityEpoch,
                    target: workingSet.captureSelectedConversationTarget(),
                    session,
                    sessionVersion: session?.version ?? null,
                    generationInvalidationVersion: session?.generationInvalidationVersion ?? null,
                })
            }
        })
        coordinator.adoptAppliedUnitState(lease.revision, rootDraftMutations(applied.rootEntries, applied.root), applied.presets, applied.characters, applied.presetRecords)
        const changedRootFields = new Set(rootFields.filter((field, index) => !sameEntryValue(rootValue(field), rootBefore[index])))
        for (const key of derivedKeys) {
            if (!rootFields.includes(key)) changedRootFields.add(key)
        }
        if (changedRootFields.size > 0) {
            try { dependencies.state.afterRemoteRootChange?.(changedRootFields) }
            catch (error) { dependencies.onBackgroundError?.(error) }
        }
        if (pluginsChanged) {
            try { dependencies.state.afterRemotePluginChange?.() }
            catch (error) { dependencies.onBackgroundError?.(error) }
        }
        if (!projectionObserver) refreshSelectedSession()
        // The session of a deleted chat is closed now, so no further row can follow.
        if (reselect) coordinator.dropDeletedConversationMutations(result.affectedKeys)
        notifyDisplayedDataChange(result.affectedKeys)
        for (const key of result.affectedKeys) {
            const [kind, owner, name] = JSON.parse(key)
            // Opening it again reads what the store holds then.
            if (kind === 'archive') coordinator.forgetMaterializedCharacter(owner)
            else if (kind === 'plugin') dependencies.state.onPluginStorageChanged?.(owner, name)
            else if (kind === 'plugin-local') dependencies.state.onPluginDeviceStorageChanged?.(owner)
            else if (kind === 'order' && owner === 'plugin-storage') {
                dependencies.state.onPluginStorageChanged?.(name, '')
            }
        }
        return reopenConversation
    }
    const fenceReceivedPluginStorage = (keys: readonly string[]) => {
        for (const unit of keys) {
            const [kind, owner, key] = JSON.parse(unit) as string[]
            if (kind === 'plugin') dependencies.state.onPluginStorageChanged?.(owner, key)
            else if (kind === 'plugin-local') dependencies.state.onPluginDeviceStorageChanged?.(owner)
        }
        advancePluginStorageRemoteChanges(keys)
    }
    const captureReceiveBaseline = (database: Database): UnitProjectionBaseline =>
        captureLwwWorkingSetBaseline(database, captureLiveRootEntries(), dependencies.state.capturePresets?.() ?? null, [], coordinator.capturePresetRecordBaseline())
    const projectReceivedUnits = async (result: LwwApplyResult, baseline?: UnitProjectionBaseline) => {
        const windowed = workingSet.selectedConversationMode === 'windowed'
        try {
            await coordinator.projectCommittedUnits(result.revision, () => projectAppliedUnits(result, baseline))
        } catch (error) {
            if (!windowed) coordinator.markCommittedWorkingSetRefreshRequired(result.revision, error)
            throw error
        }
    }
    const drainLwwDeferred = async (authorityEpoch = coordinator.storageAuthorityEpoch): Promise<void> => {
        coordinator.assertPersistentMutationAllowed(authorityEpoch)
        if (!dependencies.store.lwwBindingState || !dependencies.store.lwwDrainDeferred) return
        await coordinator.withPausedPersistentWrites('generation-deferred-drain', async () => {
            coordinator.assertPersistentMutationAllowed(authorityEpoch)
            const binding = await dependencies.store.lwwBindingState!()
            coordinator.assertPersistentMutationAllowed(authorityEpoch)
            const database = dependencies.state.captureWorkingSetDatabase?.()
            const baseline = database ? captureReceiveBaseline(database) : undefined
            let result: LwwApplyResult
            try {
                result = await dependencies.store.lwwDrainDeferred!({ bindingAuthority: binding.targetAuthority, requestId: crypto.randomUUID(), generating: generating() })
            } catch (error) {
                fenceUnknownPluginStorageDrain()
                throw error
            }
            fenceReceivedPluginStorage(result.pluginStorageChangedKeys ?? result.affectedKeys)
            coordinator.assertQueuedMutationAllowed(authorityEpoch)
            await projectReceivedUnits(result, baseline)
            coordinator.assertQueuedMutationAllowed(authorityEpoch)
        })
    }
    const readSelectionElsewhere = async (reader: ScopedRevisionReader): Promise<SelectionElsewhere> => {
        const known = coordinator.capturePersistentBaselineEntries()
        const names = ['botPresetsId', 'appearancePresetId', ...new Set(Object.values(protectedPresetGroups))] as (keyof PersistentRoot)[]
        const { fields, orders } = await readRootSelection(reader, { fields: names, orders: ['personas', 'appearancePresets'] })
        const { botPresetsId, appearancePresetId, ...flags } = Object.fromEntries(names.filter((name) => !canonicalValuesEqual(fields[name], known.get(name))).map((name) => [name, fields[name]]))
        const personaIds = (known.get('personas') as Database['personas'] | undefined)?.map((persona) => persona.id)
        const storedAppearanceIds = orders.appearancePresets ?? []
        const knownAppearanceIds = (known.get('appearancePresets') as Database['appearancePresets'] | undefined)?.map((preset) => preset.id) ?? []
        return {
            presetId: typeof botPresetsId === 'string' ? botPresetsId : undefined,
            personaIds: canonicalValuesEqual(orders.personas, personaIds) ? undefined : orders.personas,
            appearancePresetId: typeof appearancePresetId === 'string' ? appearancePresetId : undefined,
            appearancePresetIds: canonicalValuesEqual(storedAppearanceIds, knownAppearanceIds) ? undefined : storedAppearanceIds,
            flags,
        }
    }
    const runtime: PersistentDataRuntime = {
        store: dependencies.store,
        adoptObservedRevision: (revision) => coordinator.adoptObservedRevision(revision),
        withLiveConversationWrite: (reason, operation, saveFailed) => coordinator.withLiveConversationWrite(reason, operation, saveFailed),
        withPausedPersistentWrites: (reason, operation) => coordinator.withPausedPersistentWrites(reason, operation),
        setActivatedLibraryRecoveryLifecycle(token, lifecycle) {
            const guard = activatedLibraryGuard
            if (!guard || guard.lifecycle) throw new PersistentMutationFencedError()
            coordinator.assertActivatedLibraryGuard(guard.owner, token)
            guard.lifecycle = lifecycle
        },
        beginActivatedLibraryGuard(token) {
            const owner = coordinator.beginActivatedLibraryGuard(token)
            const guard = {owner, ready: false}
            activatedLibraryGuard = guard
            return {
                complete() {
                    if (activatedLibraryGuard !== guard || !guard.ready) throw new PersistentMutationFencedError()
                    coordinator.assertActivatedLibraryGuard(owner, token, false)
                    coordinator.finishActivatedLibraryGuard(owner)
                    activatedLibraryGuard = null
                },
                async abortUnchanged() {
                    if (activatedLibraryGuard !== guard || guard.ready) throw new PersistentMutationFencedError()
                    const latestRevision = await readCurrentRevision(dependencies.store)
                    if (latestRevision !== token.revision || coordinator.revision !== token.revision) {
                        throw new PersistentMutationFencedError()
                    }
                    coordinator.finishActivatedLibraryGuard(owner)
                    activatedLibraryGuard = null
                },
            }
        },
        async refreshActivatedLibraryUnderPause(token) {
            const guard = activatedLibraryGuard
            if (!guard) throw new PersistentMutationFencedError()
            coordinator.assertActivatedLibraryGuard(guard.owner, token)
            const latestRevision = await readCurrentRevision(dependencies.store)
            const projected = await projectRefreshedWorkingSet(latestRevision, {selectedCharacterId:null, selectedConversationId:null, activeCharacterIds:new Set()}, {wholeLibrary:true, root:true, presets:true, pluginStorage:true, characterIds:[], conversations:[]})
            if (projected.deferred) throw new Error('Activated library projection is incomplete')
            coordinator.assertActivatedLibraryGuard(guard.owner, token)
            const rootBefore = captureLiveRootEntries()
            workingSet.invalidateNavigation()
            dependencies.state.replaceDatabase(projected.database, new Set(), true)
            dependencies.state.restoreSelection?.(null, null)
            dependencies.state.afterRemoteApply?.()
            workingSet.installCommittedWorkingSet(dependencies.state.captureWorkingSetDatabase?.() ?? projected.database, latestRevision, projected.windowedMetadata)
            applyInstalledRootChanges(rootBefore)
            await commitContentCursor(latestRevision, true)
            guard.ready = true
            return {kind:'committed', revision:latestRevision, projection:'applied'}
        },
        async applyLwwReceive(request) {
            const staged = canonicalClone(request)
            const trace = dependencies.diagnostics?.storeOperation('sync-apply')
            return coordinator.withPausedPersistentWrites('lww-receive', async () => {
                const store = dependencies.store
                if (!store.lwwStageReceive || !store.lwwApplyReceive || !store.lwwFinishReceive) throw new Error('LWW receive is unavailable')
                trace?.phase('preparation')
                const database = dependencies.state.captureWorkingSetDatabase?.()
                // An empty pull leaves the library alone; any key it still reports is projected against a lazy baseline.
                const baseline = database && staged.changes.length > 0 ? captureReceiveBaseline(database) : undefined
                await store.lwwStageReceive(staged)
                const header = { bindingAuthority: staged.bindingAuthority, requestId: staged.requestId }
                let result: LwwApplyResult
                trace?.phase('write-entry')
                try { result = await store.lwwApplyReceive({ ...header, generating: generating() }) }
                catch (error) {
                    fenceReceivedPluginStorage(staged.changes.map(change => change.key))
                    throw error
                }
                trace?.phase('write-outcome', result.revision)
                fenceReceivedPluginStorage(result.pluginStorageChangedKeys ?? result.affectedKeys)
                trace?.phase('projection', result.revision)
                try { await projectReceivedUnits(result, baseline) }
                finally { await store.lwwFinishReceive(header) }
                trace?.phase('settled', result.revision)
                return result
            }).catch((error: unknown) => {
                trace?.failed(error)
                throw error
            })
        },
        drainLwwDeferred,
        async commitPersistentUnitIntent(reason, mutations, conversations, wholeMessages, projectionObserver, check) {
            // Translation reads the effective identity records, so unsaved mirror
            // edits reach them first.
            dependencies.state.beforeCapture?.()
            const translated = translatePersistentRootUnitIntents(mutations)
            await coordinator.commitPersistentUnitIntent(reason, translated, conversations, wholeMessages, async (revision, units) => {
                const affectedKeys = unitIntentAffectedKeys(units, conversations ?? [])
                for (const value of wholeMessages ?? []) affectedKeys.push(JSON.stringify(['messages', value.characterId, value.conversationId]))
                const windowed = workingSet.selectedConversationMode === 'windowed'
                try { await projectAppliedUnits({ revision, affectedKeys, heldKeys: [], deferredKeys: [] }, undefined, true, projectionObserver) }
                catch (error) {
                    if (!windowed) coordinator.markCommittedWorkingSetRefreshRequired(revision, error)
                    throw error
                }
            }, check)
        },
        async commitPreparedUnitIntent(reason, prepare, applyToLive, lifecycle, write) {
            dependencies.state.beforeCapture?.()
            let affectedKeys: string[] = []
            return coordinator.commitPreparedUnitIntent(reason, async (revision) => {
                const lease = await dependencies.store.acquireRevision(revision)
                let prepared: PreparedUnitIntent | null
                let elsewhere: SelectionElsewhere | undefined
                try {
                    prepared = await prepare(lease)
                    if (prepared?.unitMutations.some(({ key }) => key.startsWith('["root"'))) elsewhere = await readSelectionElsewhere(lease)
                } finally { await releasePersistentRevisionLease(lease) }
                if (!prepared) return null
                const translated = translatePersistentRootUnitIntents(prepared.unitMutations, elsewhere)
                affectedKeys = unitIntentAffectedKeys(translated, prepared.conversations)
                return { unitMutations: translated, conversations: prepared.conversations }
            }, async (revision) => {
                const windowed = workingSet.selectedConversationMode === 'windowed'
                try {
                    if (applyToLive) await applyToLive(revision)
                    else await projectAppliedUnits({ revision, affectedKeys, heldKeys: [], deferredKeys: [] }, undefined, true, write?.projectionObserver)
                } catch (error) {
                    if (!windowed) coordinator.markCommittedWorkingSetRefreshRequired(revision, error)
                    throw error
                }
            }, Boolean(applyToLive), lifecycle, write?.check)
        },
        async readSettingsChangedElsewhere(reader, fields) {
            const changed: Record<string, unknown> = {}
            if (!fields.length) return changed
            const known: Record<string, unknown> = Object.fromEntries(coordinator.capturePersistentBaselineEntries())
            const { fields: root, orders } = await readRootSelection(reader, { fields: [...fields, 'protectedPresetValues'] as (keyof PersistentRoot)[], orders: ['personas'] })
            const elsewhere = await readSelectionElsewhere(reader)
            for (const field of fields) {
                // A field that belongs to the selected preset is stored there.
                const read = [{ key: JSON.stringify(['root', field]), type: 'delete' as const }]
                const [{ key }] = translatePersistentRootUnitIntents(read, elsewhere)
                const moved = key !== translatePersistentRootUnitIntents(read)[0].key
                    || (field === 'selectedPersona' && elsewhere.personaIds)
                const [kind, id, name = field] = JSON.parse(key) as string[]
                const [stored, before] = (kind === 'preset'
                    ? [(await reader.readPreset(id))?.value, coordinator.capturePresetRecordBaseline().find((preset) => preset['id'] === id)]
                    : kind === 'appearance-preset'
                        ? [
                            (await readRootSelection(reader, { members: { appearancePresets: [id] } })).members.appearancePresets[id],
                            (known.appearancePresets as Database['appearancePresets'] | undefined)?.find((preset) => preset.id === id),
                        ]
                        : kind === 'preset-protected' ? [root.protectedPresetValues, known.protectedPresetValues]
                        : [root, known]) as (Record<string, unknown> | undefined)[]
                if (!moved && (!stored || !before || !Object.hasOwn(stored, name) || canonicalValuesEqual(stored[name], before[name]))) continue
                const value = stored?.[name]
                changed[field] = field === 'selectedPersona' && typeof value === 'string'
                    ? Math.max(0, orders.personas?.indexOf(value) ?? 0)
                    : value
            }
            return changed
        },
        get revision() {
            return coordinator.revision
        },
        getStorageAuthorityEpoch: () => coordinator.storageAuthorityEpoch,
        assertPersistentMutationAllowed: (expectedAuthorityEpoch) =>
            coordinator.assertPersistentMutationAllowed(expectedAuthorityEpoch),
        markCommittedWorkingSetRefreshRequired: (revision, error) =>
            coordinator.markCommittedWorkingSetRefreshRequired(revision, error),
        get pendingWorkingSetRefreshRevision() {
            return coordinator.pendingWorkingSetRefreshRevision
        },
        async initializeActiveWorkingSet(database) {
            if (activatedLibraryGuard) throw new PersistentMutationFencedError()
            dependencies.state.afterRemoteApply?.()
            const result = await workingSet.initializeActiveWorkingSet(database)
            await drainLwwDeferred()
            // A recreated WebView starts from a projection of the current
            // revision, so the cursor is realigned with it.
            await commitContentCursor(coordinator.revision)
            return result
        },
        async refreshActiveWorkingSetFromStore(revision) {
            const fence = await acquireCommittedWorkingSetRefreshFence()
            try {
                return await fence.refreshCommittedWorkingSet(revision)
            } finally {
                fence.release()
            }
        },
        retryCommittedWorkingSetRefresh() {
            if (committedWorkingSetRecovery) return committedWorkingSetRecovery
            const recovering = (async () => {
                const revision = coordinator.pendingWorkingSetRefreshRevision
                if (revision === null) return null
                const changes = pendingRefreshChangeSet
                const epoch = coordinator.storageAuthorityEpoch
                const guardedRecovery = activatedLibraryGuard !== null || hasRetryableCommittedWorkingSetContinuation(runtime, epoch)
                let adoptedEpoch = epoch
                let ownsRefreshFence = false
                const releaseRecovery = claimCommittedWorkingSetRecovery(runtime, epoch,
                    activatedLibraryGuard?.owner ?? Symbol('critical-working-set-recovery'),
                    () => ownsRefreshFence || coordinator.storageAuthorityEpoch === adoptedEpoch)
                try {
                    const fence = await acquireCommittedWorkingSetRefreshFence()
                    ownsRefreshFence = true
                    let outcome: CommittedApplyOutcome
                    try {
                        outcome = await fence.refreshCommittedWorkingSet(revision, {changeSet: changes ?? undefined})
                    } finally {
                        adoptedEpoch = coordinator.storageAuthorityEpoch
                        ownsRefreshFence = false
                        fence.release()
                    }
                    if (guardedRecovery) rebaseCommittedWorkingSetContinuation(runtime, epoch, adoptedEpoch)
                    if (guardedRecovery && outcome.projection === 'applied') {
                        try { await continueCommittedWorkingSetRefresh(outcome.revision, runtime, adoptedEpoch) }
                        catch (error) {
                            if (coordinator.storageAuthorityEpoch !== adoptedEpoch) throw error
                            return requireCommittedRefresh(outcome.revision, error)
                        }
                    }
                    return outcome
                } finally { releaseRecovery() }
            })()
            committedWorkingSetRecovery = recovering
            const clearRecovery = () => { if (committedWorkingSetRecovery === recovering) committedWorkingSetRecovery = null }
            void recovering.then(clearRecovery, clearRecovery)
            return recovering
        },
        runStorageOnlyMutation: (operation) =>
            coordinator.runStorageOnlyMutation(operation),
        markPersistentDataDirty: (estimatedBytes) =>
            coordinator.markPersistentDataDirty(estimatedBytes),
        flushPendingData: (reason) => coordinator.flushPendingData(reason),
        flushPendingDataLocally: (reason) =>
            coordinator.flushPendingDataLocally(reason),
        flushPendingDataLocallyForCheckpoint: (reason, untilSettled) =>
            coordinator.flushPendingDataLocallyForCheckpoint(reason, untilSettled),
        capturesImmutableCharacters: () => coordinator.capturesImmutableCharacters,
        pendingConversationMutationDiagnostics: () => coordinator.pendingConversationMutationDiagnostics,
        async acknowledgeGenerationCompletion(expectedAuthorityEpoch = coordinator.storageAuthorityEpoch) {
            coordinator.assertPersistentMutationAllowed(expectedAuthorityEpoch)
            await coordinator.flushPendingDataLocally('generation-completion')
            coordinator.assertPersistentMutationAllowed(expectedAuthorityEpoch)
            await drainLwwDeferred(expectedAuthorityEpoch)
        },
        commitCharacterAddition: (request, reason) =>
            coordinator.commitCharacterAddition(request, reason),
        activateCharacter,
        activateConversation: (id) => workingSet.activateConversation(id),
        getActiveConversationSession: () =>
            workingSet.activeConversationSession,
        getSelectedConversationMode: () => workingSet.selectedConversationMode,
        getActiveConversationViewportSource: () =>
            workingSet.activeConversationViewportSource,
        subscribeActiveConversationViewportSource: (listener) =>
            workingSet.subscribeActiveConversationViewportSource(listener),
        captureSelectedConversationTarget: () =>
            workingSet.captureSelectedConversationTarget(),
        captureSelectedConversationAuthority: () =>
            workingSet.captureSelectedConversationAuthority(),
        recordSelectedCharacterLastInteraction: (authority, before, after) =>
            coordinator.recordSelectedCharacterLastInteraction(authority, before, after),
        acquireCompleteConversation: (reason, target, assertPublicationAllowed) =>
            workingSet.acquireCompleteConversation(reason, target ?? undefined, assertPublicationAllowed),
        captureWindowedMessageMutation: (target, absoluteIndex, evidence) => workingSet.captureWindowedMessageMutation(target, absoluteIndex, evidence),
        captureWindowedConversationMutationController: (target, chat, absoluteStartIndex) =>
            workingSet.captureWindowedConversationMutationController(
                target,
                chat,
                absoluteStartIndex,
            ),
        editWindowedChatList: (target, edit) =>
            workingSet.editWindowedChatList(target, edit),
        tryDemoteSelectedConversation: (target) =>
            workingSet.tryDemoteSelectedConversation(target ?? undefined),
        refreshSelectedConversationAfterReplacement: (
            target,
            expectedSession,
        ) => coordinator.pendingWorkingSetRefreshRevision === null &&
            workingSet.refreshSelectedConversationAfterReplacement(
                target,
                expectedSession,
            ),
        invalidateActiveConversationSession: () =>
            workingSet.invalidateActiveConversationSession(),
        deactivateActiveWorkingSet: () => workingSet.deactivate(),
        reconcileActiveCharacterIds: (database, selectedCharacterId) =>
            workingSet.reconcileActiveCharacterIds(
                database,
                selectedCharacterId,
            ),
        getNavigationGeneration: () => workingSet.navigationGenerationToken,
        fenceNavigation: () => workingSet.fenceNavigation(),
        invalidateNavigation: () => workingSet.invalidateNavigation(),
        replacePersistentDatabase: async (database, reason, options) => {
            options?.signal?.throwIfAborted()
            if (
                !options?.authoritative &&
                hasIncompletePersistentWorkingSet(database, workingSetResidency)
            ) {
                return Promise.reject(
                    new Error(
                        'Cannot replace persistent data from an incomplete persistent working set',
                    ),
                )
            }
            if (isTauri && options?.upstreamImport) {
                const candidate = await dependencies.prepareDatabase(database)
                const {prepareBoundLibraryReplacement} = await import('./sync/bindingRegistry')
                const binding = await prepareBoundLibraryReplacement()
                const {acquireUpstreamImportPause, confirmUpstreamLibraryReplacement} = await import('./upstreamReplacement')
                if (!(await confirmUpstreamLibraryReplacement(binding.bound, options.upstreamImportWarnings, options))) throw new DOMException('Import cancelled', 'AbortError')
                options.signal?.throwIfAborted()
                const plugins = await import('../plugins/apiV3/v3.svelte')
                let pause: Awaited<ReturnType<typeof acquireUpstreamImportPause>>
                let pluginsFenced = false
                try {
                    await binding.fence()
                    pluginsFenced = true
                    await plugins.fencePluginExecutionForAuthorityReplacement()
                    pause = await acquireUpstreamImportPause(runtime, reason)
                } catch (error) {
                    try {
                        if (pluginsFenced) await plugins.restartPluginsAfterAuthorityReplacement()
                        await binding.assertAuthority()
                        await binding.resume()
                    } catch {} finally { binding.release() }
                    throw error
                }
                let committed = false
                let acceptedRevision = pause.fence.revision
                const restartPlugins = async () => {
                    await plugins.invalidatePluginCachesAfterAuthorityReplacement()
                    await plugins.restartPluginsAfterAuthorityReplacement()
                    options.onPluginsRestarted?.()
                }
                runtime.setActivatedLibraryRecoveryLifecycle(pause.token, {
                    beforeRefresh: () => binding.assertAuthority(),
                    afterRefresh: restartPlugins,
                })
                try {
                    if ((options.expectedRevision !== undefined && options.expectedRevision !== pause.fence.revision) ||
                        (options.expectedMutationGeneration !== undefined && options.expectedMutationGeneration !== pause.token.mutationGeneration)) {
                        throw new PersistentMutationFencedError()
                    }
                    await binding?.assertAuthority()
                    options.signal?.throwIfAborted()
                    const result = await dependencies.store.replaceFromDatabase(candidate, pause.fence.revision, [], options.pluginStorageValues,
                        binding.bound ? {bindingAuthority:binding.state.targetAuthority,requestId:crypto.randomUUID()} : undefined)
                    committed = true
                    acceptedRevision = result.revision
                    const outcome = await pause.fence.refreshCommittedWorkingSet(result.revision)
                    await restartPlugins()
                    pause.complete()
                    await pause.finish()
                    await coordinator.finishUpstreamReplacementPublication(outcome.revision, options.publishOfficial)
                    await binding?.resume()
                    return outcome
                } catch (error) {
                    let abortedUnchanged = false
                    if (!committed) {
                        try {
                            const unchangedRevision = await readCurrentRevision(dependencies.store)
                            if (unchangedRevision !== pause.fence.revision || coordinator.revision !== pause.fence.revision) throw new PersistentMutationFencedError()
                            await plugins.restartPluginsAfterAuthorityReplacement()
                            await pause.abortUnchanged(async () => { await binding.assertAuthority() })
                            abortedUnchanged = true
                            await binding.resume()
                        } catch { await pause.finish() }
                    } else await pause.finish()
                    if (!abortedUnchanged) {
                        coordinator.markCommittedWorkingSetRefreshRequired(acceptedRevision, error)
                        registerCommittedWorkingSetContinuation(acceptedRevision, runtime, runtime.getStorageAuthorityEpoch(), async () => {
                            await binding.assertAuthority()
                            await coordinator.finishUpstreamReplacementPublication(coordinator.revision, options.publishOfficial)
                            await binding.resume()
                        }, undefined, true)
                    }
                    throw error
                }
            }
            return coordinator.replacePreparedPersistentDatabase(
                () => dependencies.prepareDatabase(database),
                reason,
                options,
            )
        },
        mutatePersistentPluginStorage: (reason, mutations, check) =>
            coordinator.mutatePersistentPluginStorage(reason, mutations, check),
        mutatePersistentPresets: (reason, mutate, bodies) =>
            coordinator.mutatePersistentPresets(reason, mutate, bodies),
        appendPersistentRootModule: (reason, input, signal) =>
            coordinator.appendPersistentRootModule(reason, input, signal),
        mutateConversationBinding: (
            characterId,
            conversationId,
            patch,
            publish,
            expected,
        ) =>
            coordinator.mutateConversationBinding(
                characterId,
                conversationId,
                patch,
                publish,
                expected,
            ),
        expirePersistentTrash: (now) => coordinator.expirePersistentTrash(now),
        // A windowed selection is not promoted: the mutation reads no conversation.
        mutateCharacterDetailFields: (characterId, reason, mutate, readResident) =>
            coordinator.mutateCharacterDetailFields(characterId, reason, mutate, readResident),
        mutatePersistentCharacterDetail: (characterId, reason, mutate, options) =>
            withCompleteCharacter(characterId, () => coordinator.mutatePersistentCharacterDetail(
                characterId,
                reason,
                mutate,
                options,
            )),
        deletePersistentCharacters: (characterIds, reason) => {
            const selectedId = workingSet.captureSelectedConversationTarget()?.characterId
            const remove = () => coordinator.deletePersistentCharacters(characterIds, reason)
            return selectedId !== undefined && characterIds.includes(selectedId)
                ? withCompleteCharacter(selectedId, remove)
                : remove()
        },
        replacePersistentCompleteCharacter: (
            characterId,
            reason,
            mutate,
            options,
        ) =>
            withCompleteCharacter(characterId, () => coordinator.replacePersistentCompleteCharacter(
                characterId,
                reason,
                mutate,
                options,
            )),
        replacePersistentConversation: (
            characterId,
            conversationId,
            reason,
            replacement,
            options,
        ) =>
            coordinator.replacePersistentConversation(
                characterId,
                conversationId,
                reason,
                replacement,
                options,
            ),
        upsertPersistentCompleteCharacter: (
            characterId,
            reason,
            createOrMutate,
            options,
        ) =>
            withCompleteCharacter(characterId, () => coordinator.upsertPersistentCompleteCharacter(
                characterId,
                reason,
                createOrMutate,
                options,
            )),
        readPersistentCharacterDetail: (characterId, reason) =>
            coordinator.readPersistentCharacterDetail(characterId, reason),
        readPersistentCompleteCharacter: (characterId, reason) =>
            coordinator.readPersistentCompleteCharacter(characterId, reason),
        readPersistentConversation: (characterId, conversationId, reason) =>
            coordinator.readPersistentConversation(
                characterId,
                conversationId,
                reason,
            ),
        readPersistentConversationAt: (characterId, orderedPosition, reason) =>
            coordinator.readPersistentConversationAt(
                characterId,
                orderedPosition,
                reason,
            ),
        readPersistentSelectedConversation: (characterId, reason) =>
            coordinator.readPersistentSelectedConversation(characterId, reason),
        capturePersistentMutationToken: (reason, options) =>
            coordinator.capturePersistentMutationToken(reason, options),
        async acquireDestructiveReplacementFence(expected) {
            const owner = await coordinator.acquireDestructiveReplacementFence(expected)
            const heldRevision = coordinator.revision
            let released = false
            let releasing: Promise<void> | undefined
            return {
                revision: heldRevision,
                refreshCommittedWorkingSet(revision, options) {
                    options = options && {
                        ...options,
                        changeSet: options.changeSet ? captureChanges(options.changeSet) : undefined,
                    }
                    if (released) {
                        return Promise.reject(
                            new Error(
                                'Destructive persistent replacement fence was released',
                            ),
                        )
                    }
                    return refreshCommittedWorkingSet(revision, owner, options)
                },
                release(options) {
                    if (releasing) return releasing
                    if (released) return
                    const finish = () => {
                        coordinator.releaseDestructiveReplacementFence(owner)
                        released = true
                        // Nothing else can commit while the fence is held, so a later
                        // revision is the holder's own change and sync must send it.
                        const committed = coordinator.revision
                        if (committed <= heldRevision) return
                        try {
                            dependencies.onLocalRevision?.(committed)
                        } catch (error) {
                            dependencies.onBackgroundError?.(error)
                        }
                    }
                    if (!options?.verifyStoreRevision || coordinator.revision > heldRevision) return finish()
                    releasing = (async () => {
                        try {
                            const latestRevision = await readCurrentRevision(dependencies.store)
                            if (latestRevision > coordinator.revision) coordinator.markCommittedWorkingSetRefreshRequired(
                                latestRevision, new Error('Native commit completed without a working-set acknowledgement'))
                        } catch (error) {
                            coordinator.markCommittedWorkingSetRefreshRequired(coordinator.revision, error)
                        } finally { finish() }
                    })()
                    return releasing
                },
            }
        },
        acquireCommittedWorkingSetRefreshFence,
        materializePersistentDatabaseSnapshot: (reason) =>
            coordinator.materializePersistentDatabaseSnapshot(reason),
        materializePersistentDatabaseSnapshotWithRevision: (reason, options) =>
            coordinator.materializePersistentDatabaseSnapshotWithRevision(
                reason,
                options,
            ),
        async releaseInactiveWorkingSet(canRelease, isCurrent) {
            const token = await coordinator.capturePersistentMutationToken(
                'plugin-scalable-working-set',
            )
            const selectedCharacterId =
                dependencies.state.getSelectedCharacterId() ?? null
            const selectedConversationId =
                dependencies.state.getSelectedConversationId?.() ?? null
            const navigationGeneration = workingSet.navigationGenerationToken
            const database = await projectScalableWorkingSetAtRevision(
                dependencies.store,
                token.revision,
                {
                    selectedCharacterId,
                    selectedConversationId,
                    activeCharacterIds: workingSet.activeCharacterIds,
                    prepareRoot: dependencies.prepareRoot,
                },
            )
            const releaseAllowed = canRelease ? await canRelease() : true
            if (
                !releaseAllowed ||
                isCurrent?.() === false ||
                token.revision !== coordinator.revision ||
                token.mutationGeneration !== coordinator.mutationGeneration ||
                navigationGeneration !== workingSet.navigationGenerationToken ||
                selectedCharacterId !==
                    (dependencies.state.getSelectedCharacterId() ?? null) ||
                selectedConversationId !==
                    (dependencies.state.getSelectedConversationId?.() ?? null)
            )
                return false
            workingSet.invalidateNavigation()
            const activeCharacterIds = workingSet.reconcileActiveCharacterIds(
                database,
                selectedCharacterId,
            )
            dependencies.state.replaceDatabase(
                database,
                activeCharacterIds,
                true,
            )
            dependencies.state.restoreSelection?.(
                selectedCharacterId,
                selectedConversationId,
            )
            const resident = dependencies.state.captureSelectedCharacter()
            if (
                resident &&
                !coordinator.adoptHydratedCharacter(
                    token.revision,
                    token.mutationGeneration,
                    resident,
                )
            )
                return false
            return true
        },
        publishCurrentOfficialRevision: () =>
            coordinator.publishCurrentOfficialRevision(),
        hasPendingOfficialPublication: () =>
            coordinator.hasPendingOfficialPublication,
    }
    return runtime
}
