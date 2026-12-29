import { language } from 'src/lang'
import {
    collectExactPluginStorageAssetReferences,
    isLegacyBackupAssetKey,
} from '../../drive/backupAssets'
import {
    listCharacterResources,
    listDatabaseRootResources,
} from '../../process/coldstorageData'
import {
    expandColdPayloads,
    importColdPluginStorage,
    type ColdItemRead,
} from '../../process/coldPayloadExpansion'
import type {
    AccountStorage,
    AccountWriteResult,
} from '../accountStorage'
import type { NativeFileJobOptions } from '../nativeFileJobs'
import {
    measuredTaskPercent,
    runWithDeferredMobileBackgroundTask,
    runWithMobileBackgroundTask,
    type MobileBackgroundTask,
} from '../../mobileBackgroundTask'
import type { BlobStore } from '../blobStore'
import type { Database } from '../database.svelte'
import type {
    DataRevision,
    PersistentDataStore,
    PersistentRevisionLease,
} from '../persistentDataStore'
import {
    assertPinnedRevision,
    iteratePinnedCharacters,
    iteratePinnedConversations,
    releasePersistentRevisionLease,
} from '../persistentRecordIterator'
import { noRestoreLosses, restoreLossWarnings, type RestoreLosses } from '../restoreLosses'
import { decodeRisuSave } from '../risuSave'
import { prepareExternalDatabaseImport } from '../upstreamImport'
import { deriveEffectiveAppearanceMirrors, prepareImportedAppearanceState } from '../../gui/appearancePresets'
import {
    streamRisuSaveFromLease,
    withPinnedRisuSaveExport,
} from '../risuSaveStoreAdapter'
import { iterateRootMembers, readRootSelection, type ScopedPersistentDataStore, type ScopedRevisionReader } from '../storeSelectors'
import {
    canonicalJson,
    type OfficialRevisionPublisher,
    type PinnedPublication,
} from '../saveCoordinator'
import type { OfficialAssetLedger } from './officialAssetLedger'
import { officialAccountSnapshotCapability } from './types'

export class ColdPayloadUnavailableError extends Error {
    constructor(readonly unavailableCount: number) {
        super('Official snapshot cold payloads are unavailable')
        this.name = 'ColdPayloadUnavailableError'
    }
}

export interface OfficialPublicationOptions {
    signal?: AbortSignal
    userInitiated?: boolean
    onStatus?: NativeFileJobOptions['onStatus']
    onProgress?(completed: number, total: number): void
}

const databaseKey = 'database/database.bin'

export interface OfficialColdStorageTransport {
    readRemote(key: string, signal?: AbortSignal): Promise<ColdItemRead>
}

/** Counts of data the restore leaves out, for the replacement confirmation. */
export interface OfficialRestoreOmissions extends RestoreLosses {
    pluginStorage: number
    oversizedPluginStorage: number
}

export function officialRestoreWarnings(omissions?: OfficialRestoreOmissions): string[] {
    if (!omissions) return []
    const texts = language.portableBackup.omittedRestoreData
    return [
        ...restoreLossWarnings(omissions),
        ...(omissions.pluginStorage ? [texts.pluginStorage(omissions.pluginStorage)] : []),
        ...(omissions.oversizedPluginStorage ? [texts.oversizedPluginStorage(omissions.oversizedPluginStorage)] : []),
    ]
}

export interface OfficialAssociationRecord {
    revision: DataRevision
    databaseFingerprint: string
    syncedAt?: number
}

export interface OfficialRecoveredPublication extends OfficialAssociationRecord {
    accountId: string
}

export interface OfficialAssociationMarkers {
    load(accountId: string): OfficialAssociationRecord | null
    save(accountId: string, record: OfficialAssociationRecord): void
}

export type OfficialSyncConflictChoice = 'keep-local' | 'load-remote'

export interface OfficialSyncConflictContext {
    remote: Database
    syncedAt: number | null
}

