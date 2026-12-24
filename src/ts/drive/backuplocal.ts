import { selectDomFiles } from '../storage/fileSelection'
import type { SelectedFileSlices } from '../storage/nativeFileSelection'
import { prepareExternalDatabaseImport } from '../storage/upstreamImport'
import { omitUnavailableColdData } from '../storage/unavailableColdData'
import { measuredTaskPercent, runWithMobileBackgroundTask, type MobileBackgroundTask } from '../mobileBackgroundTask'
import { BaseDirectory, open, writeFile } from "@tauri-apps/plugin-fs";
import { fetch as nativeFetch } from "@tauri-apps/plugin-http";
import localforage from "localforage";
import { alertError, alertNormal, alertWait, alertMd, alertCheckboxConfirm, alertActionConfirm } from "../alert";
import { hasLibraryCharacters } from "../storage/libraryCharacters";
import { LocalWriter, forageStorage } from "../globalApi.svelte";
import { resolveBlobStore } from "../storage/platformBlobStore";
import type { BlobStore } from "../storage/blobStore";
import {
    collectBackupAssetKeys,
    collectReferencedBackupInlays,
    decodeBackupInlayEntry,
    encodeBackupInlayEntry,
    getBackupInlayName,
    isBackupInlayEntryName,
    isLegacyBackupAssetKey,
    readBackupAsset,
    readLocalBackupAsset,
    scanPinnedBackupRecords,
    type BackupAssetLabel,
    type PinnedBackupReferences,
    writeBackupAsset,
} from "./backupAssets";
import { classifyPocketRisuEntry, PocketRisuInlayImporter } from "./pocketRisuBackup";
import { createLegacyBackupAttachments } from './legacyBackupAttachments';
import { isTauri, isTauriDesktop } from "src/ts/platform"
import { decodeRisuSave } from "../storage/risuSave";
import { noRestoreLosses, restoreLossCodes, restoreLossWarnings } from "../storage/restoreLosses";
import { relaunch } from "../desktopRelaunch";
import { decryptBuffer, encryptBuffer, sleep } from "../util";
import { hubURL } from "../characterCards";
import { language } from "src/lang";
import { getColdStorageBackupKey, isColdStorageBackupData, listColdDataKeys } from "../process/coldstorage.svelte";
import { getColdStorageAffectedCharacters } from "../process/coldstorageData";
import { coldItemFromMap, expandColdPayloads, importColdPluginStorage } from "../process/coldPayloadExpansion";
import { getPersistentDataRuntime, publishCurrentOfficialRevision, replacePersistentDatabase } from "../storage/persistentDataRuntime.svelte";
import { installLocalBackup } from "../storage/databaseRestore";
import { type PinnedRisuSaveExport, withFlushedRisuSaveExport } from "../storage/risuSaveStoreAdapter";
import { emptyNativeImportCounts, NativeFileJobActivationCommittedError, NativeFileJobError, syntheticNativeFileJobStatus, type NativeFileJobStage } from "../storage/nativeFileJobs";
import { recordNativeLogError } from "../nativeLog";
import { NativeFileOperationBusyError, runSharedNativeFileOperation } from "../storage/nativeFileJobManager";
import type { SharedNativeFileOperationContext } from "../storage/nativeFileJobManager";

type LegacyLocalBackupFallbackContext = Pick<SharedNativeFileOperationContext,
    'signal' | 'onStatus' | 'setSource' | 'setPartialWritesPossible'>;

const NATIVE_BACKUP_READ_BYTES = 1024 * 1024

function backupFailure(code: string, message: string, error: unknown): NativeFileJobError {
    const detail = error instanceof Error ? error.message : String(error)
    return new NativeFileJobError(code, detail ? `${message}: ${detail}` : message)
}

