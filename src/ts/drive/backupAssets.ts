import type { BlobStore, BlobWriteMetadata, InlayBlobMetadata } from '../storage/blobStore'
import type { Database, botPreset } from '../storage/database.svelte'
import type { PersistentRevisionReader, PersistentRoot } from '../storage/persistentDataStore'
import { readRootSelection, type ScopedRevisionReader } from '../storage/storeSelectors'
import type {
    PinnedCharacterRecord,
    PinnedConversationRecord,
} from '../storage/persistentRecordIterator'
import {
    assertPinnedRevision,
    iteratePinnedCharacters,
    iteratePinnedConversations,
} from '../storage/persistentRecordIterator'
import { readActiveAsset, storeActiveAsset } from '../storage/accountAssetAccess'
import { listCharacterResources, listDatabaseRootResources } from '../process/coldstorageData'

const INLAY_ENTRY_NAME = /^inlay_((?:[0-9a-f]{2})+)\.risuinlay$/
const INLAY_TYPES = new Set(['image', 'video', 'audio', 'signature'])

export function isBackupInlayEntryName(name: string): boolean {
    return INLAY_ENTRY_NAME.test(name)
}

export function isLegacyBackupAssetKey(key: string): boolean {
    const normalized = key.replace(/\\/g, '/')
    return normalized.startsWith('assets/') && normalized.length > 'assets/'.length
}

function normalizeExactLegacyAssetReference(value: string): string | null {
    return isLegacyBackupAssetKey(value) ? value.replace(/\\/g, '/') : null
}

function normalizeExactPluginStorageBackupAssetReference(value: string): string | null {
    const normalized = normalizeExactLegacyAssetReference(value)
    if (!normalized) return null
    const segment = normalized.slice('assets/'.length)
    if (segment.includes('/') || segment === '.' || segment === '..') return null
    return normalized
}

export function collectExactPluginStorageAssetReferences(value: unknown): string[] {
    const references = new Set<string>()
    const seen = new WeakSet<object>()
    const visit = (candidate: unknown): void => {
        if (typeof candidate === 'string') {
            const normalized = normalizeExactPluginStorageBackupAssetReference(candidate)
            if (normalized) references.add(normalized)
            return
        }
        if (!candidate || typeof candidate !== 'object' || seen.has(candidate)) return
        seen.add(candidate)
        for (const child of Object.values(candidate)) visit(child)
    }
    visit(value)
    return [...references].sort()
}

export function replaceExactPluginStorageAssetReferences<T>(
    value: T,
    replacements: Readonly<Record<string, string>>,
): T {
    if (Object.keys(replacements).length === 0) return value
    const seen = new WeakMap<object, unknown>()
    const project = (candidate: unknown): unknown => {
        if (typeof candidate === 'string') {
            const normalized = normalizeExactLegacyAssetReference(candidate)
            if (!normalized) return candidate
            for (const key of candidate === normalized
                ? [candidate]
                : [candidate, normalized]) {
                if (Object.prototype.hasOwnProperty.call(replacements, key)) {
                    return replacements[key]
                }
            }
            return candidate
        }
        if (!candidate || typeof candidate !== 'object') return candidate
        const existing = seen.get(candidate)
        if (existing) return existing
        if (Array.isArray(candidate)) {
            const projected: unknown[] = []
            seen.set(candidate, projected)
            for (const child of candidate) projected.push(project(child))
            return projected
        }
        const projected: Record<string, unknown> = {}
        seen.set(candidate, projected)
        for (const key of Object.keys(candidate)) {
            Object.defineProperty(projected, key, {
                configurable: true,
                enumerable: true,
                value: project((candidate as Record<string, unknown>)[key]),
                writable: true,
            })
        }
        return projected
    }
    return project(value) as T
}

export function selectLegacyBackupAssetKeys(keys: readonly string[]): string[] {
    return keys.filter(isLegacyBackupAssetKey)
}

export async function collectBackupAssetKeys(
    _store: BlobStore,
    referencedKeys: Iterable<string>,
): Promise<string[]> {
    const keys = new Set<string>()
    for (const key of referencedKeys) {
        if (isLegacyBackupAssetKey(key)) keys.add(key.replace(/\\/g, '/'))
    }
    return Array.from(keys).sort()
}

export function collectPinnedBackupAssetReferences(database: Database): string[] {
    const references = new Set<string>()
    const add = (key: string) => {
        if (isLegacyBackupAssetKey(key)) references.add(key.replace(/\\/g, '/'))
    }
    for (const key of listDatabaseRootResources(database)) add(key)
    for (const character of database.characters) {
        for (const key of listCharacterResources(character)) add(key)
    }
    return Array.from(references).sort()
}

