import { UNOWNED_PLUGIN_OWNER } from '../plugins/pluginOwner'
import { describe, expect, it, vi } from 'vitest'
import {
    SaveCoordinator,
    captureRoot,
    deferred,
    makeDatabase,
    makeStore,
} from './saveCoordinator.testSupport'
import type { PluginStorageMutation } from './persistentDataStore'
import { createProductionStateAdapter } from './persistentDataRuntime.svelte'
import * as persistentRuntime from './persistentDataRuntime.svelte'
import { getDatabase, setDatabaseLite } from './database.svelte'
import {
    createPluginStorageStore,
    registerPluginStorageLifecycle,
} from '../plugins/pluginStorageStore'
import {
    pluginStorageStore as productionPluginStorageStore,
} from '../plugins/plugins.svelte'
import { createCatalogPresetWorkingSet } from './workingSetCatalog'
import {
    applyPluginStorageMutations,
    canonicalClone,
    canonicalJson,
    canonicalValuesEqual,
    orderPluginStorageKeys,
    PluginStorageBaseline,
    PluginStorageCaptureCache,
    pluginStorageJson,
    rebaseConcurrentLiveDelta,
    rebaseConcurrentPluginStorage,
} from './saveCoordinatorHelpers'
import {
    capturePluginMutationScope,
    rebasePluginMutationPublication,
} from './pluginMutationPublication'
import { flushSync } from 'svelte'
import { createPersistentStoreHarness } from '../../../tests/support/persistentStoreHarness'
import { advancePluginStorageRemoteChanges, PluginStorageObservation } from '../plugins/pluginStorageProtection'

vi.mock('../parser/parser.svelte', async () => (await import('../parser/parser.testSupport')).parserStubModule())

/** A durable authority the V3 store can read, standing apart from DBState. */
function durablePluginStore(entries: Record<string, unknown>) {
    const values = { ...entries }
    const backing = {
        open: async () => undefined,
        queryPluginStorage: async () => ({
            revision: 1,
            items: Object.keys(values).map((key) => ({
                owner: UNOWNED_PLUGIN_OWNER,
                key,
                byteSize: JSON.stringify(values[key]).length,
            })),
        }),
        readPluginStorage: async (_owner: string, key: string) =>
            Object.hasOwn(values, key)
                ? { revision: 1, value: JSON.parse(JSON.stringify(values[key])) }
                : null,
    } as never
    return createPluginStorageStore({
        store: backing,
        getStorageAuthorityEpoch: () => 0,
        assertPersistentMutationAllowed: vi.fn(),
        mutate: async (mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === 'clear') {
                    for (const key of Object.keys(values)) delete values[key]
                } else if (mutation.type === 'delete') delete values[mutation.key]
                else values[mutation.key] = mutation.value
            }
        },
    })
}

function apply(
    storage: Record<string, unknown>,
    mutations: readonly PluginStorageMutation[],
) {
    for (const mutation of mutations) {
        if (mutation.type === 'clear') {
            for (const key of Object.keys(storage)) delete storage[key]
        } else if (mutation.type === 'delete') delete storage[mutation.key]
        else
            Object.defineProperty(storage, mutation.key, {
                value: structuredClone(mutation.value),
                writable: true,
                configurable: true,
                enumerable: true,
            })
    }
}