async function getAccountBackupKey(time: number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    let response: Response
    try {
        const url = `https://sv.risuai.xyz/cryptokey?key=${time}`
        // The account server requires same-site fetch metadata, which WebViews cannot set.
        response = isTauri
            ? await nativeFetch(url, { headers: { 'Sec-Fetch-Site': 'same-site' }, signal })
            : await fetch(url, { signal })
    } catch (error) {
        signal?.throwIfAborted()
        throw backupFailure('backup-key-request-failed', 'Could not request the account backup key', error)
    }
    if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        signal?.throwIfAborted()
        throw new NativeFileJobError('backup-key-http-error', `Account backup key request failed (HTTP ${response.status})`)
    }
    let data: unknown
    try {
        data = await response.json()
    } catch (error) {
        signal?.throwIfAborted()
        throw backupFailure('backup-key-invalid', 'The account server returned an invalid backup key response', error)
    }
    signal?.throwIfAborted()
    if (!data || typeof data !== 'object' || !('key' in data) || typeof data.key !== 'string' || data.key.trim().length === 0) {
        throw new NativeFileJobError('backup-key-invalid', 'The account server returned no valid backup key')
    }
    return data.key
}

export async function* streamNativeBackupFile(
    path: string,
    byteLength: number,
): AsyncGenerator<Uint8Array> {
    let file: Awaited<ReturnType<typeof open>> | undefined
    let primaryError: unknown
    try {
        file = await open(path, { read: true })
        const buffer = new Uint8Array(NATIVE_BACKUP_READ_BYTES)
        let readBytes = 0
        while (true) {
            const length = await file.read(buffer)
            if (length === null) break
            if (length <= 0 || length > buffer.byteLength) {
                throw new Error('Native backup source returned an invalid read length')
            }
            if (readBytes + length > byteLength) {
                throw new Error('Native backup source exceeded its declared length')
            }
            readBytes += length
            yield buffer.slice(0, length)
        }
        if (readBytes !== byteLength) {
            throw new Error('Native backup source ended before its declared length')
        }
    } catch (error) {
        primaryError = error
        throw error
    } finally {
        if (file) {
            try {
                await file.close()
            } catch (error) {
                if (primaryError === undefined) throw error
            }
        }
    }
}

type LocalBackupDatabaseWriter = Pick<LocalWriter, 'writeBackup' | 'writeBackupStream'>

export function writePinnedLocalBackupDatabase(
    writer: LocalBackupDatabaseWriter,
    pinned: PinnedRisuSaveExport,
): Promise<void> {
    if (pinned.withNativeFile) {
        return pinned.withNativeFile(
            { omitAccount: true },
            (file) => writer.writeBackupStream(
                'database.risudat',
                file.bytes,
                streamNativeBackupFile(file.path, file.bytes),
            ),
        )
    }
    return pinned.collectBytes({ omitAccount: true }).then((bytes) => (
        writer.writeBackup('database.risudat', bytes)
    ))
}

function getBasename(data:string){
    const baseNameRegex = /\\/g
    const splited = data.replace(baseNameRegex, '/').split('/')
    const lasts = splited[splited.length-1]
    return lasts
}

function backupAssetName(label: BackupAssetLabel): string {
    switch (label.kind) {
        case 'characterIcon': return language.charIcon
        case 'emotionImage': return label.name || language.emotionImage
        case 'asset': return label.name || language.fileMessages.unknownAsset
        case 'userIcon': return language.userIcon
        case 'background': return language.useCustomBackground
        default: return language.fileMessages[label.kind]
    }
}

function describeBackupAsset(label: BackupAssetLabel): string {
    const name = backupAssetName(label)
    return label.owner ? `${name} (${label.owner})` : name
}

function reportBackupProgress(
    stage: string,
    current: number,
    total: number,
    missing: string[],
    labels: PinnedBackupReferences['assetLabels'],
) {
    let message = `${stage} (${current} / ${total})`
    if (missing.length > 0) {
        const skipped = missing.map(key => {
            const label = labels.get(key)
            return label ? describeBackupAsset(label) : key
        })
        message += `\n${language.fileMessages.skipped} · ${skipped.join(', ')}`
    }
    alertWait(message)
}

