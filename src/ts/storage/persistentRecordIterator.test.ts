import { describe, expect, it, vi } from 'vitest'
import type {
    CharacterDetail,
    CharacterPage,
    CharacterQuery,
    ConversationPage,
    ConversationQuery,
} from './persistentDataStore'
import { createLeaseStub, createStoreStub } from './persistentDataStore.testSupport'
import type { Database } from './database.svelte'
import { RevisionConflictError } from './persistentDataStore'
import {
    iteratePinnedCharacters,
    iteratePinnedConversations,
    withPersistentRevisionLease,
} from './persistentRecordIterator'
import { iterateRootMembers, projectRootSelection, readAtCurrentRevision, readRootSelection } from './storeSelectors'
import { createPersistentStoreHarness } from '../../../tests/support/persistentStoreHarness'
import { fixtureDatabase } from './tests/persistentDataFixtures'

function characterPage(
    revision: number,
    items: CharacterPage['items'],
    nextCursor?: string,
): CharacterPage {
    return { revision, items, nextCursor }
}

function conversationPage(
    revision: number,
    items: ConversationPage['items'],
    nextCursor?: string,
): ConversationPage {
    return { revision, items, nextCursor }
}

describe('persistent record iterators', () => {
    it('releases a successful lease scope once without a duplicate cleanup call', async () => {
        const release = vi.fn(async () => undefined)
        const lease = createLeaseStub({ release })

        await expect(withPersistentRevisionLease(lease, async () => 'result')).resolves.toBe(
            'result',
        )

        expect(release).toHaveBeenCalledOnce()
    })

    it('retries lease cleanup once after a transient release failure', async () => {
        const release = vi.fn()
            .mockRejectedValueOnce(new Error('release unavailable'))
            .mockResolvedValueOnce(undefined)
        const lease = createLeaseStub({ release })

        await expect(withPersistentRevisionLease(lease, async () => 'result')).resolves.toBe(
            'result',
        )

        expect(release).toHaveBeenCalledTimes(2)
    })

    it('preserves the primary operation error when both lease release attempts fail', async () => {
        const primaryError = new Error('read failed')
        const release = vi.fn(async () => {
            throw new Error('release failed')
        })
        const lease = createLeaseStub({ release })

        await expect(withPersistentRevisionLease(lease, async () => {
            throw primaryError
        })).rejects.toBe(primaryError)

        expect(release).toHaveBeenCalledTimes(2)
    })

    it('reports the first release error when a successful operation cannot clean up', async () => {
        const firstReleaseError = new Error('first release failed')
        const release = vi.fn()
            .mockRejectedValueOnce(firstReleaseError)
            .mockRejectedValueOnce(new Error('retry failed'))
        const lease = createLeaseStub({ release })

        await expect(withPersistentRevisionLease(lease, async () => 'result')).rejects.toBe(
            firstReleaseError,
        )

        expect(release).toHaveBeenCalledTimes(2)
    })

    it('merges active and trash pages in configured order without collecting either catalog', async () => {
        const activePages = [
            characterPage(7, [{
                id: 'active-0', name: 'A0', configuredIndex: 0, recentAt: 0,
                trashed: false, conversationCount: 0, type: 'character',
            }], '1'),
            characterPage(7, [{
                id: 'active-4', name: 'A4', configuredIndex: 4, recentAt: 0,
                trashed: false, conversationCount: 0, type: 'character',
            }]),
        ]
        const trashPages = [
            characterPage(7, [{
                id: 'trash-1', name: 'T1', configuredIndex: 1, recentAt: 0,
                trashed: true, conversationCount: 0, type: 'character',
            }], '1'),
            characterPage(7, [{
                id: 'trash-3', name: 'T3', configuredIndex: 3, recentAt: 0,
                trashed: true, conversationCount: 0, type: 'character',
            }]),
        ]
        const queryCharacters = vi.fn(async (query: CharacterQuery) => {
            expect(query.limit).toBeLessThanOrEqual(128)
            const pages = query.trash ? trashPages : activePages
            return pages[Number(query.cursor ?? '0')]
        })
        const readCharacter = vi.fn(async (id: string) => ({
            revision: 7,
            value: { chaId: id, name: id, type: 'character' } as CharacterDetail,
        }))
        const reader = createLeaseStub({
            revision: 7,
            queryCharacters,
            readCharacter,
        })

        const ids: string[] = []
        for await (const record of iteratePinnedCharacters(reader)) ids.push(record.summary.id)

        expect(ids).toEqual(['active-0', 'trash-1', 'trash-3', 'active-4'])
        expect(readCharacter.mock.calls.map(([id]) => id)).toEqual(ids)
    })

    it('reads conversations across late pages in configured order', async () => {
        const queryConversations = vi.fn(async (query: ConversationQuery) => {
            const pageIndex = Number(query.cursor ?? '0')
            return conversationPage(11, [{
                id: `chat-${pageIndex}`,
                characterId: 'char-1',
                name: `Chat ${pageIndex}`,
                configuredIndex: pageIndex,
                recentAt: 0,
                messageCount: pageIndex + 1,
            }], pageIndex < 2 ? String(pageIndex + 1) : undefined)
        })
        const readConversation = vi.fn(async (_characterId: string, conversationId: string) => ({
            revision: 11,
            value: { id: conversationId, name: conversationId, note: '', localLore: [], message: [] },
        }))
        const reader = createLeaseStub({
            revision: 11,
            queryConversations,
            readConversation,
        })

        const ids: string[] = []
        for await (const record of iteratePinnedConversations(reader, 'char-1')) {
            ids.push(record.summary.id)
        }

        expect(ids).toEqual(['chat-0', 'chat-1', 'chat-2'])
        expect(queryConversations).toHaveBeenCalledTimes(3)
    })

    it('fails before publishing a page from another revision', async () => {
        const readCharacter = vi.fn()
        const reader = createLeaseStub({
            revision: 5,
            queryCharacters: vi.fn(async () => characterPage(6, [{
                id: 'wrong', name: 'Wrong', configuredIndex: 0, recentAt: 0,
                trashed: false, conversationCount: 0, type: 'character',
            }])),
            readCharacter,
        })

        const iterator = iteratePinnedCharacters(reader)[Symbol.asyncIterator]()

        await expect(iterator.next()).rejects.toThrow('revision 6')
        expect(readCharacter).not.toHaveBeenCalled()
    })

    it('fails immediately on a missing conversation without scheduling later reads', async () => {
        const readConversation = vi.fn(async (_characterId: string, conversationId: string) =>
            conversationId === 'missing'
                ? null
                : { revision: 3, value: { id: conversationId, name: conversationId, note: '', localLore: [], message: [] } },
        )
        const reader = createLeaseStub({
            revision: 3,
            queryConversations: vi.fn(async () => conversationPage(3, [
                {
                    id: 'missing', characterId: 'char-1', name: 'Missing',
                    configuredIndex: 0, recentAt: 0, messageCount: 0,
                },
                {
                    id: 'later', characterId: 'char-1', name: 'Later',
                    configuredIndex: 1, recentAt: 0, messageCount: 0,
                },
            ])),
            readConversation,
        })

        const iterator = iteratePinnedConversations(reader, 'char-1')[Symbol.asyncIterator]()

        await expect(iterator.next()).rejects.toThrow('Missing conversation missing')
        expect(readConversation.mock.calls.map(([, id]) => id)).toEqual(['missing'])
    })
})