function collectInlayReferences(value: unknown, references: Set<string>, seen: WeakSet<object>): void {
    if (typeof value === 'string') {
        for (const match of value.matchAll(/\{\{(?:inlay|inlayed|inlayeddata)::(.+?)\}\}/g)) {
            references.add(match[1])
        }
        return
    }
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    for (const child of Object.values(value)) collectInlayReferences(child, references, seen)
}

export async function collectReferencedBackupInlays(
    store: BlobStore,
    referencedKeys: Iterable<string>,
): Promise<InlayBlobMetadata[]> {
    const references = new Set(referencedKeys)
    return (await store.list({ kind: 'inlay' })).filter(
        (metadata): metadata is InlayBlobMetadata =>
            metadata.kind === 'inlay'
            && !isLegacyBackupAssetKey(metadata.key)
            && references.has(metadata.key),
    )
}

export type PinnedBackupReferenceMode = 'full' | 'partial'

export interface BackupAssetLabel {
    kind: 'characterIcon' | 'emotionImage' | 'asset' | 'userIcon' | 'background' | 'personaIcon' | 'folderImage' | 'folderImageFile' | 'presetImage'
    owner?: string
    name?: string
}

export interface PinnedBackupReferences {
    assetKeys: string[]
    inlayKeys: string[]
    assetLabels: ReadonlyMap<string, BackupAssetLabel>
}

export interface PinnedBackupReferenceAccumulator {
    visitRoot(root: Partial<PersistentRoot>): void
    visitPreset(preset: botPreset): void
    visitCharacter(record: PinnedCharacterRecord): void
    visitConversation(record: PinnedConversationRecord): void
    visitPluginStorage(value: unknown): void
    finish(): PinnedBackupReferences
}

function addInlayReferences(value: unknown, references: Set<string>): void {
    collectInlayReferences(value, references, new WeakSet())
}