export interface OfficialSyncConflictBackupInput {
    side: 'local' | 'remote'
    bytes: Uint8Array
    characterCount: number
}

export interface OfficialSyncConflictHandler {
    resolve(context: OfficialSyncConflictContext): Promise<OfficialSyncConflictChoice>
    backup(input: OfficialSyncConflictBackupInput): Promise<void>
}

export interface OfficialAccountSnapshotDependencies {
    store: PersistentDataStore
    resolveBlobs(): Promise<BlobStore>
    account: Pick<AccountStorage, 'readItem' | 'writeItem'>
    cold: OfficialColdStorageTransport
    prepareCandidate(database: Database): Promise<Database>
    /** Asks before a web restore leaves data out; a decline leaves the library unchanged. */
    confirmOmissions?(omissions: OfficialRestoreOmissions): Promise<boolean>
    /** Explicit native restores use the runtime's confirmed and fenced replacement path. */
    restoreCandidate?(
        database: Database,
        expectedRevision: DataRevision,
        signal?: AbortSignal,
        omissions?: OfficialRestoreOmissions,
    ): Promise<{ revision: DataRevision }>
    markPublished(revision: DataRevision): Promise<void> | void
    ledger: OfficialAssetLedger
    /** Persists the published association so a restart can tell local from remote progress. */
    association?: OfficialAssociationMarkers
    /** Decides diverged pulls and archives the overwritten side; absent means keep local. */
    conflict?: OfficialSyncConflictHandler
    now?(): number
    nativeDatabasePublisher?: OfficialNativeDatabasePublisher
    nativeAssetPublisher?: OfficialNativeAssetPublisher
    /** Native identity comes from the authenticated vault session, never a restored root. */
    getAccountId?(): string | null
    flushPublicationMetadata?(): Promise<void>
}

export interface OfficialNativeDatabasePublicationInput {
    revision: DataRevision
    accountId: string
    lease: PersistentRevisionLease
    resourceReplacements: Readonly<Record<string, string>>
    /** The publication's background task, whose signal also ends when the platform ends the task. */
    background: MobileBackgroundTask
    onStatus?: NativeFileJobOptions['onStatus']
}

export interface OfficialNativeDatabasePublicationReceipt {
    databaseFingerprint: string
    acknowledge(): Promise<void>
    completeReload(): Promise<void>
}

export type OfficialNativeDatabasePublisher = (
    input: OfficialNativeDatabasePublicationInput,
) => Promise<OfficialNativeDatabasePublicationReceipt | null>

export interface OfficialNativeAssetPublicationInput {
    accountId: string
    lease: PersistentRevisionLease
    assets: readonly { key: string; localKey: string }[]
    /** The publication's background task, whose signal also ends when the platform ends the task. */
    background: MobileBackgroundTask
    /** Throws once the publication no longer belongs to the signed-in account. */
    guard(): Promise<void>
    /** The account now holds `key` under `replacementKey`. */
    written(key: string, replacementKey: string): void
}

/** Resolves true once every asset is written, or false to leave them all to the web path. */
export type OfficialNativeAssetPublisher = (
    input: OfficialNativeAssetPublicationInput,
) => Promise<boolean>

export type OfficialPullResult =
    | { kind: 'missing' }
    | { kind: 'unchanged' }
    | { kind: 'kept-local'; conflict: boolean }
    | { kind: 'activated'; revision: DataRevision }
    /** The user declined a restore that leaves data out. Nothing changed. */
    | { kind: 'declined' }

interface PinnedAsset {
    key: string
    /** The local blob key holding this asset's payload. */
    localKey: string
    /** The key the account already holds this asset under, or null when it must be uploaded. */
    publishedAs: string | null
}

function isOfficialAssetKey(key: string): boolean {
    return isLegacyBackupAssetKey(key)
}