describe('store selectors', () => {
    it('reads one operation on a lease at the current head and releases it on every exit', async () => {
        const releases: number[] = []
        let head = 4
        const store = createStoreStub({
            readRevision: async () => head,
            acquireRevision: async (revision) => {
                // The head moves once between reading it and taking the lease.
                if (revision === 4) { head = 5; throw new RevisionConflictError(4, 5) }
                return createLeaseStub({ revision, release: async () => { releases.push(revision) } })
            },
        })
        await expect(readAtCurrentRevision(store, async (reader) => reader.revision)).resolves.toBe(5)
        await expect(readAtCurrentRevision(store, async () => { throw new Error('read failed') })).rejects.toThrow('read failed')
        const controller = new AbortController()
        await expect(readAtCurrentRevision(store, async () => { controller.abort(); return 'late' }, controller.signal))
            .rejects.toThrow()
        expect(releases).toEqual([5, 5, 5])
        await expect(readAtCurrentRevision(store, async () => 'never', controller.signal)).rejects.toThrow()
        expect(releases).toEqual([5, 5, 5])
    })

    it('rejects a selection answered from another revision', async () => {
        const reader = createLeaseStub({
            revision: 3,
            readRootSelection: async () => ({ revision: 4, fields: {}, orders: {}, members: {} }) as never,
        })
        await expect(readRootSelection(reader, { fields: ['username'] })).rejects.toBeInstanceOf(RevisionConflictError)
    })

    it('reads members within the budget where the store sizes them, and a field it does not whole', async () => {
        const database = structuredClone(fixtureDatabase)
        database.modules = ['a', 'b', 'c'].map((id) => ({ id, name: id, description: '', lorebook: [] })) as Database['modules']
        database.loadouts = [{ id: 'same', n: 1 }, { id: 'same', n: 2 }] as unknown as Database['loadouts']
        const harness = await createPersistentStoreHarness(database)
        const lease = await harness.store.acquireRevision(harness.revision)
        const read = vi.spyOn(lease, 'readRootSelection')
        const collect = async (field: 'modules' | 'loadouts' | 'personas') => {
            const values: unknown[] = []
            for await (const member of iterateRootMembers(lease, field)) values.push(member)
            return values
        }
        // IndexedDB keeps the root as one value, so every selection reads all of it: two reads at any size.
        expect(await collect('modules')).toEqual(database.modules)
        expect(read.mock.calls.map(([selection]) => selection)).toEqual([{ orders: ['modules'], sizes: ['modules'] }, { fields: ['modules'] }])
        read.mockClear()
        expect(await collect('loadouts')).toEqual(database.loadouts)
        expect(read.mock.calls.map(([selection]) => selection)).toEqual([{ orders: ['loadouts'], sizes: ['loadouts'] }, { fields: ['loadouts'] }])
        expect(await collect('personas')).toEqual([])
        await lease.release()

        // A store that keeps members apart: 100 small modules share reads and each large one is read alone.
        const small = Array.from({ length: 100 }, (_, index) => ({ id: `s${String(index).padStart(2, '0')}`, name: 'small' }))
        const large = ['l1', 'l2'].map((id) => ({ id, name: 'x'.repeat(300 * 1024) }))
        const modules = [...small.slice(0, 30), large[0], ...small.slice(30, 70), large[1], ...small.slice(70)]
        const reads: Array<{ members?: { modules?: string[] } }> = []
        const sized = createLeaseStub({
            revision: 7,
            readRootSelection: async (selection) => {
                reads.push(selection as never)
                const result = projectRootSelection({ modules }, 7, selection)
                return selection.sizes ? { ...result, sizes: { modules: modules.map((member) => JSON.stringify(member).length) } } : result
            },
        })
        const stream = async (budget?: { maxItems?: number; maxBytes?: number }) => {
            reads.length = 0
            const values: unknown[] = []
            for await (const member of iterateRootMembers(sized, 'modules', budget)) values.push(member)
            expect(values).toEqual(modules)
            return reads.slice(1).map((selection) => selection.members!.modules!)
        }
        const ids = (members: Array<{ id: string }>) => members.map(({ id }) => id)
        expect(await stream()).toEqual([ids(small), ['l1'], ['l2']])
        expect(await stream({ maxItems: 60 })).toEqual([ids(small.slice(0, 60)), ['l1'], ids(small.slice(60)), ['l2']])
        expect((await stream({ maxBytes: 10 * JSON.stringify(small[0]).length })).map((batch) => batch.length))
            .toEqual([10, 10, 10, 1, 10, 10, 10, 10, 1, 10, 10, 10])
        expect(() => projectRootSelection({ modules }, 7, { sizes: ['modules'] })).toThrow('A root selection sizes a field it does not order')
    })
})
