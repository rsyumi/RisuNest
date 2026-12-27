import { v4 } from 'uuid'
import type { PluginStorageWriteCheck } from '../plugins/pluginStorageProtection'
import { generatingConversations } from './generatingConversationRegistry'
import type { LwwStageReceive, LwwApplyResult } from './persistentDataStore'
import { flushPersistentIdentityEdits, derivePersistentIdentityMirrors } from './persistentIdentityHooks'
import { applyReceivedDisplaySettings } from '../gui/receivedDisplaySettings'
import { deriveEffectiveAppearanceMirrors } from '../gui/appearancePresets'
import { isConversationStreaming } from './streamingConversationRegistry'
import { createPersistenceCanonicalCapture } from './reactivePersistenceCapture.svelte'
import { isTauri } from '../platform'
import { generationDiagnostics } from '../generationDiagnostics'
import { restoreStreamingConversationState } from './streamingConversationRegistry'
import { fillLorebookText } from './lorebookText'
import { derived, get, readonly, writable } from 'svelte/store'
import { doingChat } from '../process/generationState'
import { requestScriptDisplayRefresh } from '../process/scriptDisplayRefresh'
import { ReloadGUIPointer, selectedCharID, selIdState } from '../stores.svelte'
import type { ActiveConversationSession } from './activeConversationSession'
import type {
    ActiveConversationViewportSourceListener,
    CompleteConversationLease,
    ConversationPublicationOptions,
    SelectedConversationTarget,
    WindowedChatListEditResult,
    WindowedConversationMutationController,
} from './activeWorkingSet.svelte'
import type { ConversationViewportSource } from '../conversationViewportSource'
import type { Chat, Database, character, loreBook } from './database.svelte'
import { carryPresetBinding, carryPresetOverride, deriveEffectivePersonaMirrors, deriveEffectivePresetMirrors, fillRootFieldDefaults, getDatabase, restoreSelectedConversationPresetBinding, setDatabase, type PresetSource } from './database.svelte'
import { getEffectivePresetBinding, getEffectivePresetOverride, isLoadedPresetRecord } from './effectiveIdentityState'
import { prepareDatabaseForPersistence, preparePersistentRootForWorkingSet } from './databasePreparation'
import { getPersistentDataStore, getPersistentStorageAuthority } from './persistentDataStoreFactory'
import { collectCharacterConversationAssetKeys, scheduleDeletedOwnerAssetCleanup, type AssetAliasCleanupTarget } from './deletedOwnerAssetCleanup'
import type {
    CharacterDetail,
    DataRevision,
    PluginStorageMutation,
} from './persistentDataStore'
import type {
    CharacterAdditionRequest,
    CharacterDetailFieldsMutation,
    PersistentCharacterDetailMutation,
    PersistentCharacterDetailOptions,
    PersistentCompleteCharacterMutation,
    PersistentCompleteCharacterUpsert,
    PersistentCompleteCharacterUpsertOptions,
    PersistentDatabaseMaterializationOptions,
    PersistentScopedReplacementOptions,
    PersistentDatabaseSnapshot,
    PersistentMutationToken,
    PersistentSelectedConversation,
} from './saveCoordinator'
import { PersistentMutationFencedError } from './saveCoordinator'
import type { CharacterActivationOptions } from './activeWorkingSet.svelte'
import { notifyLocalPersistentRevision } from './persistentRevisionEvents'
import { retryCommittedWorkingSetRefreshWithContinuation } from './committedWorkingSetContinuation'
import { invalidatePluginDeviceKeyspaces } from '../plugins/pluginDeviceKeyspace'
import {
    capturePersistentRoot,
    capturePersistentPluginStorage,
    capturePersistentPresets,
    captureResidentPersistentCharacter,
    captureSelectedPersistentCharacter,
    createPersistentDataRuntime,
    publishPersistentCharacterMutationToWorkingSet,
    publishPersistentConversationReplacementToWorkingSet,
    restoreStableWorkingSetSelection,
    type CommittedApplyOutcome,
    type PersistentDestructiveReplacementFence,
    type PersistentDataRuntime,
    type PersistentDataRuntimeStateAdapter,
} from './persistentDataRuntime'
import type { OfficialRevisionPublisher } from './saveCoordinator'
import type { PersistentPresetMutation } from './saveCoordinator'
import type { PresetBodyScope } from './presetMutationScope'
import type { PersistentReplacementOptions } from './saveCoordinator'
import { workingSetResidency } from './workingSetResidency'
import { restoreShownDefaults } from './shownDefaults'
import { createPresetCatalogWorkingSetFromValues, carryCatalogCharacterMetadata, isArchivedCharacter, isWorkingSetCharacterStub, isCatalogPresetWorkingSet } from './workingSetCatalog'
import {
    notifyPluginStorageAuthorityReplacement,
    notifyPluginStorageCompatibilityMutation,
    notifyPluginStorageOwnerChanged,
    resolveLifecyclePluginStorageOwner,
} from '../plugins/pluginStorageStore'
import {
    applyPluginStorageMutationsInPlace,
    orderPluginStorageKeys,
} from './saveCoordinatorHelpers'
import { getRuntimePerformanceBudgets } from '../runtimePerformanceProfile'
import type { WindowedConversationPersistenceAuthority } from './saveCoordinator'
import {
    readPinnedSelectedConversationWindow,
    type PersistentSelectedConversationWindow,
} from './persistentConversationRead'