export function createPinnedBackupReferenceAccumulator(
    mode: PinnedBackupReferenceMode,
): PinnedBackupReferenceAccumulator {
    const rootAssets = new Set<string>()
    const partialUserAssets = new Set<string>()
    const partialPersonaAssets = new Set<string>()
    const partialBackgroundAssets = new Set<string>()
    const partialFolderAssets = new Set<string>()
    const partialPresetAssets = new Set<string>()
    const characterAssets = new Map<string, Set<string>>()
    const characterLabels = new Map<string, BackupAssetLabel>()
    const userLabels = new Map<string, BackupAssetLabel>()
    const personaLabels = new Map<string, BackupAssetLabel>()
    const backgroundLabels = new Map<string, BackupAssetLabel>()
    const folderLabels = new Map<string, BackupAssetLabel>()
    const presetLabels = new Map<string, BackupAssetLabel>()
    const inlayKeys = new Set<string>()

    const addAsset = (
        target: Set<string>,
        key: string | undefined,
        label?: BackupAssetLabel,
        labels?: Map<string, BackupAssetLabel>,
    ) => {
        if (!key || !isLegacyBackupAssetKey(key)) return
        const assetKey = mode === 'full' ? key.replace(/\\/g, '/') : key
        target.add(assetKey)
        if (label) labels?.set(assetKey, label)
    }
    const addCharacterAssets = (
        id: string,
        value: Database['characters'][number],
        partial: boolean,
    ) => {
        const assets = new Set<string>()
        const label = (kind: BackupAssetLabel['kind'], name?: string): BackupAssetLabel => ({ kind, owner: value.name, name })
        addAsset(
            assets,
            value.image,
            label('characterIcon'),
            characterLabels,
        )
        if (!partial) {
            for (const item of value.emotionImages ?? []) {
                addAsset(
                    assets,
                    item?.[1],
                    label('emotionImage', item?.[0]),
                    characterLabels,
                )
            }
            for (const item of value.additionalAssets ?? []) {
                addAsset(
                    assets,
                    item?.[1],
                    label('asset', item?.[0]),
                    characterLabels,
                )
            }
            for (const [name, key] of Object.entries(value.vits?.files ?? {})) {
                addAsset(assets, key, label('asset', name), characterLabels)
            }
            for (const item of value.ccAssets ?? []) {
                addAsset(
                    assets,
                    item?.uri,
                    label('asset', item?.name),
                    characterLabels,
                )
            }
        }
        if (assets.size > 0) characterAssets.set(id, assets)
        else characterAssets.delete(id)
    }

    return {
        visitRoot(root) {
            if (mode === 'full') {
                for (const key of listDatabaseRootResources(root)) addAsset(rootAssets, key)
                addAsset(rootAssets, root.userIcon, {
                    kind: 'userIcon',
                }, userLabels)
                addAsset(rootAssets, root.customBackground, {
                    kind: 'background',
                }, backgroundLabels)
                for (const preset of root.appearancePresets ?? []) {
                    addAsset(rootAssets, preset?.customBackground, {
                        kind: 'background', owner: preset?.name,
                    }, backgroundLabels)
                }
                addInlayReferences(root, inlayKeys)
                return
            }
            addAsset(partialUserAssets, root.userIcon, {
                kind: 'userIcon',
            }, userLabels)
            for (const persona of root.personas ?? []) {
                addAsset(partialPersonaAssets, persona?.icon, {
                    kind: 'personaIcon', owner: persona?.name,
                }, personaLabels)
            }
            addAsset(partialBackgroundAssets, root.customBackground, {
                kind: 'background',
            }, backgroundLabels)
            for (const preset of root.appearancePresets ?? []) {
                addAsset(partialBackgroundAssets, preset?.customBackground, {
                    kind: 'background', owner: preset?.name,
                }, backgroundLabels)
            }
            for (const group of root.moduleFolders ?? []) {
                addAsset(partialFolderAssets, group?.imgFile, { kind: 'folderImageFile', owner: group?.name }, folderLabels)
            }
            for (const item of root.characterOrder ?? []) {
                if (typeof item === 'string') continue
                addAsset(partialFolderAssets, item.img, { kind: 'folderImage', owner: item.name }, folderLabels)
                addAsset(partialFolderAssets, item.imgFile, { kind: 'folderImageFile', owner: item.name }, folderLabels)
            }
        },
        visitPreset(preset) {
            if (mode === 'full') {
                addInlayReferences(preset, inlayKeys)
                return
            }
            addAsset(partialPresetAssets, preset.image, {
                kind: 'presetImage', owner: preset.name,
            }, presetLabels)
        },
        visitCharacter(record) {
            const character = {
                ...record.detail,
                chats: [],
            } as Database['characters'][number]
            addCharacterAssets(record.summary.id, character, mode === 'partial')
            if (mode === 'full') addInlayReferences(record.detail, inlayKeys)
        },
        visitConversation(record) {
            if (mode === 'full') {
                addInlayReferences(record.value, inlayKeys)
                for (const key of collectExactPluginStorageAssetReferences(record.value)) rootAssets.add(key)
            }
        },
        visitPluginStorage(value) {
            if (mode !== 'full') return
            for (const key of collectExactPluginStorageAssetReferences(value)) {
                rootAssets.add(key)
            }
            addInlayReferences(value, inlayKeys)
        },
        finish() {
            const assets = new Set(rootAssets)
            const assetLabels = new Map<string, BackupAssetLabel>()
            if (mode === 'partial') {
                for (const values of characterAssets.values()) {
                    for (const key of values) assets.add(key)
                }
                for (const values of [
                    partialUserAssets,
                    partialPersonaAssets,
                    partialBackgroundAssets,
                    partialFolderAssets,
                    partialPresetAssets,
                ]) {
                    for (const key of values) assets.add(key)
                }
                for (const labels of [
                    characterLabels,
                    userLabels,
                    personaLabels,
                    backgroundLabels,
                    folderLabels,
                    presetLabels,
                ]) {
                    for (const [key, label] of labels) assetLabels.set(key, label)
                }
            } else {
                for (const values of characterAssets.values()) {
                    for (const key of values) assets.add(key)
                }
                for (const labels of [characterLabels, userLabels, backgroundLabels]) {
                    for (const [key, label] of labels) assetLabels.set(key, label)
                }
            }
            return {
                assetKeys: mode === 'full' ? Array.from(assets).sort() : Array.from(assets),
                inlayKeys: Array.from(inlayKeys).sort(),
                assetLabels,
            }
        },
    }
}