function normalizeLegacyAssetKey(key: string): string {
    return key.replace(/\\/g, '/')
}

function addOfficialAssets(target: Set<string>, values: readonly string[]): void {
    for (const key of values) {
        if (isOfficialAssetKey(key)) target.add(key)
    }
}

async function fingerprintDatabase(bytes: Uint8Array): Promise<string> {
    const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes as BufferSource)
    return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, '0')).join('')
}

function throwIfAborted(signal?: AbortSignal): void {
    if (!signal?.aborted) return
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError')
}

/** Which keys hold a local payload, in one batch where the store offers it. */
async function statKeys(blobs: BlobStore, keys: readonly string[], signal?: AbortSignal): Promise<boolean[]> {
    throwIfAborted(signal)
    if (keys.length === 0) return []
    if (blobs.statMany) {
        const found = await blobs.statMany(keys)
        throwIfAborted(signal)
        return found.map(Boolean)
    }
    const found: boolean[] = []
    for (const key of keys) {
        found.push(!!await blobs.stat(key))
        throwIfAborted(signal)
    }
    return found
}

function linkAbortSignals(signals: readonly (AbortSignal | undefined)[]): {
    signal: AbortSignal
    dispose(): void
} {
    const controller = new AbortController()
    const listeners: Array<{ signal: AbortSignal; listener: () => void }> = []
    for (const signal of signals) {
        if (!signal) continue
        if (signal.aborted) {
            controller.abort(signal.reason)
            break
        }
        const listener = () => controller.abort(signal.reason)
        signal.addEventListener('abort', listener, { once: true })
        listeners.push({ signal, listener })
    }
    return {
        signal: controller.signal,
        dispose() {
            for (const { signal, listener } of listeners) {
                signal.removeEventListener('abort', listener)
            }
        },
    }
}

function requireWriteSuccess(result: AccountWriteResult, key: string): string {
    if (result.kind === 'auth-warning') {
        throw new Error(`Official account authorization warning while writing ${key}`)
    }
    if (!result.replacementKey) {
        throw new Error(`Official account write returned no key for ${key}`)
    }
    return result.replacementKey
}

function validateCandidate(value: unknown): asserts value is Database {
    if (!value || typeof value !== 'object' || !Array.isArray((value as Database).characters)) {
        throw new Error('Invalid official database snapshot')
    }
    for (const character of (value as Database).characters) {
        if (
            !character
            || typeof character !== 'object'
            || typeof character.chaId !== 'string'
            || !character.chaId
            || !Array.isArray(character.chats)
        ) {
            throw new Error('Invalid character in official database snapshot')
        }
    }
}

export function createOfficialAssociationMarkers(storage: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
}): OfficialAssociationMarkers {
    const storageKey = (accountId: string) => `officialAssociation:${accountId}`
    return {
        load(accountId) {
            const raw = storage.getItem(storageKey(accountId))
            if (!raw) return null
            try {
                const parsed = JSON.parse(raw) as Partial<OfficialAssociationRecord>
                if (
                    typeof parsed?.revision !== 'number'
                    || typeof parsed?.databaseFingerprint !== 'string'
                ) {
                    return null
                }
                return {
                    revision: parsed.revision,
                    databaseFingerprint: parsed.databaseFingerprint,
                    syncedAt: typeof parsed.syncedAt === 'number' ? parsed.syncedAt : undefined,
                }
            } catch {
                return null
            }
        },
        save(accountId, record) {
            try {
                storage.setItem(storageKey(accountId), JSON.stringify(record))
            } catch (error) {
                console.error('Failed to persist the official sync association', error)
            }
        },
    }
}