export type {
    CommittedApplyOutcome,
    ReplacementChangeSet,
    PersistentDestructiveReplacementFence,
    PersistentDataRuntime,
    PersistentDataRuntimeStateAdapter,
} from './persistentDataRuntime'
export { createPersistentDataRuntime } from './persistentDataRuntime'

type CompleteCharacter = character

/// Every character the runtime installs takes its streaming state from this
/// document's generations, and defaults and lorebook text in the shape its readers expect.
function prepareResidentCharacter(character: CompleteCharacter): void {
    if (!isWorkingSetCharacterStub(character)) restoreShownDefaults(character)
    fillLorebookText(character.globalLore)
    for (const chat of character.chats) {
        restoreStreamingConversationState(chat)
        fillLorebookText(chat.localLore)
    }
}

export function createProductionStateAdapter(options: {
    /** Reads a preset applied before a replacement that the replacement holds only as a summary. */
    presets?(): PresetSource
} = {}): PersistentDataRuntimeStateAdapter {
    const characterIndex = $derived.by(() => new Map(getDatabase().characters.map((value) => [value.chaId,value])))
    const residentIndex = $derived.by(() => new Map([...characterIndex].filter(([,value]) => !isWorkingSetCharacterStub(value))))
    const residentCharacters = () => [...residentIndex.values()].filter((value) => !workingSetResidency.isCharacterReleased(value.chaId))
    const residentPresets = $derived.by(() => {
        const presets = getDatabase().botPresets ?? []
        return isCatalogPresetWorkingSet(presets) ? presets.filter((value) => isLoadedPresetRecord(presets, value)) : []
    })
    const readSelectedCharacter = () => {
        const selected = getDatabase().characters[selIdState.selId]
        return selected && !isWorkingSetCharacterStub(selected) && !workingSetResidency.isCharacterReleased(selected.chaId) ? selected : null
    }
    const canonicalCapture = createPersistenceCanonicalCapture({
        root: getDatabase,
        rootField(key, value) {
            const database = getDatabase()
            if (key === 'botPresetsId') return database.botPresets?.[database.botPresetsId]?.['id'] ?? value
            if (key === 'selectedPersona') return database.personas?.[database.selectedPersona]?.id ?? value
            if (key === 'appearancePresetId') return database.appearancePresets?.[database.appearancePresetId]?.id ?? value
            return value
        },
        characters: residentCharacters,
        pluginStorage: () => capturePersistentPluginStorage(getDatabase()),
        presets: () => capturePersistentPresets(getDatabase()),
        character: readSelectedCharacter,
    })
    const restoreResidentDefaults = (id: string) => {
        const resident = getDatabase().characters.find((candidate) => candidate.chaId === id)
        if (resident && !isWorkingSetCharacterStub(resident)) restoreShownDefaults(resident)
    }
    return {
        canonicalCapture,
        beforeCapture: flushPersistentIdentityEdits,
        afterRemoteApply: derivePersistentIdentityMirrors,
        ensureDefaultPersona() {
            const db = getDatabase()
            if (db.personas?.length !== 0) return false
            db.personas = [{ id: v4(), name: 'New Persona', icon: '', personaPrompt: '', note: '', largePortrait: false }]
            db.selectedPersona = 0
            deriveEffectivePersonaMirrors(db)
            return true
        },
        fillRootFieldDefaults(fields) {
            fillRootFieldDefaults(getDatabase(), fields)
        },
        afterRemoteRootChange(fields) {
            void applyReceivedDisplaySettings(fields).catch((error) => console.error(error))
        },
        afterRemotePluginChange() {
            void import('../plugins/plugins.svelte').then(({ requestPluginReloadAfterSync }) => requestPluginReloadAfterSync())
                .catch((error) => productionConfiguration.onBackgroundError?.(error))
        },
        afterDisplayedDataChange() {
            requestScriptDisplayRefresh({ data: true })
        },
        captureCharacterIndex: () => characterIndex,
        captureCharacters() {
            return residentCharacters()
        },
        captureRoot() {
            return capturePersistentRoot(getDatabase())
        },
        capturePluginStorage() {
            return capturePersistentPluginStorage(getDatabase())
        },
        publishPluginStorageWorkingSet(storage) {
            getDatabase().pluginCustomStorage = storage
            notifyPluginStorageAuthorityReplacement()
        },
        publishPluginStorageMutations(mutations, keys) {
            const storage = (getDatabase().pluginCustomStorage ??= {})
            applyPluginStorageMutationsInPlace(
                storage,
                mutations,
                resolveLifecyclePluginStorageOwner,
            )
            const ordered = orderPluginStorageKeys(storage, keys)
            if (ordered !== storage) getDatabase().pluginCustomStorage = ordered
            for (const mutation of mutations) {
                notifyPluginStorageCompatibilityMutation(mutation)
            }
        },
        capturePresetRecords() {
            return residentPresets
        },
        capturePresets() {
            return capturePersistentPresets(getDatabase())
        },
        captureSelectedCharacter(): CompleteCharacter | null {
            return readSelectedCharacter()
        },
        captureCharacter(id) {
            return workingSetResidency.isCharacterReleased(id) ? null : residentIndex.get(id) ?? null
        },
        getSelectedCharacterId() {
            return getDatabase().characters[get(selectedCharID)]?.chaId
        },
        getSelectedConversationId() {
            const character = getDatabase().characters[get(selectedCharID)]
            return character?.chats[character.chatPage ?? 0]?.id
        },
        replaceDatabase(database, activeCharacterIds, forceScalableProjection) {
            const liveDatabase = getDatabase()
            const presetOverride = getEffectivePresetOverride(liveDatabase)
            // A running request keeps the binding of the conversation it generates for.
            const generating = get(doingChat)
            const presetBinding = generating ? getEffectivePresetBinding(liveDatabase) : null
            const selectedCharacter = liveDatabase.characters[get(selectedCharID)]
            const selectedCharacterId = selectedCharacter?.chaId ?? null
            const selectedConversationId = selectedCharacter
                ?.chats[selectedCharacter.chatPage ?? 0]?.id ?? null
            workingSetResidency.clear()
            const replacement = productionConfiguration.projectWorkingSet?.(
                database,
                selectedCharacterId,
                selectedConversationId,
                activeCharacterIds,
                forceScalableProjection,
            ) ?? database
            if (isTauri) replacement.account = getDatabase().account
            setDatabase(replacement)
            // Loading clears every streaming flag, so running generations restore theirs afterwards.
            for (const character of getDatabase().characters) prepareResidentCharacter(character)
            notifyPluginStorageAuthorityReplacement()
            restoreStableWorkingSetSelection(
                replacement,
                selectedCharacterId,
                selectedConversationId,
                (index) => selectedCharID.set(index),
            )
            if (!generating) restoreSelectedConversationPresetBinding(getDatabase())
            // The selection may have fallen back to another preset, such as after a remote deletion.
            deriveEffectivePresetMirrors(getDatabase())
            deriveEffectiveAppearanceMirrors(getDatabase())
            // A request reads the mirrors per streamed chunk, so its binding cannot wait for the chat lifecycle.
            for (const carried of [
                presetOverride && carryPresetOverride(presetOverride, options.presets?.()),
                presetBinding && carryPresetBinding(presetBinding, options.presets?.()),
            ]) if (carried) carried.catch((error) => {
                // A replacement made while writes are fenced cannot read a summarized preset's body.
                if (!(error instanceof PersistentMutationFencedError)) productionConfiguration.onBackgroundError?.(error)
            })
        },
        publishPresetWorkingSet({ revision, rootMutations, presets }) {
            const database = getDatabase()
            const record = database as unknown as Record<string, unknown>
            // The selection is kept by ID, so it names the same preset in the published list.
            let selection: string | number | undefined = database.botPresets?.[database.botPresetsId]?.id ?? database.botPresetsId
            for (const mutation of rootMutations) {
                if (mutation.key === 'botPresetsId') selection = mutation.type === 'set' ? mutation.value as string | number : undefined
                else if (mutation.type === 'delete') delete record[mutation.key]
                else record[mutation.key] = mutation.value
            }
            database.botPresets = isCatalogPresetWorkingSet(database.botPresets)
                ? createPresetCatalogWorkingSetFromValues(presets, revision, selection)
                : presets
            if (selection === undefined) delete record.botPresetsId
            else database.botPresetsId = typeof selection === 'string' ? Math.max(0, database.botPresets.findIndex((preset) => preset?.['id'] === selection)) : selection
            derivePersistentIdentityMirrors()
        },
        publishCharacterMutation(state) {
            const target = productionRuntime?.captureSelectedConversationTarget()
            const session = productionRuntime?.getActiveConversationSession()
            const database = getDatabase()
            publishPersistentCharacterMutationToWorkingSet(
                database,
                state,
                workingSetResidency,
                get(selectedCharID),
                (index) => selectedCharID.set(index),
            )
            if (target && session)
                productionRuntime?.refreshSelectedConversationAfterReplacement(target, session)
            const selectedCharacterId = database.characters[get(selectedCharID)]?.chaId ?? null
            productionRuntime?.reconcileActiveCharacterIds(database, selectedCharacterId)
        },
        publishConversationReplacement(result) {
            const target = productionRuntime?.captureSelectedConversationTarget()
            const session = productionRuntime?.getActiveConversationSession()
            publishPersistentConversationReplacementToWorkingSet(getDatabase(), result)
            restoreResidentDefaults(result.characterId)
            if (target && session)
                productionRuntime?.refreshSelectedConversationAfterReplacement(target, session)
        },
        installCompleteDatabase(database) {
            workingSetResidency.clear()
            setDatabase(database)
            notifyPluginStorageAuthorityReplacement()
        },
        restoreSelection(characterId, conversationId) {
            restoreStableWorkingSetSelection(
                getDatabase(),
                characterId,
                conversationId,
                (index) => selectedCharID.set(index),
            )
        },
        publishCharacter(character) {
            const database = getDatabase()
            const index = database.characters.findIndex((candidate) => candidate.chaId === character.chaId)
            if (index < 0) return
            workingSetResidency.markCharacterHydrated(character.chaId)
            workingSetResidency.reconcileConversationResidency(character)
            prepareResidentCharacter(character)
            database.characters[index] = carryCatalogCharacterMetadata(database.characters[index], character)
            selectedCharID.set(index)
        },
        publishConversation(
            characterId,
            conversation: Chat,
            nextCharacter?: CompleteCharacter,
            options?: ConversationPublicationOptions,
        ) {
            const database = getDatabase()
            const characterIndex = database.characters.findIndex(
                (candidate) => candidate.chaId === characterId,
            )
            if (characterIndex < 0) return
            const character = nextCharacter ?? database.characters[characterIndex]
            const conversationIndex = character.chats.findIndex(
                (candidate) => candidate.id === conversation.id,
            )
            if (conversationIndex < 0) return
            if (!nextCharacter) character.chats[conversationIndex] = conversation
            prepareResidentCharacter(character)
            character.chatPage = conversationIndex
            database.characters[characterIndex] = carryCatalogCharacterMetadata(database.characters[characterIndex], character)
            workingSetResidency.reconcileConversationResidency(character)
            selectedCharID.set(characterIndex)
            // The viewport source publishes representation changes itself. A
            // global reload here resets parser caches and images during each
            // compatibility promotion and eviction of the same conversation.
            if (!options?.representationOnly) ReloadGUIPointer.set(Math.random())
        },
        captureActivationRollback(characterIds) {
            const database = getDatabase()
            const ids = [...new Set(characterIds)]
            const entries = ids.map((id) => {
                const index = database.characters.findIndex(
                    (character) => character.chaId === id,
                )
                return {
                    id,
                    index,
                    value: index < 0 ? null : database.characters[index],
                    released: workingSetResidency.isCharacterReleased(id),
                }
            })
            const selected =
                database.characters[get(selectedCharID)]?.chaId ?? null
            let restored = false
            return () => {
                if (restored) return
                restored = true
                const current = getDatabase()
                for (const entry of entries) {
                    const currentIndex = current.characters.findIndex(
                        (character) => character.chaId === entry.id,
                    )
                    if (entry.value === null) {
                        if (currentIndex >= 0)
                            current.characters.splice(currentIndex, 1)
                        continue
                    }
                    if (currentIndex >= 0)
                        current.characters[currentIndex] = entry.value
                    else
                        current.characters.splice(
                            Math.min(entry.index, current.characters.length),
                            0,
                            entry.value,
                        )
                }
                for (const entry of entries) {
                    workingSetResidency.forgetCharacter(entry.id)
                    if (entry.released || entry.value === null) {
                        if (entry.released)
                            workingSetResidency.markCharacterReleased(entry.id)
                        continue
                    }
                    workingSetResidency.markCharacterHydrated(entry.id)
                    workingSetResidency.reconcileConversationResidency(
                        entry.value,
                    )
                }
                selectedCharID.set(
                    selected === null
                        ? -1
                        : current.characters.findIndex(
                              (character) => character.chaId === selected,
                          ),
                )
            }
        },
        shouldHydrateFullCharacter() {
            return !workingSetResidency.allowsEviction
        },
        canReleaseConversation(character, conversationId, nextConversationId) {
            return workingSetResidency.canReleaseConversation(
                character,
                conversationId,
                nextConversationId,
            )
        },
        canUseWindowedSelectedConversation() {
            return workingSetResidency.allowsEviction
        },
        isConversationOperationActive() {
            return get(doingChat)
        },
        captureWorkingSetDatabase() {
            return getDatabase()
        },
        onPluginStorageChanged(owner) {
            notifyPluginStorageOwnerChanged(owner)
        },
        onPluginDeviceStorageChanged(owner) {
            invalidatePluginDeviceKeyspaces(owner)
        },
        getGeneratingConversations: () => generatingConversations.snapshot(),
        subscribeConversationOperationActive(listener) {
            return doingChat.subscribe(listener)
        },
        conversationViewportRowBudget: getRuntimePerformanceBudgets().chatMountedMessageBudget,
        canActivateWorkingSet() {
            return !get(doingChat)
        },
        canDeactivateWorkingSet() {
            return !get(doingChat)
        },
        canDeactivateCharacter(id) {
            const character = getDatabase().characters.find((candidate) => candidate.chaId === id)
            return !character?.chats.some((chat) => chat.isStreaming || isConversationStreaming(chat.id))
        },
        releaseInactiveCharacter(id) {
            const database = getDatabase()
            if (!workingSetResidency.canReleaseCharacterToCatalog(database, id)) return
            // A released character has no chats loaded, so views of the
            // selection must leave it in the same update that releases it.
            if (database.characters[get(selectedCharID)]?.chaId === id) selectedCharID.set(-1)
            workingSetResidency.releaseCharacterToCatalog(database, id)
        },
    }
}

