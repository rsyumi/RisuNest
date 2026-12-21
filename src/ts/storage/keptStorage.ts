import { language } from 'src/lang'
import { deleteNativePreservedSources, getNativePreservedSourceBytes } from './nativePersistentMaintenance'
import { deleteDownloadedModels, downloadedModelBytes } from './risuNestStorageDashboard'

export type KeptStorageKind = 'models' | 'translationModels' | 'preservedSources'

export function storageDeleteFailure(error: unknown, fallback: string): string {
    return (error as { kind?: unknown } | null)?.kind === 'localStorageFull' ? language.risuNest.serverSync.localStorageFull : fallback
}

export interface KeptStorageEntry {
    kind: KeptStorageKind
    label: string
    help: string
    confirm: string
    measure(): Promise<number>
    remove(): Promise<void>
}

// Loaded on use, so measuring the cache does not load the translator.
const translator = () => import('src/ts/translator/bergamotTranslator')

/**
 * Data the app keeps until the reader deletes it, never automatically: a model download can be
 * large and preserved sources may be the only copy. None of it needs the library open.
 */
export function keptStorageEntries(): KeptStorageEntry[] {
    const strings = language.risuNest.storage
    return [
        {
            kind: 'models',
            label: strings.downloadedModels,
            help: strings.downloadedModelsHelp,
            confirm: strings.deleteDownloadedModelsConfirm,
            measure: downloadedModelBytes,
            remove: deleteDownloadedModels,
        },
        {
            kind: 'translationModels',
            label: strings.translationModels,
            help: strings.translationModelsHelp,
            confirm: strings.deleteTranslationModelsConfirm,
            measure: async () => (await translator()).cacheSize(),
            remove: async () => (await translator()).clearCache(),
        },
        {
            kind: 'preservedSources',
            label: strings.preservedSources,
            help: strings.preservedSourcesHelp,
            confirm: strings.deletePreservedSourcesConfirm,
            measure: getNativePreservedSourceBytes,
            remove: deleteNativePreservedSources,
        },
    ]
}
