import { language } from 'src/lang'
import { alertConfirm, alertError } from '../alert'
import { isTauri } from '../platform'
import { clearCharacterSelection } from 'src/lib/workingSetNavigation'
import { get } from 'svelte/store'
import { DBState, selectedCharID } from '../stores.svelte'
import { getPersistentDataStore } from './persistentDataStoreFactory'
import {
    getPersistentDataRuntime,
} from './persistentDataRuntime.svelte'
import type { ArchivePreview } from './persistentDataStore'
export {
    archivedAt,
    archivedConversationCount,
    characterIsArchived,
    countArchivedCharacters,
    formatArchivedAt,
} from './characterArchiveView'

export function archiveIsAvailable(): boolean {
    return isTauri
}

function formatCount(value: number): string {
    return value.toLocaleString()
}

/// Only a RisuAI account keeps no copy of an archived character, so the extra
/// warning belongs to that case alone.
async function onlyAccountBackupIsConnected(): Promise<boolean> {
    if (!DBState.db.account) return false
    if (!isTauri) return true
    try {
        const { getServerSyncController } = await import('./sync/serverSyncProduction')
        if (getServerSyncController().snapshot().status?.configured === true) return false
    } catch {}
    try {
        const { getExternalStorageBridge } = await import('./sync/external/bridge')
        const state = await getExternalStorageBridge().getState()
        if (state.connections.length > 0) return false
    } catch {}
    return true
}

async function buildArchiveConfirmation(preview: ArchivePreview): Promise<string> {
    const strings = language.risuNest.archive
    const lines = [strings.confirmBody]
    if (await onlyAccountBackupIsConnected()) {
        lines.push(strings.accountOnlyTitle)
        lines.push(strings.accountOnlyBody)
    }
    lines.push(
        strings.confirmCounts
            .replace('{0}', formatCount(preview.conversationCount))
            .replace('{1}', formatCount(preview.messageCount)),
    )
    return lines.join('\n\n')
}

function confirmWithTitle(title: string, body: string): Promise<boolean> {
    return alertConfirm(`${title}

${body}`)
}

// What the native store says when an archive or a restore cannot reach a file it reads.
const ARCHIVE_DATA_MISSING = 'character archive data is missing'
const ARCHIVE_DATA_UNAVAILABLE = 'character archive data could not be fetched'
const ARCHIVE_TOO_LARGE = 'archived character exceeds the decoded size limit'

function mutationFailure(error: unknown, restoring: boolean): string {
    const strings = language.risuNest.archive
    const message = error instanceof Error ? error.message : undefined
    if (message === ARCHIVE_TOO_LARGE) {
        return restoring ? strings.restoreTooLarge : strings.archiveTooLarge
    }
    if (message === ARCHIVE_DATA_UNAVAILABLE) {
        return restoring ? strings.restoreRemoteAssetUnavailable : strings.archiveRemoteAssetUnavailable
    }
    if (message === ARCHIVE_DATA_MISSING) {
        return restoring ? strings.restoreAssetMissing : strings.archiveAssetMissing
    }
    return restoring ? strings.restoreFailed : strings.archiveFailed
}

async function runArchiveMutation(
    reason: string,
    mutate: (expectedRevision: number) => Promise<{ revision: number }>,
): Promise<boolean> {
    const runtime = getPersistentDataRuntime()
    const strings = language.risuNest.archive
    const restoring = reason === 'character-restore'
    let committed = false
    let fence: Awaited<ReturnType<typeof runtime.acquireDestructiveReplacementFence>> | undefined
    try {
        const token = await runtime.capturePersistentMutationToken(reason)
        fence = await runtime.acquireDestructiveReplacementFence(token)
        const applied = await mutate(token.revision)
        committed = true
        const outcome = await fence.refreshCommittedWorkingSet(applied.revision)
        if (outcome.projection !== 'applied') {
            alertError(restoring ? strings.restoreRefreshFailed : strings.archiveRefreshFailed)
        }
        return true
    } catch (error) {
        console.error('Character archive operation failed', error)
        alertError(committed
            ? restoring ? strings.restoreRefreshFailed : strings.archiveRefreshFailed
            : mutationFailure(error, restoring))
        return committed
    } finally {
        fence?.release()
    }
}