export interface ProductionRuntimeConfiguration {
    officialPublisher: OfficialRevisionPublisher | null
    onLocalRevision?: (revision: DataRevision) => void
    onFlushPromise?: (promise: Promise<void> | null) => void
    onBackgroundError?: (error: unknown) => void
    projectWorkingSet?(
        database: Database,
        selectedCharacterId: string | null,
        selectedConversationId: string | null,
        activeCharacterIds?: ReadonlySet<string>,
        forceScalableProjection?: boolean,
    ): Database
}

const productionConfiguration: ProductionRuntimeConfiguration = {
    officialPublisher: null,
}
let productionRuntime: PersistentDataRuntime | null = null
const workingSetRefreshRevision = writable<DataRevision | null>(null)
const destructiveReplacementActive = writable(false)
const localSaveFailure = writable<unknown | null>(null)
export const persistentLocalSaveFailure = readonly(localSaveFailure)
export const persistentWorkingSetRefreshRevision = readonly(workingSetRefreshRevision)
export const persistentWorkingSetInputBlocked = derived(
    [destructiveReplacementActive, workingSetRefreshRevision],
    ([active, revision]) => active || revision !== null,
)

export function configurePersistentDataRuntime(
    configuration: Partial<ProductionRuntimeConfiguration>,
): void {
    Object.assign(productionConfiguration, configuration)
}