describe('key-scoped plugin storage publication', () => {
    it('queries only the cleared owner and observes its deleted keys after committing', async () => {
        const database = makeDatabase()
        const { store, revision } = await createPersistentStoreHarness(database)
        const committed = await store.commit({ expectedRevision: revision, pluginStorage: [
            { type: 'set', owner: 'cleared-owner', key: 'key', value: 'removed' },
            { type: 'set', owner: 'other-owner', key: 'key', value: 'kept' },
        ] })
        const query = vi.spyOn(store, 'queryPluginStorage')
        const coordinator = new SaveCoordinator({ store, captureRoot: () => captureRoot(database),
            captureSelectedCharacter: () => null, replaceDatabase: () => {} })
        coordinator.initialize(committed.revision)
        const observation = new PluginStorageObservation('cleared-owner')
        const mutations: PluginStorageMutation[] = [{ type: 'clear', owner: 'cleared-owner' }]
        try {
            await coordinator.mutatePersistentPluginStorage('clear', mutations, observation.prepareWrite(mutations))
            expect(query).toHaveBeenCalledExactlyOnceWith('cleared-owner')
            expect(await store.readPluginStorage('cleared-owner', 'key')).toBeNull()
            expect((await store.readPluginStorage('other-owner', 'key'))?.value).toBe('kept')
            advancePluginStorageRemoteChanges([JSON.stringify(['plugin', 'cleared-owner', 'key'])])
            expect(() => observation.prepareWrite([{ type: 'set', owner: 'cleared-owner', key: 'key', value: 'stale' }]).validate()).toThrow('PLUGIN_STORAGE_STALE')
        } finally { observation.dispose() }
    })
    it('does not repeatedly encode or parse a large unchanged string during explicit small writes', async () => {
        const payload = 'x'.repeat(2 * 1_048_576)
        const storage = { payload, counter: 0, nested: { count: 0 } }
        const database = makeDatabase()
        const commit = vi.fn(async ({ expectedRevision }) => ({
            revision: expectedRevision + 1,
        }))
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => captureRoot(database),
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: (mutations) => apply(storage, mutations),
        })
        coordinator.initialize(1)
        const stringify = vi.spyOn(JSON, 'stringify')
        const parse = vi.spyOn(JSON, 'parse')
        try {
            for (let counter = 1; counter <= 10; counter++) {
                await coordinator.mutatePersistentPluginStorage('small-write', [
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'counter', value: counter },
                ])
            }
            await coordinator.flushPendingData('unchanged')
            expect(commit).toHaveBeenCalledTimes(10)
            const largeEncodings = stringify.mock.calls.filter(
                ([value]) =>
                    value === payload ||
                    (value && typeof value === 'object' && value.payload === payload),
            ).length
            const largeParses = parse.mock.calls.filter(
                ([value]) => typeof value === 'string' && value.length >= payload.length,
            ).length
            expect(largeEncodings).toBe(0)
            expect(largeParses).toBe(0)

            // A same-turn raw object edit still participates in the next flush.
            storage.nested.count = 1
            await coordinator.flushPendingData('raw-nested-write')
            expect(commit).toHaveBeenCalledTimes(11)
            expect(commit.mock.calls[10][0].pluginStorage).toEqual([
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'nested', value: { count: 1 } },
            ])
        } finally {
            stringify.mockRestore()
            parse.mockRestore()
        }
    })

    it.each(['scalable', 'catalog'] as const)(
        'keeps %s V3 reads on the existing revisioned cache',
        async (mode) => {
            setDatabaseLite({
                characters: [],
                plugins: [],
                botPresets:
                    mode === 'catalog'
                        ? createCatalogPresetWorkingSet(
                              { revision: 1, items: [] },
                              null,
                          )
                        : [],
                pluginCustomStorage: { liveOnly: 'not-authoritative' },
            } as any)
            const durable = durablePluginStore({ durableOnly: 'saved' })
            const unregisterDurable = registerPluginStorageLifecycle(durable)
            try {
                await expect(
                    durable.forOwner(UNOWNED_PLUGIN_OWNER).getItem('durableOnly'),
                ).resolves.toBe('saved')
                await expect(
                    durable.forOwner(UNOWNED_PLUGIN_OWNER).getItem('liveOnly'),
                ).resolves.toBeNull()
                await expect(
                    durable.forOwner(UNOWNED_PLUGIN_OWNER).keys(),
                ).resolves.toEqual(['durableOnly'])
                await expect(durable.forOwner(UNOWNED_PLUGIN_OWNER).key(0)).resolves.toBe(
                    'durableOnly',
                )
                await expect(
                    durable.forOwner(UNOWNED_PLUGIN_OWNER).length(),
                ).resolves.toBe(1)
            } finally {
                unregisterDurable()
            }
        },
    )

    it('leaves revision, baseline and working state unchanged when a key commit fails', async () => {
        const storage = { target: { before: true }, unrelated: 1 }
        const commit = vi
            .fn()
            .mockRejectedValueOnce(new Error('synthetic commit failure'))
            .mockImplementation(async ({ expectedRevision }) => ({
                revision: expectedRevision + 1,
            }))
        const publish = vi.fn((mutations) => apply(storage, mutations))
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => ({}) as any,
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: publish,
        })
        coordinator.initialize(1)
        await expect(
            coordinator.mutatePersistentPluginStorage('failed', [
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: { after: true } },
            ]),
        ).rejects.toThrow('synthetic commit failure')
        expect(coordinator.revision).toBe(1)
        expect(storage.target).toEqual({ before: true })
        expect(publish).not.toHaveBeenCalled()
        await coordinator.flushPendingData('unchanged-after-failure')
        expect(commit).toHaveBeenCalledOnce()
        await coordinator.mutatePersistentPluginStorage('retry', [
            { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'target' },
        ])
        expect(coordinator.revision).toBe(2)
        expect(Object.keys(storage)).toEqual(['unrelated'])
        await coordinator.flushPendingData('retry-is-baselined')
        expect(commit).toHaveBeenCalledTimes(2)
    })

    it.each(['target', '__proto__'])(
        'keeps published %s values subscribed to later direct nested edits',
        (key) => {
            setDatabaseLite({
                characters: [],
                plugins: [],
                botPresets: [],
                pluginCustomStorage: {},
            } as any)
            const adapter = createProductionStateAdapter()
            const observed: number[] = []
            const dispose = $effect.root(() => {
                $effect(() => {
                    const storage = adapter.capturePluginStorage!()!
                    for (const entry of Object.keys(storage))
                        observed.push((storage[entry] as any).nested.count)
                })
            })
            try {
                adapter.publishPluginStorageMutations!(
                    [{ type: 'set', owner: 'test-plugin', key, value: { nested: { count: 1 } } }],
                    [key],
                )
                flushSync()
                const storage = adapter.capturePluginStorage!()!
                ;(storage[key] as any).nested.count = 2
                flushSync()
                expect(observed).toEqual([1, 2])
            } finally {
                dispose()
            }
        },
    )

    it('matches full publication for overlapping key edits and ordering changes', () => {
        const original = { first: { count: 1 }, middle: 2, last: 3 }
        const changes: PluginStorageMutation[][] = [
            [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'new', value: 4 }],
            [
                { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'first' },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'first', value: { count: 2 } },
            ],
            [{ type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'first' }],
            [{ type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'last' }],
            [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'first', value: { count: 3 } }],
            [
                { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'middle' },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'middle', value: 2 },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'other', value: 5 },
            ],
            [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '__proto__', value: false }],
            [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '1', value: false }],
            [{ type: 'clear', owner: UNOWNED_PLUGIN_OWNER }],
            [
                { type: 'clear', owner: UNOWNED_PLUGIN_OWNER },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'first', value: { count: 9 } },
            ],
        ]
        for (const committed of changes)
            for (const concurrent of changes) {
                const live = applyPluginStorageMutations(original, concurrent)
                const expected = rebaseConcurrentPluginStorage(
                    original,
                    live,
                    applyPluginStorageMutations(original, committed),
                )
                const publication = rebasePluginMutationPublication(
                    committed,
                    capturePluginMutationScope(original, committed),
                    capturePluginMutationScope(live, committed),
                )
                const actual = orderPluginStorageKeys(
                    applyPluginStorageMutations(live, publication.mutations),
                    publication.keys,
                )
                expect(
                    actual,
                    JSON.stringify({ committed, concurrent }),
                ).toEqual(expected)
                expect(
                    Object.keys(actual),
                    JSON.stringify({ committed, concurrent }),
                ).toEqual(Object.keys(expected))
            }
    })

    it('keeps the keyed baseline identical to ordered JSON across mutations', () => {
        let storage: Record<string, unknown> = {
            first: { z: 1, a: 2 },
            second: false,
        }
        const baseline = new PluginStorageBaseline(new PluginStorageCaptureCache().capture(storage))
        for (const mutations of [
            [
                { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'first' },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'first', value: { a: 3, z: 1 } },
            ],
            [
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '__proto__', value: false },
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '1', value: 'integer' },
            ],
            [{ type: 'clear', owner: UNOWNED_PLUGIN_OWNER }, { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'after', value: null }],
        ] as PluginStorageMutation[][]) {
            baseline.apply(mutations)
            storage = applyPluginStorageMutations(storage, mutations)
            const capture = new PluginStorageCaptureCache().capture(storage)
            expect(baseline.diff(capture)).toEqual([])
            expect(baseline.matches(capture)).toBe(true)
        }
    })
    it.each(['insert', 'reinsert'] as const)(
        'keeps concurrent key order and V3 cache aligned during %s',
        async (operation) => {
            setDatabaseLite({
                characters: [],
                plugins: [],
                botPresets: [],
                pluginCustomStorage: {
                    first: { keepIdentity: true, count: 1 },
                    removed: 'before',
                    ...(operation === 'reinsert' ? { target: 1 } : {}),
                },
            } as any)
            const adapter = createProductionStateAdapter()
            const storage = adapter.capturePluginStorage!()!
            const identity = storage.first
            const pending = deferred<{ revision: number }>()
            const commit = vi
                .fn()
                .mockImplementationOnce(() => pending.promise)
                .mockImplementation(async ({ expectedRevision }) => ({
                    revision: expectedRevision + 1,
                }))
            const store = makeStore(commit)
            const cache = durablePluginStore(storage as Record<string, unknown>)
            await cache.forOwner(UNOWNED_PLUGIN_OWNER).keys()
            const unregister = registerPluginStorageLifecycle(cache)
            try {
                const coordinator = new SaveCoordinator({
                    store,
                    captureRoot: () => ({}) as any,
                    capturePluginStorage: adapter.capturePluginStorage,
                    publishPluginStorageMutations:
                        adapter.publishPluginStorageMutations,
                    captureSelectedCharacter: () => null,
                    replaceDatabase: () => undefined,
                })
                coordinator.initialize(1)
                const mutations: PluginStorageMutation[] =
                    operation === 'reinsert'
                        ? [
                              { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'target' },
                              { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: 2 },
                          ]
                        : [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: 2 }]
                const writing = coordinator.mutatePersistentPluginStorage(
                    'ordered-overlap',
                    mutations,
                )
                await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
                storage.concurrent = { later: true }
                ;(storage.first as any).count = 2
                delete storage.removed
                const concurrentIdentity = storage.concurrent
                pending.resolve({ revision: 2 })
                await writing
                const published = adapter.capturePluginStorage!()!
                expect(Object.keys(published)).toEqual([
                    'first',
                    'target',
                    'concurrent',
                ])
                expect(published.first).toBe(identity)
                expect(published.concurrent).toBe(concurrentIdentity)
                await expect(cache.forOwner(UNOWNED_PLUGIN_OWNER).getItem('target')).resolves.toBe(2)
                const cachedKeys = await cache.forOwner(UNOWNED_PLUGIN_OWNER).keys()
                // The cache follows published order for the keys it observed and
                // does not invent one for an unobserved concurrent write.
                const publishedKeys = Object.keys(published)
                expect(cachedKeys.filter((key) => publishedKeys.includes(key))).toEqual(
                    publishedKeys.filter((key) => cachedKeys.includes(key)),
                )
                expect(cachedKeys).toContain('target')
                expect(cachedKeys).not.toContain('concurrent')
                await expect(cache.forOwner(UNOWNED_PLUGIN_OWNER).key(-1)).resolves.toBeNull()
                await expect(cache.forOwner(UNOWNED_PLUGIN_OWNER).key(cachedKeys.length)).resolves.toBeNull()
                await expect(cache.forOwner(UNOWNED_PLUGIN_OWNER).length()).resolves.toBe(cachedKeys.length)
                const detached = (await cache.forOwner(UNOWNED_PLUGIN_OWNER).getItem('first')) as {
                    count: number
                }
                detached.count = 99
                expect((published.first as any).count).toBe(2)
                await coordinator.flushPendingData('unmarked-concurrent-write')
                expect(commit).toHaveBeenCalledTimes(2)
            } finally {
                unregister()
                cache.invalidate()
            }
        },
    )

    it('does not parse or serialize unrelated baseline values after the precommit flush', async () => {
        const payload = 'large-unrelated-baseline'.repeat(100)
        const storage = { untouched: { payload }, target: 1 }
        const commit = vi.fn(async ({ expectedRevision }) => ({
            revision: expectedRevision + 1,
        }))
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => ({}) as any,
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: (mutations) =>
                apply(storage, mutations),
        })
        coordinator.initialize(1)
        // The unchanged flush must still detect arbitrary V2 writes. Observe only
        // the work after that boundary, including baseline preparation/publication.
        const flush = (coordinator as any).flushIterations.bind(coordinator)
        let parses: ReturnType<typeof vi.spyOn> | undefined
        let strings: ReturnType<typeof vi.spyOn> | undefined
        ;(coordinator as any).flushIterations = async (...args: unknown[]) => {
            await flush(...args)
            parses = vi.spyOn(JSON, 'parse')
            strings = vi.spyOn(JSON, 'stringify')
        }
        try {
            await coordinator.mutatePersistentPluginStorage('small', [
                { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: 2 },
            ])
            expect(
                parses!.mock.calls.some(([value]) =>
                    String(value).includes(payload),
                ),
            ).toBe(false)
            expect(
                strings!.mock.calls.some(
                    ([value]) =>
                        value === payload ||
                        (value &&
                            typeof value === 'object' &&
                            (value as any).untouched?.payload === payload),
                ),
            ).toBe(false)
        } finally {
            parses?.mockRestore()
            strings?.mockRestore()
        }
    })
    it('does not repeat an expensive capture in a synchronous unchanged flush', async () => {
        const root = { username: 'Synthetic' } as any
        const captureRoot = vi.fn(() => root)
        const commit = vi.fn()
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot,
            capturePluginStorage: () => ({ large: 'synthetic payload' }),
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
        })
        coordinator.initialize(1)
        captureRoot.mockClear()
        await coordinator.flushPendingData('unchanged')
        expect(commit).not.toHaveBeenCalled()
        expect(captureRoot).toHaveBeenCalledOnce()
    })

    it('does not traverse unrelated live values after a key commit starts', async () => {
        let committing = false
        const unrelated = { payload: 'large synthetic value' }
        const storage: Record<string, unknown> = { target: 'before' }
        Object.defineProperty(storage, 'unrelated', {
            enumerable: true,
            configurable: true,
            get() {
                if (committing)
                    throw new Error(
                        'Unrelated live value was traversed during key commit',
                    )
                return unrelated
            },
        })
        const commit = vi.fn(async ({ expectedRevision }) => {
            committing = true
            return { revision: expectedRevision + 1 }
        })
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => ({}) as any,
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: (mutations) =>
                apply(storage, mutations),
        })
        coordinator.initialize(1)

        await coordinator.mutatePersistentPluginStorage('tiny-key-write', [
            { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: 'after' },
        ])
        expect(storage.target).toBe('after')
        committing = false
        expect(storage.unrelated).toBe(unrelated)
        await coordinator.flushPendingData('already-persisted')
        expect(commit).toHaveBeenCalledOnce()
        expect(coordinator.hasPendingPersistenceWork).toBe(false)
    })

    it('persists an unrelated raw nested edit made while a key commit is pending', async () => {
        const storage = { target: 'before', unrelated: { count: 0 } }
        const pending = deferred<{ revision: number }>()
        const commit = vi.fn()
            .mockImplementationOnce(() => pending.promise)
            .mockImplementation(async ({ expectedRevision }) => ({
                revision: expectedRevision + 1,
            }))
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => ({}) as any,
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: (mutations) => apply(storage, mutations),
        })
        coordinator.initialize(1)
        const writing = coordinator.mutatePersistentPluginStorage('tiny-key-write', [
            { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'target', value: 'after' },
        ])
        await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
        storage.unrelated.count = 1
        pending.resolve({ revision: 2 })
        await writing

        expect(storage.target).toBe('after')
        expect(storage.unrelated).toEqual({ count: 1 })
        expect(coordinator.hasPendingPersistenceWork).toBe(true)
        await coordinator.flushPendingData('persist-unrelated-edit')
        expect(commit).toHaveBeenCalledTimes(2)
        expect(commit.mock.calls[1][0].pluginStorage).toEqual([
            { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'unrelated', value: { count: 1 } },
        ])
        expect(coordinator.hasPendingPersistenceWork).toBe(false)
    })

    it.each(['set', 'clear'] as const)(
        'preserves nested and newly added concurrent values during %s',
        async (operation) => {
            const storage: Record<string, unknown> = {
                shared: { first: 1, later: 0 },
                untouched: 'keep',
            }
            const pending = deferred<{ revision: number }>()
            const commit = vi
                .fn()
                .mockImplementationOnce(() => pending.promise)
                .mockImplementation(async ({ expectedRevision }) => ({
                    revision: expectedRevision + 1,
                }))
            const coordinator = new SaveCoordinator({
                store: makeStore(commit),
                captureRoot: () => ({}) as any,
                capturePluginStorage: () => storage,
                captureSelectedCharacter: () => null,
                replaceDatabase: () => undefined,
                publishPluginStorageMutations: (mutations) =>
                    apply(storage, mutations),
            })
            coordinator.initialize(1)
            const mutations: PluginStorageMutation[] =
                operation === 'clear'
                    ? [{ type: 'clear', owner: UNOWNED_PLUGIN_OWNER }]
                    : [
                          {
                              type: 'set',
                              owner: UNOWNED_PLUGIN_OWNER,
                              key: 'shared',
                              value: { first: 2, later: 0 },
                          },
                      ]
            const writing = coordinator.mutatePersistentPluginStorage(
                'overlap',
                mutations,
            )
            await vi.waitFor(() => expect(commit).toHaveBeenCalledOnce())
            ;(storage.shared as any).later = 3
            storage.new = 'arrived during commit'
            coordinator.markPersistentDataDirty(1)
            pending.resolve({ revision: 2 })
            await writing
            expect(storage.shared).toEqual({
                first: operation === 'clear' ? 1 : 2,
                later: 3,
            })
            expect(storage.new).toBe('arrived during commit')
            expect(Object.hasOwn(storage, 'untouched')).toBe(
                operation !== 'clear',
            )
            await coordinator.flushPendingData('persist-later-values')
            expect(commit).toHaveBeenCalledTimes(2)
        },
    )

    it('preserves delete/reinsert ordering and safe prototype-named keys', async () => {
        const storage: Record<string, unknown> = { first: 1, second: 2 }
        const commit = vi.fn(async ({ expectedRevision }) => ({
            revision: expectedRevision + 1,
        }))
        const coordinator = new SaveCoordinator({
            store: makeStore(commit),
            captureRoot: () => ({}) as any,
            capturePluginStorage: () => storage,
            captureSelectedCharacter: () => null,
            replaceDatabase: () => undefined,
            publishPluginStorageMutations: (mutations) =>
                apply(storage, mutations),
        })
        coordinator.initialize(1)
        await coordinator.mutatePersistentPluginStorage('ordered', [
            { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'first' },
            { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'first', value: 1 },
            { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '__proto__', value: 0 },
        ])
        expect(Object.keys(storage)).toEqual(['second', 'first', '__proto__'])
        expect(storage.__proto__).toBe(0)
        expect(Object.getPrototypeOf(storage)).toBe(Object.prototype)
        await coordinator.flushPendingData('already-persisted')
        expect(commit).toHaveBeenCalledOnce()
    })
})