function reportBackupResult(saved: string, missing: string[], labels: PinnedBackupReferences['assetLabels']) {
    if (!missing.length) {
        alertNormal(saved)
        return
    }
    let message = `${saved} ${language.fileMessages.missingFiles}\n\n`
    for (const key of missing) {
        const label = labels.get(key)
        const name = label ? describeBackupAsset(label) : language.fileMessages.unknownAsset
        message += `* **${name}**  \n  *${language.risuNest.importIntake.detailFile} · ${key}*\n`
    }
    alertMd(message)
}

export async function SaveLocalBackup(){
    return saveLocalBackupWithWebView()
}


async function saveLocalBackupWithWebView(){
    if (!isTauri) await forageStorage.Init()
    const blobStore = await resolveBlobStore()
    alertWait(language.fileMessages.savingBackup)
    return runWithMobileBackgroundTask('backup', () => withFlushedRisuSaveExport(
        getPersistentDataRuntime(),
        'local-backup',
        (pinned) => saveLocalBackupSnapshot(blobStore, pinned),
    ), undefined, true)
}

async function saveLocalBackupSnapshot(blobStore: BlobStore, pinned: PinnedRisuSaveExport) {
    const { skipSavingAssetsOnWebSync, accumulator } = await scanPinnedBackupRecords(pinned.reader, 'full')
    const references = accumulator.finish()

    const writer = new LocalWriter()
    const r = await writer.init(language.risuNest.importIntake.kindBackupLocal, ['bin'], 'risu-backup.bin')
    if(!r){
        alertNormal(language.risuNest.importDialog.resultExportCancelled)
        return
    }

    const assetMap = references.assetLabels
    const missingAssets: string[] = []

    const backupAssetKeys = await collectBackupAssetKeys(
        blobStore,
        references.assetKeys,
    )
    // Archive entry names are basename-flattened by writeBackup, so distinct
    // keys (e.g. a flat plugin asset and a nested legacy asset) can collide.
    // Skip duplicates so restore cannot silently overwrite one with the other.
    const writtenAssetNames = new Set<string>()
    for(let i=0;i<backupAssetKeys.length;i++){
        const key = backupAssetKeys[i]
        reportBackupProgress(language.fileMessages.savingBackup, i + 1, backupAssetKeys.length, missingAssets, assetMap)

        let data = await blobStore.read(key)
        let readRemotely = false
        if (data === null && forageStorage.isAccount) {
            if (skipSavingAssetsOnWebSync) {
                continue
            }
            data = await readBackupAsset(blobStore, key, true)
            readRemotely = true
        }
        if (data) {
            const entryBasename = getBasename(key)
            if (!writtenAssetNames.has(entryBasename)) {
                writtenAssetNames.add(entryBasename)
                await writer.writeBackup(isTauri ? key.slice('assets/'.length) : key, data)
            } else {
                console.warn(`Skipping backup asset ${key}: entry name ${entryBasename} already written`)
            }
        } else {
            missingAssets.push(key)
        }
        if (readRemotely) {
            await sleep(1000)
        }
    }

    const inlays = await collectReferencedBackupInlays(blobStore, references.inlayKeys)
    for(let i=0;i<inlays.length;i++){
        const metadata = inlays[i]
        alertWait(`${language.fileMessages.savingAttachments} (${i + 1} / ${inlays.length})`)
        const data = await blobStore.read(metadata.key)
        if (data === null) {
            missingAssets.push(metadata.key)
            continue
        }
        await writer.writeBackup(
            getBackupInlayName(metadata.key),
            encodeBackupInlayEntry(metadata, data),
        )
    }

    alertWait(language.fileMessages.savingDatabase)

    if(forageStorage.isAccount && location.origin.endsWith('risuai.xyz')){
        const dbData = await pinned.collectBytes({ omitAccount: true })
        const time = Date.now()
        const key = await getAccountBackupKey(time)
        const encrypted = await encryptBuffer(dbData, key)
        await writer.writeBackup('encryption.risudat', new TextEncoder().encode(JSON.stringify({ time, type: 'account' })))
        await writer.writeBackup('database.risudat', new Uint8Array(encrypted))
    } else {
        await writePinnedLocalBackupDatabase(writer, pinned)
    }

    if (!await closeBackup(writer)) return

    reportBackupResult(language.risuNest.backup.localBackupSaved, missingAssets, assetMap)
}