export async function collectPinnedReferences(reader: ScopedRevisionReader, signal?: AbortSignal): Promise<{
    accountId: string | undefined
    assets: string[]
}> {
    throwIfAborted(signal)
    const root = (await readRootSelection(reader, { fields: ['customBackground', 'userIcon', 'characterOrder', 'moduleFolders', 'account'] })).fields
    const assets = new Set<string>()
    addOfficialAssets(assets, listDatabaseRootResources({
        customBackground: root.customBackground,
        userIcon: root.userIcon,
    }))
    for (const field of ['modules', 'personas', 'appearancePresets'] as const) {
        for await (const member of iterateRootMembers(reader, field)) {
            throwIfAborted(signal)
            addOfficialAssets(assets, listDatabaseRootResources({ [field]: [member] }))
        }
    }
    addOfficialAssets(assets, listDatabaseRootResources({ characterOrder: root.characterOrder, moduleFolders: root.moduleFolders }))
    const pluginStorage = await reader.queryPluginStorage()
    assertPinnedRevision(reader.revision, pluginStorage.revision, 'Plugin storage catalog')
    for (const summary of pluginStorage.items) {
        throwIfAborted(signal)
        const value = await reader.readPluginStorage(summary.owner, summary.key)
        if (!value) throw new Error(`Missing plugin storage value for ${summary.key}`)
        assertPinnedRevision(
            reader.revision,
            value.revision,
            `Plugin storage value ${summary.key}`,
        )
        addOfficialAssets(
            assets,
            collectExactPluginStorageAssetReferences(value.value),
        )
    }
    for await (const character of iteratePinnedCharacters(reader)) {
        throwIfAborted(signal)
        const detail = {
            ...character.detail,
            chats: [],
        } as Database['characters'][number]
        addOfficialAssets(assets, listCharacterResources(detail))
    }
    return {
        accountId: root.account?.id,
        assets: [...assets].sort(),
    }
}

async function concatenate(chunks: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
    const values: Uint8Array[] = []
    let size = 0
    for await (const chunk of chunks) {
        values.push(chunk)
        size += chunk.byteLength
    }
    const result = new Uint8Array(size)
    let offset = 0
    for (const value of values) {
        result.set(value, offset)
        offset += value.byteLength
    }
    return result
}

class OfficialPinnedPublication implements PinnedPublication {
    private readonly replacements = new Map<string, string>()
    private databaseBytes: Uint8Array | null = null
    private databaseFingerprint: string | null = null
    private released = false
    private disposed = false
    private published = false
    private publicationCommitted = false
    private nativeReceipt: OfficialNativeDatabasePublicationReceipt | null = null
    private markedPublished = false
    private associationApplied = false
    private metadataFlushed = false
    private acknowledged = false
    private reloadCompleted = false
    private nativeLeaseNeedsRefresh = false
    private inFlight: Promise<void> | null = null
    private readonly disposalController = new AbortController()

    constructor(
        private readonly revision: DataRevision,
        private lease: PersistentRevisionLease,
        private readonly blobs: BlobStore,
        private readonly assets: readonly PinnedAsset[],
        private readonly accountId: string | undefined,
        private readonly dependencies: OfficialAccountSnapshotDependencies,
        private readonly options: OfficialPublicationOptions,
        private readonly onPublished: (
            revision: DataRevision,
            databaseFingerprint: string,
        ) => void,
    ) {
        for (const asset of assets) {
            if (asset.publishedAs !== null) this.replacements.set(asset.key, asset.publishedAs)
        }
    }

    async publish(signal?: AbortSignal): Promise<void> {
        if (this.disposed) throw new Error('Official publication has been disposed')
        if (this.published) return
        if (this.inFlight) return this.inFlight
        const linked = linkAbortSignals([this.disposalController.signal, signal])
        this.inFlight = this.publishOnce(linked.signal).finally(() => {
            linked.dispose()
            this.inFlight = null
        })
        return this.inFlight
    }