export function getPersistentDataRuntime(): PersistentDataRuntime {
    if (!productionRuntime) {
        const store = getPersistentDataStore()
        productionRuntime = createPersistentDataRuntime({
            store,
            state: createProductionStateAdapter({ presets: () => productionRuntime! }),
            getOfficialPublisher: () => productionConfiguration.officialPublisher,
            onLocalRevision: (revision) => {
                productionConfiguration.onLocalRevision?.(revision)
                notifyLocalPersistentRevision(revision)
            },
            onFlushPromise: (promise) => productionConfiguration.onFlushPromise?.(promise),
            onBackgroundError: (error) => productionConfiguration.onBackgroundError?.(error),
            onLocalSaveFailure: (error) => localSaveFailure.set(error),
            onWorkingSetRefreshRequired: (revision) => workingSetRefreshRevision.set(revision),
            onDestructiveReplacementFenceChanged: (active) => destructiveReplacementActive.set(active),
            prepareDatabase: prepareDatabaseForPersistence,
            prepareRoot: (root) => preparePersistentRootForWorkingSet(root),
            diagnostics: generationDiagnostics,
            deletedCharacterAssets: {
                collectConversationKeys: collectCharacterConversationAssetKeys,
                cleanup: (keys, startedAtMs) =>
                    scheduleDeletedOwnerAssetCleanup(keys, startedAtMs, 'deleted-owner-assets', assetAliasCleanupTarget),
            },
            // The tokenizer imports the request and plugin modules, which import this one.
            forgetStrongBans: (texts) => void import('../tokenizer')
                .then(({ forgetStrongBan }) => { for (const text of texts) forgetStrongBan(text) })
                .catch((error) => console.error('Strong ban cleanup failed', error)),
        })
    }
    return productionRuntime
}