describe('V3 plugin storage values', () => {
    it('stores JSON.stringify results and reads the same value before and after a reload', async () => {
        const database = makeDatabase()
        const { store, revision } = await createPersistentStoreHarness(database)
        const coordinator = new SaveCoordinator({ store, captureRoot: () => captureRoot(database),
            captureSelectedCharacter: () => null, replaceDatabase: () => {} })
        coordinator.initialize(revision)
        const pluginStorage = () => createPluginStorageStore({
            store,
            getStorageAuthorityEpoch: () => coordinator.storageAuthorityEpoch,
            assertPersistentMutationAllowed: (epoch) => coordinator.assertPersistentMutationAllowed(epoch),
            mutate: (mutations, check) => coordinator.mutatePersistentPluginStorage('plugin-v3-storage', mutations, check),
        })
        const when = new Date(Date.UTC(2026, 9, 17, 12, 30))
        const values: Record<string, unknown> = {
            stamp: when,
            nested: { when, list: [when], bytes: new Uint8Array([1, 2]) },
        }
        const session = pluginStorage().forOwner('synthetic-plugin')
        for (const [key, value] of Object.entries(values)) await session.setItem(key, value)

        const reloaded = pluginStorage().forOwner('synthetic-plugin')
        for (const [key, value] of Object.entries(values)) {
            // Upstream RisuAI persists plugin storage values as JSON.stringify output.
            const expected = JSON.parse(JSON.stringify(value))
            expect(await session.getItem(key)).toEqual(expected)
            expect((await store.readPluginStorage('synthetic-plugin', key))?.value).toEqual(expected)
            expect(await reloaded.getItem(key)).toEqual(expected)
        }
    })
})