/** iOS asks for the destination when the file is closed. Resolves false when that is cancelled. */
async function closeBackup(writer: LocalWriter): Promise<boolean> {
    try {
        await writer.close()
        return true
    } catch (error) {
        if (!(error instanceof DOMException && error.name === 'AbortError')) throw error
        alertNormal(language.risuNest.importDialog.resultExportCancelled)
        return false
    }
}

/**
 * Saves a partial local backup with only critical assets.
 * 
 * Differences from SaveLocalBackup:
 * - Only includes profile images for characters (excludes emotion images, additional assets, VITS files, CC assets)
 * - Additionally includes: persona icons, folder images, bot preset images
 * - Processes only assets in assetMap (selective) instead of all .png files in assets folder
 * - Faster and more efficient for quick backups
 * - Ideal for backing up core visual identity without bulk data
 */
export async function SavePartialLocalBackup(){
    if (!isTauri) await forageStorage.Init()
    const blobStore = await resolveBlobStore()
    if (!(await alertCheckboxConfirm({
        title: language.checkboxConfirmation.partialBackupTitle,
        description: language.checkboxConfirmation.partialBackupDescription,
        checkboxLabel: language.checkboxConfirmation.partialBackup,
        actionLabel: language.confirm,
        cancelLabel: language.cancel,
        requireChecked: true,
    })).confirmed) return

    alertWait(language.fileMessages.savingPartialBackup)
    return withFlushedRisuSaveExport(
        getPersistentDataRuntime(),
        'partial-local-backup',
        (pinned) => savePartialLocalBackupSnapshot(blobStore, pinned),
    )
}

async function savePartialLocalBackupSnapshot(blobStore: BlobStore, pinned: PinnedRisuSaveExport) {
    const { accumulator } = await scanPinnedBackupRecords(pinned.reader, 'partial')
    const references = accumulator.finish()

    const writer = new LocalWriter()
    const r = await writer.init(language.risuNest.importIntake.kindBackupLocal, ['bin'], 'risu-partial-backup.bin')
    if(!r){
        alertNormal(language.risuNest.importDialog.resultExportCancelled)
        return
    }
    // The destination is chosen, so the picker never holds the background task.
    return runWithMobileBackgroundTask('backup', (task) => writePartialLocalBackup(blobStore, pinned, references, writer, task), undefined, true)
}

async function writePartialLocalBackup(
    blobStore: BlobStore,
    pinned: PinnedRisuSaveExport,
    references: PinnedBackupReferences,
    writer: LocalWriter,
    task: MobileBackgroundTask,
) {
    const assetMap = references.assetLabels
    const missingAssets: string[] = []

    const assetKeys = references.assetKeys
    for(let i=0;i<assetKeys.length;i++){
        task.signal?.throwIfAborted()
        task.progress(measuredTaskPercent(i, assetKeys.length))
        const key = assetKeys[i]
        reportBackupProgress(language.fileMessages.savingPartialBackup, i + 1, assetKeys.length, missingAssets, assetMap)

        let data = await readLocalBackupAsset(blobStore, key)
        let readRemotely = false
        if (data === null && forageStorage.isAccount) {
            data = await readBackupAsset(blobStore, key, true)
            readRemotely = true
        }
        if (data) {
            await writer.writeBackup(key, data)
        } else {
            missingAssets.push(key)
        }
        if (readRemotely) {
            await sleep(100)
        }
    }

    alertWait(language.fileMessages.savingDatabase)
    await writePinnedLocalBackupDatabase(writer, pinned)
    if (!await closeBackup(writer)) return

    reportBackupResult(language.fileMessages.partialBackupSaved, missingAssets, assetMap)
}