/** The production save queue and write gate, for an asset alias cleanup. */
export const assetAliasCleanupTarget = (): AssetAliasCleanupTarget => ({
    runtime: getPersistentDataRuntime(),
    gate: getPersistentStorageAuthority().gate,
})

export const initializeActiveWorkingSet = (database: Database): Promise<void> =>
    getPersistentDataRuntime().initializeActiveWorkingSet(database)
export const refreshActiveWorkingSetFromStore = (revision: DataRevision): Promise<CommittedApplyOutcome> =>
    getPersistentDataRuntime().refreshActiveWorkingSetFromStore(revision)
export const retryCommittedWorkingSetRefresh = async (): Promise<CommittedApplyOutcome | null> => {
    const runtime = getPersistentDataRuntime()
    return retryCommittedWorkingSetRefreshWithContinuation(
        runtime,
        productionConfiguration.onBackgroundError,
    )
}
export const assertPersistentMutationAllowed = (expectedAuthorityEpoch?: number): void =>
    getPersistentDataRuntime().assertPersistentMutationAllowed(expectedAuthorityEpoch)
export const getPersistentStorageAuthorityEpoch = (): number =>
    getPersistentDataRuntime().getStorageAuthorityEpoch()
export const markPersistentDataDirty = (estimatedBytes: number): void =>
    getPersistentDataRuntime().markPersistentDataDirty(estimatedBytes)