    private assertAccountCurrent(): void {
        if (this.dependencies.getAccountId && this.dependencies.getAccountId() !== this.accountId) {
            throw new Error('Official account session changed before publication')
        }
    }
    /**
     * One background task covers the assets and the database. A save starts an automatic publication,
     * so it is protected only if the app leaves the screen while it runs.
     */
    private publishOnce(signal: AbortSignal): Promise<void> {
        const held = (background: MobileBackgroundTask) => this.publishHeld(background, background.signal ?? signal)
        return this.options.userInitiated
            ? runWithMobileBackgroundTask('sync', held, signal, true)
            : runWithDeferredMobileBackgroundTask('sync', held, signal)
    }

    private async publishHeld(background: MobileBackgroundTask, signal: AbortSignal): Promise<void> {
        if (this.publicationCommitted) return this.finalizePublication()
        this.assertAccountCurrent()
        const uploads = this.assets.filter(asset => !this.replacements.has(asset.key))
        let completed = 0
        const record = (key: string, replacementKey: string) => {
            this.replacements.set(key, replacementKey)
            this.dependencies.ledger.record(key, replacementKey)
            completed += 1
            this.options.onProgress?.(completed, uploads.length)
            background.progress(measuredTaskPercent(completed, uploads.length))
        }
        this.options.onProgress?.(completed, uploads.length)
        if (uploads.length > 0 && this.dependencies.nativeAssetPublisher && this.accountId) {
            await this.refreshNativeLeaseIfNeeded()
            this.assertAccountCurrent()
            await this.dependencies.nativeAssetPublisher({
                accountId: this.accountId,
                lease: this.lease,
                assets: uploads.map(({ key, localKey }) => ({ key, localKey })),
                background,
                guard: async () => this.assertAccountCurrent(),
                // The ledger follows the signed-in account, so a write settled after a switch is not recorded.
                written: (key, replacementKey) => {
                    this.assertAccountCurrent()
                    record(key, replacementKey)
                },
            })
        }
        for (const asset of uploads) {
            if (this.replacements.has(asset.key)) continue
            throwIfAborted(signal)
            const bytes = await this.blobs.read(asset.localKey)
            throwIfAborted(signal)
            if (!bytes) throw new Error(`Missing pinned asset payload: ${asset.key}`)
            this.assertAccountCurrent()
            const result = await this.dependencies.account.writeItem(asset.key, bytes, { signal, accountId: this.accountId })
            this.assertAccountCurrent()
            record(asset.key, requireWriteSuccess(result, asset.key))
            throwIfAborted(signal)
        }

        const replacementRecord = Object.fromEntries(this.replacements)
        throwIfAborted(signal)
        if (this.dependencies.nativeDatabasePublisher && this.accountId) {
            if (!this.dependencies.flushPublicationMetadata) {
                throw new Error('Native official publication metadata flush is not configured')
            }
            await this.dependencies.flushPublicationMetadata()
            throwIfAborted(signal)
            await this.refreshNativeLeaseIfNeeded()
            this.assertAccountCurrent()
            let receipt: OfficialNativeDatabasePublicationReceipt | null
            try {
                receipt = await this.dependencies.nativeDatabasePublisher({
                    revision: this.revision,
                    accountId: this.accountId,
                    lease: this.lease,
                    resourceReplacements: replacementRecord,
                    background,
                    onStatus: this.options.onStatus,
                })
            } catch (error) {
                this.nativeLeaseNeedsRefresh = true
                throw error
            }
            if (receipt) {
                this.nativeReceipt = receipt
                this.databaseFingerprint = receipt.databaseFingerprint
                this.publicationCommitted = true
                return this.finalizePublication()
            }
        }

        this.databaseBytes ??= await concatenate(streamRisuSaveFromLease(this.lease, {
            replaceResources: replacementRecord,
        }))
        throwIfAborted(signal)
        this.databaseFingerprint ??= await fingerprintDatabase(this.databaseBytes)
        this.assertAccountCurrent()
        const result = await this.dependencies.account.writeItem(
            databaseKey,
            this.databaseBytes,
            { signal, accountId: this.accountId },
        )
        requireWriteSuccess(result, databaseKey)
        this.publicationCommitted = true
        return this.finalizePublication()
    }

