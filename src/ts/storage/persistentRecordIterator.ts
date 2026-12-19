import type { Chat } from './database.svelte'
import type {
    CharacterDetail,
    CharacterSummary,
    ConversationSummary,
    DataRevision,
    PersistentDataStore,
    PersistentRevisionLease,
} from './persistentDataStore'
import { RevisionConflictError } from './persistentDataStore'
import type { ScopedRevisionReader } from './storeSelectors'

const PINNED_RECORD_PAGE_SIZE = 128

export interface PinnedCharacterRecord {
    summary: CharacterSummary
    detail: CharacterDetail
}

export interface PinnedConversationRecord {
    summary: ConversationSummary
    value: Chat
}

export function assertPinnedRevision(
    expected: DataRevision,
    actual: DataRevision,
    description: string,
): void {
    if (actual !== expected) {
        throw new Error(`${description} returned revision ${actual}, expected ${expected}`)
    }
}

export async function retryPersistentRevisionRelease(
    release: () => Promise<void>,
): Promise<void> {
    try {
        await release()
    } catch (firstError) {
        try {
            await release()
        } catch {
            throw firstError
        }
    }
}

export function releasePersistentRevisionLease(
    lease: Pick<PersistentRevisionLease, 'release'>,
): Promise<void> {
    return retryPersistentRevisionRelease(() => lease.release())
}

export async function acquireCurrentRevisionWithRetry<Lease>(
    acquireRevision: (revision: DataRevision) => Promise<Lease>,
    readCurrentRevision: () => Promise<DataRevision>,
    attempts = 3,
): Promise<Lease> {
    for (let attempt = 0; ; attempt++) {
        const revision = await readCurrentRevision()
        try {
            return await acquireRevision(revision)
        } catch (error) {
            if (!(error instanceof RevisionConflictError) || attempt >= attempts - 1) throw error
        }
    }
}

export async function withPersistentRevisionLease<T, Lease extends Pick<PersistentRevisionLease, 'release'> = PersistentRevisionLease>(
    lease: Lease,
    operation: (reader: NoInfer<Lease>) => Promise<T>,
): Promise<T> {
    let operationFailed = false
    try {
        return await operation(lease)
    } catch (error) {
        operationFailed = true
        throw error
    } finally {
        try {
            await releasePersistentRevisionLease(lease)
        } catch (error) {
            if (!operationFailed) throw error
        }
    }
}

export async function readPinnedCharacterDetail(
    store: Pick<PersistentDataStore, 'acquireRevision'>,
    characterId: string,
    revision: DataRevision,
): Promise<CharacterDetail> {
    const lease = await store.acquireRevision(revision)
    return withPersistentRevisionLease(lease, async (reader) => {
        const found = await reader.readCharacter(characterId)
        if (!found) throw new Error(`Character ${characterId} is missing from revision ${revision}`)
        assertPinnedRevision(revision, found.revision, `Character ${characterId}`)
        return found.value
    })
}

export async function* iterateCharacterSummaries(
    reader: ScopedRevisionReader,
    trash: boolean,
): AsyncGenerator<CharacterSummary> {
    let cursor: string | undefined
    do {
        const page = await reader.queryCharacters({
            order: 'configured',
            trash,
            limit: PINNED_RECORD_PAGE_SIZE,
            cursor,
        })
        assertPinnedRevision(reader.revision, page.revision, 'Character page')
        for (const summary of page.items) yield summary
        cursor = page.nextCursor
    } while (cursor !== undefined)
}

export async function* iteratePinnedCharacterSummaries(
    reader: ScopedRevisionReader,
): AsyncGenerator<CharacterSummary> {
    const active = iterateCharacterSummaries(reader, false)[Symbol.asyncIterator]()
    const trash = iterateCharacterSummaries(reader, true)[Symbol.asyncIterator]()
    let activeValue = await active.next()
    let trashValue = await trash.next()
    while (!activeValue.done || !trashValue.done) {
        if (
            trashValue.done
            || (!activeValue.done
                && activeValue.value.configuredIndex <= trashValue.value.configuredIndex)
        ) {
            yield activeValue.value
            activeValue = await active.next()
        } else {
            yield trashValue.value
            trashValue = await trash.next()
        }
    }
}

/// The one ordered sequence every whole-library read walks. An archived
/// character has no detail to read, so it is never part of it.
export async function* iterateUnarchivedPinnedCharacterSummaries(
    reader: ScopedRevisionReader,
): AsyncGenerator<CharacterSummary> {
    for await (const summary of iteratePinnedCharacterSummaries(reader)) {
        if (summary.archived) continue
        yield summary
    }
}

export async function collectPinnedCharacterIds(
    reader: ScopedRevisionReader,
): Promise<string[]> {
    const ids: string[] = []
    for await (const summary of iterateUnarchivedPinnedCharacterSummaries(reader)) {
        ids.push(summary.id)
    }
    return ids
}

export async function countPinnedCharacters(
    reader: ScopedRevisionReader,
): Promise<number> {
    let count = 0
    for await (const _summary of iterateUnarchivedPinnedCharacterSummaries(reader)) count += 1
    return count
}

export async function* iteratePinnedCharacters(
    reader: ScopedRevisionReader,
): AsyncGenerator<PinnedCharacterRecord> {
    for await (const summary of iterateUnarchivedPinnedCharacterSummaries(reader)) {
        const detail = await reader.readCharacter(summary.id)
        if (!detail) throw new Error(`Missing character detail for ${summary.id}`)
        assertPinnedRevision(reader.revision, detail.revision, `Character ${summary.id}`)
        yield { summary, detail: detail.value }
    }
}

export async function* iteratePinnedConversations(
    reader: ScopedRevisionReader,
    characterId: string,
): AsyncGenerator<PinnedConversationRecord> {
    let cursor: string | undefined
    do {
        const page = await reader.queryConversations({
            characterId,
            order: 'configured',
            limit: PINNED_RECORD_PAGE_SIZE,
            cursor,
        })
        assertPinnedRevision(reader.revision, page.revision, `Conversation page for ${characterId}`)
        for (const summary of page.items) {
            const conversation = await reader.readConversation(characterId, summary.id)
            if (!conversation) throw new Error(`Missing conversation ${summary.id}`)
            assertPinnedRevision(
                reader.revision,
                conversation.revision,
                `Conversation ${summary.id}`,
            )
            yield { summary, value: conversation.value }
        }
        cursor = page.nextCursor
    } while (cursor !== undefined)
}