export const flushPendingData = (reason: string): Promise<void> =>
    getPersistentDataRuntime().flushPendingData(reason)
export const flushPendingDataLocally = (reason: string): Promise<void> =>
    getPersistentDataRuntime().flushPendingDataLocally(reason)
export const flushPendingDataLocallyForCheckpoint = (reason: string, untilSettled?: boolean): Promise<boolean> =>
    getPersistentDataRuntime().flushPendingDataLocallyForCheckpoint(reason, untilSettled)
export const capturesImmutableCharacters = (): boolean =>
    getPersistentDataRuntime().capturesImmutableCharacters()
export const pendingConversationMutationDiagnostics = (): { pendingEvents: number; unacknowledgedMs?: number } =>
    getPersistentDataRuntime().pendingConversationMutationDiagnostics()
export const acknowledgeGenerationCompletion = async (expectedAuthorityEpoch?: number): Promise<void> => {
    const runtime = getPersistentDataRuntime()
    const authorityEpoch = expectedAuthorityEpoch ?? runtime.getStorageAuthorityEpoch()
    await runtime.acknowledgeGenerationCompletion(authorityEpoch)
    runtime.assertPersistentMutationAllowed(authorityEpoch)
    notifyLocalPersistentRevision(runtime.revision, 'generation-complete')
}
export const drainDeferredLwwReceives = async (expectedAuthorityEpoch?: number): Promise<void> => {
    const runtime = getPersistentDataRuntime()
    const authorityEpoch = expectedAuthorityEpoch ?? runtime.getStorageAuthorityEpoch()
    await runtime.drainLwwDeferred(authorityEpoch)
    runtime.assertPersistentMutationAllowed(authorityEpoch)
}
export const commitCharacterAddition = (
    request: CharacterAdditionRequest,
    reason: string,
): Promise<void> => getPersistentDataRuntime().commitCharacterAddition(request, reason)
export const activateCharacter = (
    id: string,
    options?: CharacterActivationOptions,
): Promise<boolean> => {
    // An archived character has no detail to hydrate, so selection stops here
    // instead of failing inside the read.
    const member = getDatabase().characters.find((candidate) => candidate.chaId === id)
    if (member && isArchivedCharacter(member)) return Promise.resolve(false)
    return getPersistentDataRuntime().activateCharacter(id, options)
}

export const activateConversation = (id: string): Promise<boolean> =>
    getPersistentDataRuntime().activateConversation(id)
export const getActiveConversationSession = (): ActiveConversationSession | null =>
    getPersistentDataRuntime().getActiveConversationSession()
export const getSelectedConversationMode = (): 'complete' | 'windowed' | null =>
    getPersistentDataRuntime().getSelectedConversationMode()
export const getActiveConversationViewportSource = (): ConversationViewportSource | null =>
    getPersistentDataRuntime().getActiveConversationViewportSource()
export const subscribeActiveConversationViewportSource = (
    listener: ActiveConversationViewportSourceListener,
): (() => void) => getPersistentDataRuntime().subscribeActiveConversationViewportSource(listener)
export const captureSelectedConversationTarget = (): SelectedConversationTarget | null =>
    getPersistentDataRuntime().captureSelectedConversationTarget()
export const captureSelectedConversationAuthority = ():
    WindowedConversationPersistenceAuthority | null =>
    getPersistentDataRuntime().captureSelectedConversationAuthority()
export const recordSelectedCharacterLastInteraction = (
    authority: WindowedConversationPersistenceAuthority,
    before: number | undefined,
    after: number,
): boolean => getPersistentDataRuntime().recordSelectedCharacterLastInteraction(authority, before, after)
export const acquireCompleteConversation = (
    reason: string,
    target?: SelectedConversationTarget | null,
    assertPublicationAllowed?: () => void,
): Promise<CompleteConversationLease> =>
    getPersistentDataRuntime().acquireCompleteConversation(reason, target, assertPublicationAllowed)
export const captureWindowedConversationMutationController = (
    target: SelectedConversationTarget,
    chat: Chat,
    absoluteStartIndex: number,
): WindowedConversationMutationController | null =>
    getPersistentDataRuntime().captureWindowedConversationMutationController(
        target,
        chat,
        absoluteStartIndex,
    )
export const editWindowedChatList = (
    target: SelectedConversationTarget,
    edit: (character: character) => string | null | false,
): WindowedChatListEditResult =>
    getPersistentDataRuntime().editWindowedChatList(target, edit)