    private async refreshNativeLeaseIfNeeded(): Promise<void> {
        if (!this.nativeLeaseNeedsRefresh) return
        const previous = this.lease
        const fresh = await this.dependencies.store.acquireRevision(this.revision)
        try {
            await releasePersistentRevisionLease(previous)
        } catch (error) {
            try {
                await releasePersistentRevisionLease(fresh)
            } catch {}
            throw error
        }
        this.lease = fresh
        this.nativeLeaseNeedsRefresh = false
    }

    private async finalizePublication(): Promise<void> {
        if (!this.databaseFingerprint) {
            throw new Error('Official publication completed without a database fingerprint')
        }
        if (!this.markedPublished) {
            await this.dependencies.markPublished(this.revision)
            this.markedPublished = true
        }
        if (!this.associationApplied) {
            this.onPublished(this.revision, this.databaseFingerprint)
            this.associationApplied = true
        }
        if (this.nativeReceipt) {
            if (!this.dependencies.flushPublicationMetadata) {
                throw new Error('Native official publication metadata flush is not configured')
            }
            if (!this.metadataFlushed) {
                await this.dependencies.flushPublicationMetadata()
                this.metadataFlushed = true
            }
            if (!this.acknowledged) {
                await this.nativeReceipt.acknowledge()
                this.acknowledged = true
            }
        }
        await this.release()
        if (this.nativeReceipt && !this.reloadCompleted) {
            await this.nativeReceipt.completeReload()
            this.reloadCompleted = true
        }
        this.published = true
    }

    async dispose(): Promise<void> {
        if (this.disposed) return
        this.disposalController.abort(new DOMException('Publication disposed', 'AbortError'))
        if (this.inFlight) await this.inFlight.catch(() => undefined)
        await this.release()
        this.disposed = true
    }

    private async release(): Promise<void> {
        if (this.released) return
        await releasePersistentRevisionLease(this.lease)
        this.released = true
    }
}

export class OfficialAccountSnapshotAdapter implements OfficialRevisionPublisher {
    readonly capability = officialAccountSnapshotCapability
    private associatedAccountId: string | null = null
    private associatedProjection: OfficialAssociationRecord | null = null

    constructor(private readonly dependencies: OfficialAccountSnapshotDependencies) {}

    resetAccountAssociation(accountId: string | null): void {
        this.associatedAccountId = accountId
        this.associatedProjection = accountId
            ? this.dependencies.association?.load(accountId) ?? null
            : null
    }

    rememberNativeActivation(
        accountId: string,
        revision: DataRevision,
        databaseFingerprint: string,
    ): void {
        this.rememberAssociation(accountId, {
            revision,
            databaseFingerprint,
            syncedAt: this.stampTime(),
        })
    }

    async adoptPublishedRevision(publication: OfficialRecoveredPublication): Promise<void> {
        const store: ScopedPersistentDataStore = this.dependencies.store
        const root = await store.readRootSelection({ fields: ['account'] })
        const activeAccountId = this.resolveAccountId(root.fields.account?.id)
        if (activeAccountId !== publication.accountId) {
            throw new Error('Recovered official publication account does not match the active account')
        }
        if (root.revision < publication.revision) {
            throw new Error('Recovered official publication is newer than the local revision')
        }
        await this.dependencies.markPublished(publication.revision)
        this.rememberAssociation(publication.accountId, {
            revision: publication.revision,
            databaseFingerprint: publication.databaseFingerprint,
            syncedAt: this.stampTime(),
        })
    }

    private resolveAccountId(rootAccountId: string | undefined): string | undefined {
        return this.dependencies.getAccountId
            ? this.dependencies.getAccountId() ?? undefined
            : rootAccountId
    }