export function LoadLocalBackup(confirmationTitle = language.backupLoadConfirm): Promise<void> {
    if (isTauri) return import('../storage/portableBackupFileRouteProduction.svelte').then(module => module.restoreBackupFromSystemPicker()).then(() => undefined, handleLegacyImportFailure)
    return runSharedNativeFileOperation(
        'import',
        'legacy-local-backup-import',
        (context) => importLegacyBackupWithWebView(context, {}, confirmationTitle),
        { presentation: 'dialog', format: 'local-backup' },
    ).then(() => undefined, handleLegacyImportFailure)
}

/**
 * The progress dialog already shows the outcome to the user; this keeps the
 * diagnostics record and surfaces only the one failure the dialog never sees.
 */
function handleLegacyImportFailure(error: unknown): void {
    if (error instanceof DOMException && error.name === 'AbortError') return
    if (error instanceof NativeFileOperationBusyError) {
        alertError(language.risuNest.backup.actionFailed)
        return
    }
    console.error(error)
    let message: string
    if (error instanceof NativeFileJobActivationCommittedError) {
        const detail = error.cause instanceof Error ? error.cause.message : String(error.cause)
        message = `Backup data was imported, but the app could not refresh. Restart the app before trying another import.\n[${error.code}] ${detail}`
    } else {
        const code = error instanceof NativeFileJobError ? error.code : 'import-error'
        const detail = error instanceof Error ? error.message : String(error)
        message = `Backup import failed [${code}]: ${detail}`
    }
    void recordNativeLogError(message).catch(() => {})
}

const WEB_LEGACY_IMPORT_JOB = {
    jobId: 'web-legacy-local-backup',
    kind: 'restore-legacy-local-backup' as const,
}

function cancelledError(): DOMException {
    return new DOMException('Backup import was cancelled', 'AbortError')
}

function pickWebBackupFile(signal: AbortSignal): Promise<File | null> {
    return selectDomFiles({ accept: '.bin', signal }).then(files => files[0] ?? null)
}

/**
 * WebView importer for RisuAI and PocketRisu `.bin` backups. Runs inside a
 * dialog-presented operation: it reports every entry it classifies, marks the
 * operation as partially written once anything reaches the blob store, and
 * ends by restarting the app after the database is installed.
 */
export async function importLegacyBackupWithWebView(
    context: LegacyLocalBackupFallbackContext,
    lifecycle: { firstRun?: boolean; beforeActivation?(): Promise<void>; onCommitted?(): void } = {},
    confirmationTitle = language.backupLoadConfirm,
): Promise<{ warningCodes: string[], upstreamLosses: { coldMissing: number, invalidInlays: number, pocketInlays: number, pluginStorage: number } } | null> {
    if (isTauri) throw new NativeFileJobError('native-required', 'Use the native backup source picker')
    const file = await pickWebBackupFile(context.signal)
    return file ? importLegacyBackupFile(file, context, lifecycle, confirmationTitle) : null
}