export const tryDemoteSelectedConversation = (
    target?: SelectedConversationTarget | null,
): boolean => getPersistentDataRuntime().tryDemoteSelectedConversation(target)
export const refreshSelectedConversationAfterReplacement = (
    target: SelectedConversationTarget,
    expectedSession: ActiveConversationSession,
): boolean => getPersistentDataRuntime().refreshSelectedConversationAfterReplacement(
    target,
    expectedSession,
)
export const invalidateActiveConversationSession = (): void =>
    getPersistentDataRuntime().invalidateActiveConversationSession()
export const peekActiveConversationSession = (): ActiveConversationSession | null =>
    productionRuntime?.getActiveConversationSession() ?? null
export const deactivateActiveWorkingSet = (): Promise<boolean> =>
    getPersistentDataRuntime().deactivateActiveWorkingSet()
export const reconcilePersistentActiveCharacterIds = (
    database: Database,
    selectedCharacterId: string | null,
): ReadonlySet<string> => getPersistentDataRuntime().reconcileActiveCharacterIds(
    database,
    selectedCharacterId,
)
export const getPersistentNavigationGeneration = (): number =>
    getPersistentDataRuntime().getNavigationGeneration()
export const fencePersistentNavigation = (): number =>
    getPersistentDataRuntime().fenceNavigation()
export const invalidatePersistentNavigation = (): void =>
    getPersistentDataRuntime().invalidateNavigation()
export const replacePersistentDatabase = (
    database: Database,
    reason: string,
    options?: PersistentReplacementOptions,
): Promise<CommittedApplyOutcome> => getPersistentDataRuntime().replacePersistentDatabase(database, reason, options)
export const mutatePersistentPluginStorage = (
    reason: string,
    mutations: readonly PluginStorageMutation[],
    check?: PluginStorageWriteCheck,
): Promise<void> => getPersistentDataRuntime().mutatePersistentPluginStorage(reason, mutations, check)
export const mutatePersistentPresets = (
    reason: string,
    mutate: PersistentPresetMutation,
    bodies?: PresetBodyScope,
): Promise<void> => getPersistentDataRuntime().mutatePersistentPresets(reason, mutate, bodies)
export const appendPersistentRootModule = (
    input: import('./saveCoordinator').PersistentRootModuleAppend,
    signal?: AbortSignal,
): Promise<void> => getPersistentDataRuntime().appendPersistentRootModule(
    'native-risum-import',
    input,
    signal,
)
export const mutatePersistentCharacterDetail = <Order extends boolean = false>(
    characterId: string,
    reason: string,
    mutate: PersistentCharacterDetailMutation<Order>,
    options?: PersistentCharacterDetailOptions<Order>,
): Promise<boolean> => getPersistentDataRuntime().mutatePersistentCharacterDetail(
    characterId,
    reason,
    mutate,
    options,
)
/**
 * Edits fields of a character's own record (outside its chats) without reading any of its
 * conversations, then writes the stored fields to the in-memory character, except fields edited
 * in memory meanwhile. Resolves false when the store holds no such character.
 */
export const mutateCharacterDetailFields = (
    characterId: string,
    reason: string,
    mutate: CharacterDetailFieldsMutation,
): Promise<boolean> => getPersistentDataRuntime().mutateCharacterDetailFields(
    characterId,
    reason,
    mutate,
    () => {
        const current = getDatabase().characters.find((value) => value.chaId === characterId)
        // A stub holds only catalog fields; it takes the rest from the store when it is loaded.
        return current && !isWorkingSetCharacterStub(current) ? current : undefined
    },
)
export const deletePersistentCharacters = (
    characterIds: readonly string[],
    reason: string,
): Promise<number> => getPersistentDataRuntime().deletePersistentCharacters(
    characterIds,
    reason,
)
export const replacePersistentCompleteCharacter = (
    characterId: string,
    reason: string,
    mutate: PersistentCompleteCharacterMutation,
    options?: PersistentScopedReplacementOptions,
): Promise<boolean> => getPersistentDataRuntime().replacePersistentCompleteCharacter(
    characterId,
    reason,
    mutate,
    options,
)
export const replacePersistentConversation = (
    characterId: string,
    conversationId: string,
    reason: string,
    replacement: Chat,
    options?: PersistentScopedReplacementOptions,
): Promise<boolean> => getPersistentDataRuntime().replacePersistentConversation(
    characterId,
    conversationId,
    reason,
    replacement,
    options,
)
export const upsertPersistentCompleteCharacter = (
    characterId: string,
    reason: string,
    createOrMutate: PersistentCompleteCharacterUpsert,
    options?: PersistentCompleteCharacterUpsertOptions,
): Promise<boolean> => getPersistentDataRuntime().upsertPersistentCompleteCharacter(
    characterId,
    reason,
    createOrMutate,
    options,
)
export const readPersistentCharacterDetail = (
    characterId: string,
    reason: string,
): Promise<CharacterDetail | null> => getPersistentDataRuntime().readPersistentCharacterDetail(
    characterId,
    reason,
)
export const readPersistentCompleteCharacter = (
    characterId: string,
    reason: string,
): Promise<CompleteCharacter | null> => getPersistentDataRuntime().readPersistentCompleteCharacter(
    characterId,
    reason,
)
export const readPersistentConversation = (
    characterId: string,
    conversationId: string,
    reason: string,
): Promise<Chat | null> => getPersistentDataRuntime().readPersistentConversation(
    characterId,
    conversationId,
    reason,
)
export const readPersistentConversationAt = (
    characterId: string,
    orderedPosition: number,
    reason: string,
): Promise<Chat | null> => getPersistentDataRuntime().readPersistentConversationAt(
    characterId,
    orderedPosition,
    reason,
)
export const readPersistentSelectedConversation = (
    characterId: string,
    reason: string,
): Promise<PersistentSelectedConversation | null> =>
    getPersistentDataRuntime().readPersistentSelectedConversation(characterId, reason)