    private resolveAssociation(accountId: string | undefined): OfficialAssociationRecord | null {
        const resolvedAccountId = accountId ?? null
        if (resolvedAccountId !== this.associatedAccountId) {
            this.resetAccountAssociation(resolvedAccountId)
        }
        return this.associatedProjection
    }

    private rememberAssociation(
        accountId: string | undefined,
        record: OfficialAssociationRecord,
    ): void {
        this.associatedAccountId = accountId ?? null
        this.associatedProjection = record
        if (accountId) this.dependencies.association?.save(accountId, record)
    }

    private stampTime(): number {
        return this.dependencies.now?.() ?? Date.now()
    }

    async pin(revision: DataRevision, options: OfficialPublicationOptions = {}): Promise<PinnedPublication> {
        throwIfAborted(options.signal)
        const lease = await this.dependencies.store.acquireRevision(revision)
        try {
            const blobs = await this.dependencies.resolveBlobs()
            const references = await collectPinnedReferences(lease, options.signal)
            const accountId = this.resolveAccountId(references.accountId)
            if (this.dependencies.getAccountId && !accountId) {
                throw new Error('Native official account login is required')
            }
            const keys = [...new Set(references.assets)].sort()
            const published = keys.map(key => this.dependencies.ledger.publishedAs(key))
            const unpublished = keys.filter((_key, index) => published[index] === null)
            const present = await statKeys(blobs, unpublished, options.signal)
            const legacy = unpublished.filter((key, index) => !present[index] && normalizeLegacyAssetKey(key) !== key)
            const normalizedPresent = await statKeys(blobs, legacy.map(normalizeLegacyAssetKey), options.signal)
            const localKeys = new Map<string, string>()
            unpublished.forEach((key, index) => { if (present[index]) localKeys.set(key, key) })
            legacy.forEach((key, index) => { if (normalizedPresent[index]) localKeys.set(key, normalizeLegacyAssetKey(key)) })
            const assets: PinnedAsset[] = []
            keys.forEach((key, index) => {
                const publishedAs = published[index]
                if (publishedAs !== null) assets.push({ key, localKey: key, publishedAs })
                else if (localKeys.has(key)) assets.push({ key, localKey: localKeys.get(key)!, publishedAs: null })
            })

            return new OfficialPinnedPublication(
                revision,
                lease,
                blobs,
                assets,
                accountId,
                this.dependencies,
                options,
                (publishedRevision, databaseFingerprint) => {
                    this.rememberAssociation(accountId, {
                        revision: publishedRevision,
                        databaseFingerprint,
                        syncedAt: this.stampTime(),
                    })
                },
            )
        } catch (error) {
            try {
                await releasePersistentRevisionLease(lease)
            } catch {}
            throw error
        }
    }