export async function archiveCharacterWithConfirmation(
    characterId: string,
    signal?: AbortSignal,
): Promise<boolean> {
    if (!archiveIsAvailable()) return false
    const store = getPersistentDataStore()
    let preview: ArchivePreview
    try {
        preview = await store.archivePreview(characterId)
    } catch (error) {
        console.error('Character archive preview failed', error)
        alertError(language.risuNest.archive.archiveFailed)
        return false
    }
    if (preview.archived) return false
    const strings = language.risuNest.archive
    const body = await buildArchiveConfirmation(preview)
    if (!await confirmWithTitle(strings.confirmTitle, body)) return false
    // An archived character cannot be open, so leave it before it is archived.
    const characters = DBState.db.characters
    if (characters[get(selectedCharID)]?.chaId === characterId && !await clearCharacterSelection(true)) return false
    return await runArchiveMutation('character-archive', (expectedRevision) =>
        store.archiveCharacter(characterId, expectedRevision, signal))
}

export async function restoreArchivedCharacterWithConfirmation(
    characterId: string,
    signal?: AbortSignal,
): Promise<boolean> {
    if (!archiveIsAvailable()) return false
    const store = getPersistentDataStore()
    const strings = language.risuNest.archive
    if (!await confirmWithTitle(strings.restoreTitle, strings.restoreBody)) return false
    return await runArchiveMutation('character-restore', (expectedRevision) =>
        store.restoreCharacter(characterId, expectedRevision, signal))
}

/**
 * Archives several characters after one confirmation that sums their chats, or none when `confirm` is false. Resolves
 * the characters that were archived, stopping at the first one that fails.
 */
export async function archiveCharactersWithConfirmation(characterIds: readonly string[], confirm = true): Promise<string[]> {
    if (!archiveIsAvailable() || !characterIds.length) return []
    const store = getPersistentDataStore()
    const pending: string[] = []
    const total = { conversationCount: 0, messageCount: 0 }
    try {
        for (const id of characterIds) {
            const preview = await store.archivePreview(id)
            if (preview.archived) continue
            pending.push(id)
            total.conversationCount += preview.conversationCount
            total.messageCount += preview.messageCount
        }
    } catch (error) {
        console.error('Character archive preview failed', error)
        alertError(language.risuNest.archive.archiveFailed)
        return []
    }
    if (!pending.length) return []
    const title = pending.length === 1
        ? language.risuNest.archive.confirmTitle
        : language.risuNest.catalog.archiveManyTitle.replace('{0}', formatCount(pending.length))
    const body = await buildArchiveConfirmation({ characterId: '', name: '', ...total, archived: false })
    if (confirm && !await confirmWithTitle(title, body)) return []
    const selected = DBState.db.characters[get(selectedCharID)]?.chaId
    if (selected && pending.includes(selected) && !await clearCharacterSelection(true)) return []
    const archived: string[] = []
    for (const id of pending) {
        if (!await runArchiveMutation('character-archive', (expectedRevision) => store.archiveCharacter(id, expectedRevision))) break
        archived.push(id)
    }
    return archived
}

/** Restores archived characters, after one confirmation unless `confirm` is false. Resolves the restored characters. */
export async function restoreArchivedCharacters(characterIds: readonly string[], confirm = true): Promise<string[]> {
    if (!archiveIsAvailable() || !characterIds.length) return []
    const strings = language.risuNest.archive
    if (confirm) {
        const title = characterIds.length === 1
            ? strings.restoreTitle
            : language.risuNest.catalog.restoreManyTitle.replace('{0}', formatCount(characterIds.length))
        if (!await confirmWithTitle(title, strings.restoreBody)) return []
    }
    const store = getPersistentDataStore()
    const restored: string[] = []
    for (const id of characterIds) {
        if (!await runArchiveMutation('character-restore', (expectedRevision) => store.restoreCharacter(id, expectedRevision))) break
        restored.push(id)
    }
    return restored
}