export const readPersistentSelectedConversationWindow = (
    characterId: string,
    count: number,
    offset: number,
    reason: string,
    signal?: AbortSignal,
): Promise<PersistentSelectedConversationWindow | null> => {
    const runtime = getPersistentDataRuntime()
    return readPinnedSelectedConversationWindow({
        store: runtime.store,
        flushPendingData: (readReason) => runtime.flushPendingData(readReason),
        getNavigationGeneration: () => runtime.getNavigationGeneration(),
    }, {
        characterId,
        count,
        offset,
        reason,
        signal,
    })
}
export const capturePersistentMutationToken = (
    reason: string,
    options?: { publishOfficial?: boolean },
): Promise<PersistentMutationToken> =>
    getPersistentDataRuntime().capturePersistentMutationToken(reason, options)
export const acquireDestructiveReplacementFence = (
    expected: PersistentMutationToken,
): Promise<PersistentDestructiveReplacementFence> =>
    getPersistentDataRuntime().acquireDestructiveReplacementFence(expected)
export const acquireCommittedWorkingSetRefreshFence =
(): Promise<PersistentDestructiveReplacementFence> =>
    getPersistentDataRuntime().acquireCommittedWorkingSetRefreshFence()
export const materializePersistentDatabaseSnapshot = (reason: string): Promise<Database> =>
    getPersistentDataRuntime().materializePersistentDatabaseSnapshot(reason)
export const materializePersistentDatabaseSnapshotWithRevision = (
    reason: string,
    options?: PersistentDatabaseMaterializationOptions,
): Promise<PersistentDatabaseSnapshot> =>
    getPersistentDataRuntime().materializePersistentDatabaseSnapshotWithRevision(reason, options)

export const releaseInactiveWorkingSet = (
    canRelease?: () => boolean | Promise<boolean>,
    isCurrent?: () => boolean,
): Promise<boolean> => getPersistentDataRuntime().releaseInactiveWorkingSet(
    canRelease,
    isCurrent,
)

export const publishCurrentOfficialRevision = (): Promise<void> =>
    getPersistentDataRuntime().publishCurrentOfficialRevision()

export const hasPendingOfficialPublication = (): boolean =>
    getPersistentDataRuntime().hasPendingOfficialPublication()

export const getPersistentRevision = (): DataRevision => getPersistentDataRuntime().revision
export const adoptObservedRevision = (revision: DataRevision) => getPersistentDataRuntime().adoptObservedRevision(revision)
export const applyPersistentLwwReceive = (request: LwwStageReceive): Promise<LwwApplyResult> => getPersistentDataRuntime().applyLwwReceive(request)
export const commitPersistentUnitIntent: PersistentDataRuntime['commitPersistentUnitIntent'] = (reason, mutations, conversations, wholeMessages, projectionObserver, check) =>
    getPersistentDataRuntime().commitPersistentUnitIntent(reason, mutations, conversations, wholeMessages, projectionObserver, check)
export const commitPreparedUnitIntent: PersistentDataRuntime['commitPreparedUnitIntent'] = (reason, prepare, applyToLive, lifecycle, write) =>
    getPersistentDataRuntime().commitPreparedUnitIntent(reason, prepare, applyToLive, lifecycle, write)
export const withPausedPersistentWrites = <T>(reason: string, operation: (token: PersistentMutationToken) => Promise<T>): Promise<T> => getPersistentDataRuntime().withPausedPersistentWrites(reason, operation)
export const withLiveConversationWrite: PersistentDataRuntime['withLiveConversationWrite'] = (reason, operation, saveFailed) =>
    getPersistentDataRuntime().withLiveConversationWrite(reason, operation, saveFailed)

export const beginActivatedLibraryGuard = (token: PersistentMutationToken) => getPersistentDataRuntime().beginActivatedLibraryGuard(token)

export const refreshActivatedLibraryUnderPause = (token: import("./saveCoordinator").PersistentMutationToken) => getPersistentDataRuntime().refreshActivatedLibraryUnderPause(token)