// Mapping keeps the subclass, whose hook the serializer calls.
class Tagged extends Array<unknown> {
    toJSON() { return 'tagged' }
}

describe('canonical clone and equality', () => {
    type InputForm = 'plain' | 'proxy' | 'state'
    type Outcome = { value: unknown } | { error: unknown }

    interface CanonicalInput {
        value: unknown
        /** Getter, trap and hook calls in order. */
        reads: string[]
        /** Containers a result must not share. */
        containers: Set<object>
    }

    function seededRandom(seed: number): () => number {
        let state = seed >>> 0
        return () => {
            state = (state + 0x6d2b79f5) >>> 0
            let value = Math.imul(state ^ (state >>> 15), 1 | state)
            value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
            return ((value ^ (value >>> 14)) >>> 0) / 4294967296
        }
    }

    const texts = ['', 'text', '\ud800', '🙂', '"\\\n', 'long '.repeat(32)]
    const keyPool = ['a', 'b', 'B', '', '2', '10', '__proto__', 'constructor', 'é', 'toJSON']
    const hole = Symbol('hole')

    /**
     * Builds one value from a seed as plain data, behind logging proxies or as `$state`. A
     * variant seed swaps leaves, key order and accessors for ones with the same canonical
     * JSON, and sometimes changes a string or adds an omitted key. Inputs that share `reads`
     * log into it under their `side`.
     */
    function canonicalInput(
        seed: number, form: InputForm,
        { variantSeed, reads = [], side = '' }: { variantSeed?: number; reads?: string[]; side?: string } = {},
    ): CanonicalInput {
        const random = seededRandom(seed)
        const variant = variantSeed === undefined ? undefined : seededRandom(variantSeed)
        // Every build draws the base choice, so a variant keeps the same structure.
        const vary = (count: number) => {
            const base = Math.floor(random() * count)
            return variant ? Math.floor(variant() * count) : base
        }
        const pick = <T,>(values: readonly T[]): T => values[Math.floor(random() * values.length)]
        const log = (entry: string) => reads.push(`${side}${entry}`)
        const containers = new Set<object>()
        const reusable: object[] = []
        let ids = 0
        const own = <T extends object>(container: T): T => {
            containers.add(container)
            if (form !== 'proxy') return container
            const id = ids++
            const read = (trap: string, key: PropertyKey) => log(`${trap} ${id} ${String(key)}`)
            const proxy = new Proxy(container, {
                get: (target, key, receiver) => (read('get', key), Reflect.get(target, key, receiver)),
                has: (target, key) => (read('has', key), Reflect.has(target, key)),
                ownKeys: (target) => (read('ownKeys', ''), Reflect.ownKeys(target)),
                getOwnPropertyDescriptor: (target, key) =>
                    (read('describe', key), Reflect.getOwnPropertyDescriptor(target, key)),
            })
            containers.add(proxy)
            return proxy
        }
        const hooked = () => {
            const id = ids++
            return Object.assign(() => id, {
                toJSON: (key: string) => (log(`hook ${id} ${key}`), 'hooked'),
            })
        }
        // Reads the canonical copy it is called on, which must still hold every unencoded entry.
        function inspect(this: Record<string, unknown>, key: string) {
            log(`toJSON ${key}`)
            return Object.keys(this).map((name) => [name, Object.is(this[name], -0) ? '-0' : typeof this[name]])
        }
        const leaf = (inArray: boolean): unknown => {
            const choice = random()
            if (choice < 0.2) {
                const text = pick(texts)
                return variant && variant() < 0.1 ? `${text}!` : text
            }
            if (choice < 0.3) return [0, -0][vary(2)]
            if (choice < 0.4) return [null, NaN, Infinity, -Infinity][vary(4)]
            if (choice < 0.5) return pick([true, false, 1.5, -2, 2 ** 53])
            if (choice < 0.62) {
                return inArray
                    ? [null, undefined, Symbol('entry'), () => 0][vary(4)]
                    : [undefined, Symbol('entry'), () => 0][vary(3)]
            }
            if (choice < 0.72) {
                return own([{}, new Date(0), new Number(4), new Map([[1, 2]]), Object.create(null)][vary(5)])
            }
            if (choice < 0.8) return ['hooked', hooked()][vary(2)]
            if (choice < 0.805) return BigInt(1)
            return pick(texts)
        }
        const node = (depth: number, inArray: boolean): unknown => {
            const choice = random()
            if (depth >= 3 || choice < 0.4) return leaf(inArray)
            if (choice < 0.48 && reusable.length) return pick(reusable)
            if (choice < 0.72) {
                const values: unknown[] = []
                values.length = Math.floor(random() * 5)
                for (let index = 0; index < values.length; index++) {
                    if (random() < 0.15) {
                        const entry = [hole, undefined, null, Symbol('slot')][vary(4)]
                        if (entry !== hole) values[index] = entry
                    } else values[index] = node(depth + 1, true)
                }
                if (variant && variant() < 0.05) values.push(null)
                const result = own(values)
                reusable.push(result)
                return result
            }
            const pool = [...keyPool]
            const entries: [key: string, value: unknown, accessor: boolean][] = []
            for (let count = Math.floor(random() * 5); count > 0; count--) {
                const key = pool.splice(Math.floor(random() * pool.length), 1)[0]
                const value = key === 'toJSON' && random() < 0.5 ? inspect : node(depth + 1, false)
                entries.push([key, value, random() < 0.2])
            }
            if (variant && variant() < 0.2) {
                entries.push(['extra', [undefined, Symbol('extra'), () => 0, null][Math.floor(variant() * 4)], false])
            }
            for (let index = entries.length - 1; variant && index > 0; index--) {
                const other = Math.floor(variant() * (index + 1))
                ;[entries[index], entries[other]] = [entries[other], entries[index]]
            }
            const record: Record<string, unknown> = {}
            for (const [key, value, accessor] of entries) {
                const id = ids++
                Object.defineProperty(record, key, accessor !== (variant !== undefined && variant() < 0.2)
                    ? { enumerable: true, configurable: true, get: () => (log(`getter ${id}`), value) }
                    : { enumerable: true, configurable: true, writable: true, value })
            }
            const result = own(record)
            reusable.push(result)
            return result
        }
        const value = node(0, false)
        if (form !== 'state') return { value, reads, containers }
        const holder = $state({ value })
        return { value: holder.value, reads, containers }
    }

    function settle(run: () => unknown): Outcome {
        try {
            return { value: run() }
        } catch (error) {
            return { error }
        }
    }

    function expectSameJson(actual: unknown, expected: unknown, path: string): void {
        if (expected === null || typeof expected !== 'object') {
            expect(Object.is(actual, expected), `${path}: ${String(actual)}`).toBe(true)
            return
        }
        expect(actual !== null && typeof actual === 'object', path).toBe(true)
        const object = actual as Record<string, unknown>
        if (Array.isArray(expected)) {
            expect(Object.getPrototypeOf(object), path).toBe(Array.prototype)
            expect(Reflect.ownKeys(object), path).toEqual([...Object.keys(expected), 'length'])
        } else {
            expect(Object.getPrototypeOf(object), path).toBe(Object.prototype)
            expect(Reflect.ownKeys(object), path).toEqual(Object.keys(expected))
        }
        for (const key of Object.keys(expected)) {
            expect(Object.getOwnPropertyDescriptor(object, key), `${path}.${key}`).toMatchObject({
                writable: true, enumerable: true, configurable: true,
            })
            expectSameJson(object[key], (expected as Record<string, unknown>)[key], `${path}.${key}`)
        }
    }

    function expectSameOutcome(actual: Outcome, expected: Outcome, label: string): void {
        if ('error' in expected) {
            expect(actual, label).toHaveProperty('error')
            const error = (actual as { error: Error }).error
            expect(error.constructor, label).toBe((expected.error as Error).constructor)
            expect(error.message, label).toBe((expected.error as Error).message)
            return
        }
        expect('error' in actual ? actual.error : undefined, label).toBeUndefined()
        expectSameJson((actual as { value: unknown }).value, expected.value, label)
    }

    function expectDetached(result: unknown, input: CanonicalInput, label: string): void {
        const shared = new Set<object>(input.containers)
        const collect = (value: unknown) => {
            if (!value || typeof value !== 'object' || shared.has(value)) return
            shared.add(value)
            for (const key of Object.keys(value)) collect((value as Record<string, unknown>)[key])
        }
        // A `$state` input hands out the proxies created while it was read.
        collect(input.value)
        const seen = new Set<object>()
        const visit = (value: unknown) => {
            if (!value || typeof value !== 'object') return
            expect(shared.has(value) || seen.has(value), label).toBe(false)
            seen.add(value)
            for (const key of Object.keys(value)) visit((value as Record<string, unknown>)[key])
        }
        visit(result)
    }

    it('matches the JSON round trip and the wrapper comparison for random inputs', () => {
        const stringify = vi.spyOn(JSON, 'stringify')
        // Each outcome by whether the serializer ran, so both paths stay exercised.
        const paths: Record<string, number> = {}
        const count = (operation: string, outcome: Outcome) => {
            const result = 'error' in outcome ? 'error' : operation === 'equal' ? String(outcome.value) : 'value'
            const path = `${operation} ${stringify.mock.calls.length ? 'serializer' : 'structural'} ${result}`
            paths[path] = (paths[path] ?? 0) + 1
        }
        try {
            for (let seed = 1; seed <= 300; seed++) {
                for (const form of ['plain', 'proxy', 'state'] as const) {
                    const label = `seed ${seed} ${form}`
                    const oracle = canonicalInput(seed, form)
                    const expected = settle(() => JSON.parse(canonicalJson(oracle.value)))
                    const subject = canonicalInput(seed, form)
                    stringify.mockClear()
                    const actual = settle(() => canonicalClone(subject.value))
                    count('clone', actual)
                    expectSameOutcome(actual, expected, label)
                    expect(subject.reads, label).toEqual(oracle.reads)
                    if ('value' in actual) expectDetached(actual.value, subject, label)

                    // One log per comparison also records which side is read first.
                    const pair = (reads: string[]) => [
                        canonicalInput(seed, form, { reads, side: 'left ' }),
                        canonicalInput(seed, form, { reads, side: 'right ', variantSeed: seed * 31 }),
                    ]
                    const [oracleReads, reads]: string[][] = [[], []]
                    const [leftOracle, rightOracle] = pair(oracleReads)
                    const [left, right] = pair(reads)
                    const equalExpected = settle(() =>
                        canonicalJson({ value: leftOracle.value }) === canonicalJson({ value: rightOracle.value }))
                    stringify.mockClear()
                    const equalActual = settle(() => canonicalValuesEqual(left.value, right.value))
                    count('equal', equalActual)
                    expectSameOutcome(equalActual, equalExpected, `${label} equality`)
                    expect(reads, label).toEqual(oracleReads)

                    const storageOracle = canonicalInput(seed, form)
                    const storage = canonicalInput(seed, form)
                    if (!storage.value || typeof storage.value !== 'object') continue
                    stringify.mockClear()
                    const storageActual = settle(() => applyPluginStorageMutations(storage.value as Record<string, unknown>, []))
                    count('storage', storageActual)
                    expectSameOutcome(storageActual,
                        settle(() => JSON.parse(pluginStorageJson(storageOracle.value as Record<string, unknown>))),
                        `${label} plugin storage`)
                    expect(storage.reads, label).toEqual(storageOracle.reads)
                    if ('value' in storageActual) expectDetached(storageActual.value, storage, label)
                }
            }
        } finally {
            stringify.mockRestore()
        }
        for (const path of [
            'clone structural value', 'clone serializer value', 'clone serializer error',
            'equal structural true', 'equal structural false', 'equal serializer true', 'equal serializer false',
            'equal serializer error', 'storage structural value', 'storage serializer value', 'storage serializer error',
        ]) expect(paths[path], path).toBeGreaterThan(0)
    })

    it('keeps serializer errors and hook output for exceptional inputs', () => {
        const cyclic: Record<string, unknown> = { a: 'text' }
        cyclic.self = cyclic
        const revoked = Proxy.revocable<unknown[]>([], {})
        revoked.revoke()
        const values: unknown[] = [
            undefined, Symbol('top'), () => 1, BigInt(1), { nested: [BigInt(2)] }, cyclic, revoked.proxy,
            { get value() { throw new SyntaxError('synthetic getter failure') } },
            { toJSON: () => undefined }, Object.assign(() => 1, { toJSON: () => 'hooked' }), -0, NaN, '\ud800',
            { list: Tagged.from([1, 2]) },
        ]
        for (const [index, value] of values.entries()) {
            expectSameOutcome(settle(() => canonicalClone(value)),
                settle(() => JSON.parse(canonicalJson(value))), `clone ${index}`)
            expectSameOutcome(settle(() => canonicalValuesEqual(value, null)),
                settle(() => canonicalJson({ value }) === canonicalJson({ value: null })), `equality ${index}`)
        }
        const pairs: [unknown, unknown][] = [
            [{}, []], [[1], { 0: 1 }], [[1], [1, null]], [{ a: 1 }, { a: 1, zzz: null }],
            // The left side is encoded, and fails, before the right side is read.
            [{ big: BigInt(1) }, { get value() { throw new SyntaxError('synthetic getter failure') } }],
        ]
        for (const [index, [left, right]] of [...pairs, ...pairs.map(([left, right]) => [right, left])].entries()) {
            expectSameOutcome(settle(() => canonicalValuesEqual(left, right)),
                settle(() => canonicalJson({ value: left }) === canonicalJson({ value: right })), `pair ${index}`)
        }
        // An inherited hook runs on every copied container.
        Object.defineProperty(Array.prototype, 'toJSON', {
            configurable: true,
            value(this: unknown[]) { return this.length },
        })
        const outcomes: Outcome[] = []
        try {
            const value = { list: [1, [2]] }
            outcomes.push(
                settle(() => canonicalClone(value)), settle(() => JSON.parse(canonicalJson(value))),
                settle(() => canonicalValuesEqual(value, { list: [3, 4] })),
                settle(() => canonicalJson({ value }) === canonicalJson({ value: { list: [3, 4] } })),
            )
        } finally {
            delete (Array.prototype as { toJSON?: unknown }).toJSON
        }
        expectSameOutcome(outcomes[0], outcomes[1], 'inherited hook clone')
        expectSameOutcome(outcomes[2], outcomes[3], 'inherited hook equality')
    })

    it('rebases an edit onto a reorder of entries without identities, matching copies by canonical value', () => {
        const base = [{ text: 'a', nested: { x: 1, y: [2] } }, { text: 'b' }, { text: 'c' }, 'd', 1]
        // A reorder whose copies list their keys in another order.
        const live = [{ text: 'c' }, { nested: { y: [2], x: 1 }, text: 'a' }, { text: 'b' }, 'd', 1]
        const candidate = [{ text: 'a', nested: { x: 1, y: [2] } }, { text: 'b edited' }, { text: 'c' }, 'd', 1]
        expect(rebaseConcurrentLiveDelta(base, live, candidate)).toEqual([
            { text: 'c' }, { nested: { y: [2], x: 1 }, text: 'a' }, { text: 'b edited' }, 'd', 1,
        ])
    })

    it('copies and compares plain and $state values without encoding them', () => {
        const payload = 'synthetic payload '.repeat(256 * 1024)
        const state = $state({ root: {
            text: payload, list: [payload, -0, NaN, undefined, Symbol('entry'), null, , true], nested: { b: 1, a: [true] },
        } })
        const stringify = vi.spyOn(JSON, 'stringify')
        const parse = vi.spyOn(JSON, 'parse')
        try {
            const clone = canonicalClone(state.root)
            const storage = applyPluginStorageMutations(state.root, [])
            const equal = canonicalValuesEqual(state.root, clone) && canonicalValuesEqual(storage, clone)
            const different = canonicalValuesEqual(state.root, { ...clone, text: payload.slice(1) })
            expect(stringify).not.toHaveBeenCalled()
            expect(parse).not.toHaveBeenCalled()
            canonicalClone({ hooked: Object.assign(() => 1, { toJSON: () => 'hooked' }) })
            expect(stringify).toHaveBeenCalledOnce()

            expect([equal, different]).toEqual([true, false])
            expectSameJson(clone, JSON.parse(canonicalJson(state.root)), 'clone')
            expectSameJson(storage, JSON.parse(pluginStorageJson(state.root)), 'storage')
            clone.nested.a.push(false)
            expect(state.root.nested.a).toEqual([true])
        } finally {
            stringify.mockRestore()
            parse.mockRestore()
        }
    })
})