// A full scan reads the whole root, since an inlay reference can sit in any field.
export async function scanPinnedBackupRecords(
    reader: PersistentRevisionReader,
    mode: 'full',
): Promise<{ skipSavingAssetsOnWebSync: boolean; accumulator: PinnedBackupReferenceAccumulator }>
export async function scanPinnedBackupRecords(
    reader: ScopedRevisionReader,
    mode: 'partial',
): Promise<{ accumulator: PinnedBackupReferenceAccumulator }>
export async function scanPinnedBackupRecords(
    reader: ScopedRevisionReader & Partial<Pick<PersistentRevisionReader, 'readRoot'>>,
    mode: PinnedBackupReferenceMode,
): Promise<{ skipSavingAssetsOnWebSync?: boolean; accumulator: PinnedBackupReferenceAccumulator }> {
    const accumulator = createPinnedBackupReferenceAccumulator(mode)
    let skipSavingAssetsOnWebSync: boolean | undefined
    if (mode === 'full') {
        if (!reader.readRoot) throw new TypeError('A full backup scan reads the complete root')
        const root = await reader.readRoot()
        assertPinnedRevision(reader.revision, root.revision, 'Root')
        accumulator.visitRoot(root.value)
        skipSavingAssetsOnWebSync = !!root.value.skipSavingAssetsOnWebSync
    } else {
        const root = await readRootSelection(reader, { fields: ['userIcon', 'personas', 'customBackground', 'appearancePresets', 'characterOrder', 'moduleFolders'] })
        accumulator.visitRoot(root.fields)
    }

    const presets = await reader.queryPresets()
    assertPinnedRevision(reader.revision, presets.revision, 'Preset catalog')
    for (const summary of presets.items) {
        const preset = await reader.readPreset(summary.id)
        if (!preset) throw new Error(`Missing preset ${summary.id}`)
        assertPinnedRevision(reader.revision, preset.revision, `Preset ${summary.id}`)
        accumulator.visitPreset(preset.value)
    }

    if (mode === 'full') {
        const pluginStorage = await reader.queryPluginStorage()
        assertPinnedRevision(reader.revision, pluginStorage.revision, 'Plugin storage catalog')
        for (const summary of pluginStorage.items) {
            const value = await reader.readPluginStorage(summary.owner, summary.key)
            if (!value) throw new Error(`Missing plugin storage value for ${summary.key}`)
            assertPinnedRevision(
                reader.revision,
                value.revision,
                `Plugin storage value ${summary.key}`,
            )
            accumulator.visitPluginStorage(value.value)
        }
    }

    for await (const character of iteratePinnedCharacters(reader)) {
        accumulator.visitCharacter(character)
        if (mode !== 'full') continue
        for await (const conversation of iteratePinnedConversations(
            reader,
            character.summary.id,
        )) {
            accumulator.visitConversation(conversation)
        }
    }
    return mode === 'full' ? { skipSavingAssetsOnWebSync, accumulator } : { accumulator }
}

export function readBackupAsset(
    store: BlobStore,
    key: string,
    officialAccount: boolean,
): Promise<Uint8Array | null> {
    return readActiveAsset(store, key, { officialAccount, tauri: false })
}

export async function readLocalBackupAsset(
    store: BlobStore,
    key: string,
): Promise<Uint8Array | null> {
    const exact = await store.read(key)
    if (exact !== null) return exact
    const normalized = key.replace(/\\/g, '/')
    return normalized === key ? null : store.read(normalized)
}

export async function writeBackupAsset(
    store: BlobStore,
    key: string,
    data: Uint8Array,
): Promise<void> {
    const name = key.replace(/\\/g, '/').split('/').pop() ?? key
    await storeActiveAsset(store, key, data, {
        kind: 'asset',
        mime: '',
        name,
        ext: name.split('.').pop() ?? '',
    })
}

export interface BackupInlayEntry {
    key: string
    metadata: BlobWriteMetadata
    data: Uint8Array
}

/** Hex keeps the id single segment, so the basename the writer applies cannot truncate it. */
export function getBackupInlayName(key: string): string {
    return `inlay_${Buffer.from(key, 'utf-8').toString('hex')}.risuinlay`
}

export function encodeBackupInlayEntry(metadata: InlayBlobMetadata, data: Uint8Array): Uint8Array {
    const header = new TextEncoder().encode(JSON.stringify(metadata))
    const entry = new Uint8Array(4 + header.byteLength + data.byteLength)
    new DataView(entry.buffer).setUint32(0, header.byteLength, true)
    entry.set(header, 4)
    entry.set(data, 4 + header.byteLength)
    return entry
}

export function decodeBackupInlayEntry(name: string, entry: Uint8Array): BackupInlayEntry | null {
    if (!isBackupInlayEntryName(name) || entry.byteLength < 4) return null
    const headerLength = new DataView(entry.buffer, entry.byteOffset, entry.byteLength).getUint32(0, true)
    if (headerLength === 0 || 4 + headerLength > entry.byteLength) return null
    let header: unknown
    try {
        header = JSON.parse(new TextDecoder().decode(entry.subarray(4, 4 + headerLength)))
    } catch {
        return null
    }
    if (!header || typeof header !== 'object' || Array.isArray(header)) return null
    const { key, size: _size, ...metadata } = header as Partial<InlayBlobMetadata>
    if (typeof key !== 'string' || key === '' || isLegacyBackupAssetKey(key)) return null
    if (metadata.kind !== 'inlay' || !INLAY_TYPES.has(metadata.inlayType as string)) return null
    if (typeof metadata.mime !== 'string' || typeof metadata.name !== 'string'
        || typeof metadata.ext !== 'string') {
        return null
    }
    return {
        key,
        metadata: metadata as BlobWriteMetadata,
        data: entry.slice(4 + headerLength),
    }
}