async function importLegacyBackupFile(
    file: SelectedFileSlices,
    context: LegacyLocalBackupFallbackContext,
    lifecycle: { firstRun?: boolean; beforeActivation?(): Promise<void>; onCommitted?(): void },
    confirmationTitle: string,
    releaseSource?: () => Promise<void>,
): Promise<{ warningCodes: string[], upstreamLosses: { coldMissing: number, invalidInlays: number, pocketInlays: number, pluginStorage: number } } | null> {
    context.setSource({ name: file.name, bytes: file.size })

    const encryptionMeta: {
        type: 'none' | 'account'
        time?: number
    } = {
        type: 'none',
    }
    if (!isTauri) await forageStorage.Init()
    const blobStore = await resolveBlobStore()
    const counts = emptyNativeImportCounts()
    const warningCodes: string[] = []
    const upstreamLosses = { coldMissing: 0, invalidInlays: 0, pocketInlays: 0, pluginStorage: 0 }
    let bytesRead = 0
    let currentItem: string | undefined
    const attachments = createLegacyBackupAttachments(blobStore)
    const markAttachmentWritten = () => {
        counts.attachmentsPrepared += 1
    }
    const report = (stage: NativeFileJobStage) => {
        context.onStatus(syntheticNativeFileJobStatus(WEB_LEGACY_IMPORT_JOB, stage, {
            stageUnit: 'bytes',
            stageCompleted: bytesRead,
            stageTotal: file.size,
            progress: {
                completedBytes: bytesRead,
                totalBytes: file.size,
                completedItems: counts.entriesRead,
                ...(counts.entriesTotal === undefined ? {} : { totalItems: counts.entriesTotal }),
            },
            counts: { ...counts },
            ...(currentItem === undefined ? {} : { currentItem }),
        }))
    }
    const checkCancelled = () => {
        if (context.signal.aborted) throw cancelledError()
    }
    let attachmentStagingError: unknown
    const pocketRisuInlays = new PocketRisuInlayImporter(async (id, bytes, metadata) => {
        try {
            await attachments.put(id, bytes, metadata)
        } catch (error) {
            attachmentStagingError = error
            throw error
        }
        markAttachmentWritten()
    })

    report('reading-archive')
    let pendingDatabase: Uint8Array | null = null
    let sawEncryption = false
    const restoredColdStoragePayloads = new Map<string, unknown>()
    const deferredEntries: { name: string, start: number, length: number }[] = []
    const restoreAttachment = async (name: string, data: Uint8Array) => {
        const inlayEntry = decodeBackupInlayEntry(name, data)
        if (inlayEntry) {
            counts.inlays += 1
            await attachments.put(inlayEntry.key, inlayEntry.data, inlayEntry.metadata)
            markAttachmentWritten()
            await sleep(10)
            return
        }
        if (isBackupInlayEntryName(name)) {
            counts.skipped += 1
            upstreamLosses.invalidInlays += 1
            if (!warningCodes.includes('upstream-restore-losses')) {
                warningCodes.push('upstream-restore-losses')
            }
            await sleep(10)
            return
        }
        const pocketRisuEntry = classifyPocketRisuEntry(name)
        if (pocketRisuEntry) {
            if (pocketRisuEntry.kind === 'skip') {
                counts.skipped += 1
            } else {
                if (pocketRisuEntry.kind === 'inlay-data' || pocketRisuEntry.kind === 'inlay-legacy') {
                    counts.pocketMedia += 1
                } else {
                    counts.pocketMetadata += 1
                }
                await pocketRisuInlays.add(pocketRisuEntry, new Uint8Array(data))
                if (attachmentStagingError) throw attachmentStagingError
            }
            await sleep(10)
            return
        }
        const coldStorageKey = getColdStorageBackupKey(name)
        let handledAsColdStorage = false

        if (coldStorageKey) {
            handledAsColdStorage = true
            counts.coldStorage += 1
            try {
                const text = new TextDecoder().decode(data)
                // Plugin storage items hold any JSON value, so the shape is checked by the reference.
                restoredColdStoragePayloads.set(coldStorageKey, JSON.parse(text))
            } catch (e) {
                console.error(`Failed to parse cold storage item ${coldStorageKey}:`, e)
                counts.skipped += 1
            }
        }

        if (!handledAsColdStorage) {
            const key = `assets/${name}`
            if (isLegacyBackupAssetKey(key)) {
                counts.assets += 1
                await writeBackupAsset({ ...blobStore, put: attachments.put }, key, data)
                markAttachmentWritten()
            } else {
                counts.skipped += 1
            }
        }

    }
    let committedRevision: number | null = null
    try {
        let offset = 0
        while (offset < file.size) {
            checkCancelled()
            if (file.size - offset < 4) throw new NativeFileJobError('invalid-source', 'The backup file has a truncated entry')
            const nameLength = new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getUint32(0, true)
            offset += 4
            if (nameLength > file.size - offset - 4) throw new NativeFileJobError('invalid-source', 'The backup file has a truncated entry')
            const name = new TextDecoder().decode(await file.slice(offset, offset + nameLength).arrayBuffer())
            offset += nameLength
            const dataLength = new DataView(await file.slice(offset, offset + 4).arrayBuffer()).getUint32(0, true)
            offset += 4
            if (dataLength > file.size - offset) throw new NativeFileJobError('invalid-source', 'The backup file has a truncated entry')
            counts.entriesRead += 1
            currentItem = name
            if (name === 'encryption.risudat' || name === 'database.risudat') {
                const data = new Uint8Array(await file.slice(offset, offset + dataLength).arrayBuffer())
                if (name === 'encryption.risudat') {
                    if (sawEncryption) throw new NativeFileJobError('invalid-source', 'Duplicate encryption entry')
                    sawEncryption = true
                    try {
                        const meta = JSON.parse(new TextDecoder().decode(data))
                        // Only account metadata marks an encrypted database, as in the native importer.
                        if (meta?.type === 'account') {
                            if (!Number.isSafeInteger(meta.time) || meta.time <= 0) throw new Error('Invalid account encryption time')
                            encryptionMeta.type = 'account'
                            encryptionMeta.time = meta.time
                        }
                    } catch (error) {
                        throw backupFailure('backup-encryption-invalid', 'The backup has invalid encryption metadata', error)
                    }
                } else if (name === 'database.risudat') {
                    if (pendingDatabase) throw new NativeFileJobError('invalid-source', 'Duplicate database entry')
                    pendingDatabase = new Uint8Array(data)
                }
            } else if (getColdStorageBackupKey(name)) {
                const data = new Uint8Array(await file.slice(offset, offset + dataLength).arrayBuffer())
                await restoreAttachment(name, data)
            } else {
                deferredEntries.push({ name, start: offset, length: dataLength })
            }
            offset += dataLength
            bytesRead = offset
            report('reading-archive')
            checkCancelled()
        }
        counts.entriesTotal = counts.entriesRead
        currentItem = undefined

        if (!pendingDatabase) {
            throw new NativeFileJobError('invalid-source', 'The backup file has no database entry')
        }
        checkCancelled()
        report('decoding-database')

        let db = pendingDatabase
        if (encryptionMeta.type === 'account' && encryptionMeta.time) {
            const key = await getAccountBackupKey(encryptionMeta.time, context.signal)
            try {
                const decrypted = await decryptBuffer(db, key)
                db = new Uint8Array(decrypted)
            }
            catch (error) {
                checkCancelled()
                throw backupFailure('backup-decryption-failed', 'Could not decrypt the account backup database', error)
            }
        }
        checkCancelled()
        const losses = noRestoreLosses()
        let dbData: Awaited<ReturnType<typeof decodeRisuSave>>
        try {
            dbData = prepareExternalDatabaseImport(await decodeRisuSave(db, { losses }), losses)
        } catch (error) {
            checkCancelled()
            throw backupFailure('backup-database-invalid', 'Could not decode the backup database', error)
        }
        const expansion = await expandColdPayloads(dbData, async (key) => coldItemFromMap(restoredColdStoragePayloads, key))
        // A group stored cold is recognised only here.
        prepareExternalDatabaseImport(dbData, losses)
        counts.characters = dbData.characters.length
        counts.charactersTotal = counts.characters
        counts.presets = dbData.botPresets?.length ?? 0
        report('decoding-database')

        const pluginColdStorageKeys = new Set<string>()
        const plugins = await importColdPluginStorage(dbData, async (key) => {
            pluginColdStorageKeys.add(key)
            return coldItemFromMap(restoredColdStoragePayloads, key)
        })
        upstreamLosses.pluginStorage = plugins.omitted
        for (const [key, value] of restoredColdStoragePayloads) {
            if (pluginColdStorageKeys.has(key) || isColdStorageBackupData(value)) continue
            console.warn(`Skipping invalid cold storage backup item ${key}`)
            counts.skipped += 1
        }
        const unavailableColdKeys = new Set(expansion.unavailableKeys)
        const missingColdStorageKeys = (await listColdDataKeys(dbData))
            .filter((key) => unavailableColdKeys.has(key) || !isColdStorageBackupData(restoredColdStoragePayloads.get(key)))
        const affectedCold = getColdStorageAffectedCharacters(dbData, missingColdStorageKeys)
        upstreamLosses.coldMissing = missingColdStorageKeys.length
        const attachmentWarnings = [
            ...(missingColdStorageKeys.length === 0 ? []
                : [language.errors.coldStorageIncompleteRestoreConfirm(affectedCold.characterNames.join(', '), missingColdStorageKeys.length, affectedCold.unresolvedKeys.length, false)]),
            ...(plugins.omitted === 0 ? [] : [language.portableBackup.omittedRestoreData.pluginStorage(plugins.omitted)]),
        ]
        const warnings = [...restoreLossWarnings(losses), ...attachmentWarnings]
        const description = [language.checkboxConfirmation.dataReplacementDescription, ...warnings].join('\n\n')
        if (!isTauri && !(await hasLibraryCharacters()
            ? (await alertCheckboxConfirm({
                title: confirmationTitle,
                description,
                checkboxLabel: language.checkboxConfirmation.dataReplacement,
                actionLabel: language.confirm,
                cancelLabel: language.cancel,
                requireChecked: true,
            })).confirmed
            : warnings.length === 0 || await alertActionConfirm({
                title: confirmationTitle,
                description: warnings.join('\n\n'),
                actionLabel: language.confirm,
                cancelLabel: language.cancel,
            }))) {
            throw cancelledError()
        }
        warningCodes.push(...restoreLossCodes(losses))
        if (attachmentWarnings.length > 0 && !warningCodes.includes('upstream-restore-losses')) warningCodes.push('upstream-restore-losses')
        omitUnavailableColdData(dbData)
        checkCancelled()

        report('activating')
        await installLocalBackup(dbData, {
            ...(isTauri ? {upstreamImportWarnings: warnings, firstRun: lifecycle.firstRun} : {}),
            replaceDatabase: async (...args) => {
                await lifecycle.beforeActivation?.()
                checkCancelled()
                const outcome = await replacePersistentDatabase(...args)
                committedRevision = outcome.revision
                lifecycle.onCommitted?.()
                if (outcome.projection === 'refresh-required') throw new NativeFileJobActivationCommittedError(outcome.revision, new Error('Committed backup projection requires recovery'))
                for (const entry of deferredEntries) {
                    checkCancelled()
                    currentItem = entry.name
                    const data = new Uint8Array(await file.slice(entry.start, entry.start + entry.length).arrayBuffer())
                    await restoreAttachment(entry.name, data)
                }
                await pocketRisuInlays.finish()
                if (attachmentStagingError) throw attachmentStagingError
                upstreamLosses.pocketInlays = pocketRisuInlays.failedIds.length
                if (upstreamLosses.pocketInlays > 0) {
                    counts.skipped += upstreamLosses.pocketInlays
                    if (!warningCodes.includes('upstream-restore-losses')) warningCodes.push('upstream-restore-losses')
                }
                await attachments.activate(checkCancelled)
                currentItem = undefined
                report('activating')
                await releaseSource?.()
                return outcome
            },
            onPostCommitError: (error) => {
                console.error('Committed local restore follow-up failed', error)
                alertError(language.risuNest.persistentData.followupFailed)
            },
            publishAcceptedRevision: publishCurrentOfficialRevision,
            relaunch: async () => {
                report('restarting-app')
                // Android has no process relauncher, so the WebView reloads instead.
                if (isTauriDesktop) {
                    await relaunch()
                } else {
                    location.search = ''
                }
            },
        })

        return { warningCodes, upstreamLosses }
    } catch (error) {
        if (committedRevision !== null) {
            context.setPartialWritesPossible(true)
            if (error instanceof NativeFileJobActivationCommittedError) throw error
            throw new NativeFileJobActivationCommittedError(committedRevision, error)
        }
        throw error
    } finally {
        await attachments.dispose().catch((error) => {
            console.error('Backup attachment staging cleanup failed', error)
        })
    }
}