    async pull(signal?: AbortSignal): Promise<OfficialPullResult> {
        throwIfAborted(signal)
        const store: ScopedPersistentDataStore = this.dependencies.store
        const localRoot = await store.readRootSelection({ fields: ['account'] })
        const expectedRevision = localRoot.revision
        const accountId = this.resolveAccountId(localRoot.fields.account?.id)
        const association = this.resolveAssociation(accountId)
        const result = await this.dependencies.account.readItem(databaseKey, { signal })
        throwIfAborted(signal)
        if (result.kind === 'missing') return { kind: 'missing' }
        const databaseFingerprint = await fingerprintDatabase(result.bytes)
        throwIfAborted(signal)
        let decoded: Database | null = null
        const losses = noRestoreLosses()
        // The account can hold the only copy a browser starts from, so a damaged character or chat
        // is left out and confirmed. An explicit restore stops at it, like the native one.
        const decodeOptions = { losses, skipDamaged: !this.dependencies.restoreCandidate }
        if (association && !this.dependencies.restoreCandidate) {
            const remoteChanged = association.databaseFingerprint !== databaseFingerprint
            if (!remoteChanged && association.revision === expectedRevision) {
                return { kind: 'unchanged' }
            }
            if (expectedRevision > association.revision) {
                const conflict = remoteChanged ? this.dependencies.conflict : undefined
                if (!conflict) return { kind: 'kept-local', conflict: remoteChanged }
                throwIfAborted(signal)
                const parsed = await decodeRisuSave(result.bytes, decodeOptions)
                validateCandidate(parsed)
                decoded = parsed
                const choice = await conflict.resolve({
                    remote: parsed,
                    syncedAt: association.syncedAt ?? null,
                })
                throwIfAborted(signal)
                if (choice === 'keep-local') {
                    await conflict.backup({
                        side: 'remote',
                        bytes: result.bytes,
                        characterCount: parsed.characters.length,
                    })
                    return { kind: 'kept-local', conflict: true }
                }
                await this.backupLocalRevision(conflict, expectedRevision)
            }
        }

        throwIfAborted(signal)
        if (!decoded) {
            const parsed = await decodeRisuSave(result.bytes, decodeOptions)
            validateCandidate(parsed)
            decoded = parsed
        }
        // Recover upstream edits before preparation fills absent settings with defaults.
        if (decoded.appearancePresets?.length) {
            prepareImportedAppearanceState(decoded)
            deriveEffectiveAppearanceMirrors(decoded)
        }
        const candidate = await this.dependencies.prepareCandidate(prepareExternalDatabaseImport(decoded, losses))
        validateCandidate(candidate)

        // Upstream account data can reference cold payloads. They become record bodies here,
        // because nothing downstream resolves a reference. Unresolved payloads prevent activation.
        throwIfAborted(signal)
        const readCold = (key: string) => this.dependencies.cold.readRemote(key, signal)
        const expansion = await expandColdPayloads(candidate, readCold)
        if (expansion.unavailableKeys.length > 0) {
            throw new ColdPayloadUnavailableError(expansion.unavailableKeys.length)
        }
        // A group stored cold is recognised only here.
        prepareExternalDatabaseImport(candidate, losses)
        // Plugin values that cannot be resolved are left out instead of blocking activation.
        const plugins = await importColdPluginStorage(candidate, readCold)
        const omissions: OfficialRestoreOmissions = { ...losses, pluginStorage: plugins.omitted, oversizedPluginStorage: plugins.tooLarge }
        const omitted = Object.values(omissions).reduce((sum, count) => sum + count, 0)
        if (omitted > 0 && !this.dependencies.restoreCandidate) {
            if (this.dependencies.confirmOmissions) {
                if (!await this.dependencies.confirmOmissions(omissions)) return { kind: 'declined' }
            } else {
                console.warn(`Official snapshot restore left out ${omitted} items`)
            }
        }

        // Referenced assets load lazily on use, matching the upstream client;
        // a missing one degrades that item instead of failing the whole pull.
        throwIfAborted(signal)
        const activated = this.dependencies.restoreCandidate
            ? await this.dependencies.restoreCandidate(candidate, expectedRevision, signal, omissions)
            : await this.dependencies.store.replaceFromDatabase(candidate, expectedRevision)
        this.rememberAssociation(this.dependencies.getAccountId ? accountId : candidate.account?.id ?? accountId, {
            revision: activated.revision,
            databaseFingerprint,
            syncedAt: this.stampTime(),
        })
        return { kind: 'activated', revision: activated.revision }
    }

    private async backupLocalRevision(
        conflict: OfficialSyncConflictHandler,
        revision: DataRevision,
    ): Promise<void> {
        await withPinnedRisuSaveExport(
            this.dependencies.store,
            { revision, mutationGeneration: 0 },
            async (pinned) => {
                const bytes = await pinned.collectBytes()
                const characterCount = await pinned.countCharacters()
                await conflict.backup({ side: 'local', bytes, characterCount })
            },
        )
    }
}
