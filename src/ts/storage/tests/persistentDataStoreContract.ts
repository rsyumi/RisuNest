import { UNOWNED_PLUGIN_OWNER } from '../../plugins/pluginOwner'
import { describe, expect, it } from 'vitest'
import type { Database } from '../database.svelte'
import type {
    AssetAlias,
    AssetOwnerHead,
    CharacterDetail,
    PersistentDataStore,
    PersistentRoot,
    PluginStorageValue,
    PluginStorageValueCursor,
} from '../persistentDataStore'
import { RevisionConflictError, SnapshotReleasedError } from '../persistentDataStore'
import { fixtureDatabase } from './persistentDataFixtures'

export interface PersistentDataStoreHarness {
    store: PersistentDataStore
    reopen(): Promise<PersistentDataStore>
}

function assetOwnerCharacterDetails(database: Database): CharacterDetail[] {
    return database.characters.map((character) => {
        const detail = structuredClone(character) as CharacterDetail & { chats?: unknown }
        delete detail.chats
        return detail
    })
}

export function persistentDataStoreContract(createHarness: () => Promise<PersistentDataStoreHarness>): void {
    describe('PersistentDataStore contract', () => {
        it.each(['module', 'persona', 'character'] as const)('commits imported %s owner units and invalidates only changed assets', async kind => {
            const { store, reopen } = await createHarness()
            const seeded = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const characterId = fixtureDatabase.characters[0].chaId
            const module = { id: 'imported-module', name: 'Imported', description: '', assets: [['synthetic', 'assets/imported', 'bin']] }
            const owner: AssetOwnerHead['owner'] = kind === 'module'
                ? { kind: 'root-module-assets', moduleId: module.id }
                : kind === 'persona'
                    ? { kind: 'persona-embedded-module-assets', personaId: 'imported-persona', moduleId: module.id }
                    : { kind: 'character-additional-assets', characterId }
            const head: AssetOwnerHead = { owner, present: true, manifestHash: 'ab'.repeat(32), entryCount: 1 }
            const key = JSON.stringify(kind === 'module' ? ['record', 'modules', module.id]
                : kind === 'persona' ? ['persona', 'imported-persona', 'embeddedModule']
                    : ['character', characterId, 'additionalAssets'])
            const value = kind === 'character' ? module.assets : module
            const created = await store.commit({ expectedRevision: seeded.revision,
                unitMutations: [
                    ...(kind === 'character' ? [] : [{ key: JSON.stringify(['exists', kind === 'module' ? 'modules' : 'persona', kind === 'module' ? module.id : 'imported-persona']), type: 'set' as const, value: true }]),
                    { key, type: 'set', value },
                ], assetOwnerHeads: [head] })
            expect((await store.readAssetOwnerHead(owner))?.value).toEqual(head)
            const lease = await store.acquireRevision(created.revision)
            const unchanged = await store.commit({ expectedRevision: created.revision, unitMutations: [{ key, type: 'set', value }] })
            expect((await store.readAssetOwnerHead(owner))?.value).toEqual(head)
            const changedValue = kind === 'character' ? [] : { ...module, assets: [] }
            await expect(store.commit({ expectedRevision: unchanged.revision,
                unitMutations: [{ key, type: 'set', value: changedValue }], assetOwnerHeads: [head] })).rejects.toThrow()
            expect((await store.readRoot()).revision).toBe(unchanged.revision)
            const changed = await store.commit({ expectedRevision: unchanged.revision, unitMutations: [{ key, type: 'set', value: changedValue }] })
            expect(await store.readAssetOwnerHead(owner)).toBeNull()
            const restored = await store.commit({ expectedRevision: changed.revision, unitMutations: [{ key, type: 'set', value }], assetOwnerHeads: [head] })
            await store.commit({ expectedRevision: restored.revision, unitMutations: [{ key, type: 'delete' }] })
            expect(await store.readAssetOwnerHead(owner)).toBeNull()
            expect((await lease.readAssetOwnerHead(owner))?.value).toEqual(head)
            await lease.release()
            expect(await (await reopen()).readAssetOwnerHead(owner)).toBeNull()
        })

        it('pages owner values with stable revisions, insertion order and byte bounds', async () => {
            const { store } = await createHarness()
            const empty = await store.replaceFromDatabase({ ...structuredClone(fixtureDatabase), pluginCustomStorage: {} })
            const values: PluginStorageValue[] = [
                { owner: 'a', key: 'zeta', value: 'x'.repeat(600_000) },
                { owner: 'b', key: 'zeta', value: 'private' },
                { owner: 'a', key: 'alpha', value: 'y'.repeat(600_000) },
                { owner: 'a', key: '__proto__', value: 'z'.repeat(1_100_000) },
                { owner: 'a', key: '0', value: false },
            ]
            const written = await store.commit({ expectedRevision: empty.revision,
                pluginStorage: values.map((row) => ({ type: 'set', ...row })) })
            const lease = await store.acquireRevision(written.revision)
            await store.commit({ expectedRevision: written.revision,
                pluginStorage: [{ type: 'set', owner: 'a', key: 'zeta', value: 'changed' }] })
            const pages = []
            let afterKey: PluginStorageValueCursor | undefined
            do {
                const page = await lease.readPluginStorageValues({ owner: 'a', afterKey, limit: 2 })
                expect(page.revision).toBe(written.revision)
                pages.push(page)
                afterKey = page.nextCursor ?? undefined
            } while (afterKey)
            expect(pages.map((page) => page.items.length)).toEqual([1, 1, 1, 1])
            expect(pages.flatMap((page) => page.items)).toEqual(values.filter((row) => row.owner === 'a'))
            expect((await store.readPluginStorageValues({ owner: 'a', limit: 1 })).items[0].value).toBe('changed')
            expect((await lease.readPluginStorageValues({ owner: 'missing' })).items).toEqual([])
            const all: PluginStorageValue[] = []
            afterKey = undefined
            do {
                const page = await lease.readPluginStorageValues({ afterKey, limit: 2 })
                expect(page.revision).toBe(written.revision)
                all.push(...page.items)
                afterKey = page.nextCursor ?? undefined
            } while (afterKey)
            expect(all).toEqual([...values.filter((row) => row.owner === 'a'), values[1]])
            await expect(lease.readPluginStorageValues({ limit: 0 })).rejects.toThrow()
            await expect(lease.readPluginStorageValues({ owner: 'b', afterKey: pages[0].nextCursor! })).rejects.toThrow()
            await lease.release()
            await expect(lease.readPluginStorageValues({})).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it('applies root deltas atomically and preserves leased roots', async () => {
            const { store, reopen } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const before = (await store.readRoot()).value
            const lease = await store.acquireRevision(imported.revision)
            const rootMutations = [
                { type: 'set' as const, key: 'username', value: 'Changed' },
                { type: 'set' as const, key: '__proto__', value: { safe: true } },
                { type: 'set' as const, key: 'optional', value: null },
                { type: 'delete' as const, key: 'missing' },
            ]
            const committed = await store.commit({
                expectedRevision: imported.revision,
                rootMutations,
            })
            const expected = {
                ...before,
                username: 'Changed',
                ['__proto__']: { safe: true },
                optional: null,
            }
            expect((await store.readRoot()).value).toEqual(expected)
            expect((await lease.readRoot()).value).toEqual(before)
            await expect(
                store.commit({ expectedRevision: imported.revision, rootMutations }),
            ).rejects.toBeInstanceOf(RevisionConflictError)
            for (const invalid of [
                { root: before, rootMutations: [] },
                { rootMutations: [{ type: 'delete' as const, key: 'characters' }] },
                { rootMutations: [{ type: 'delete' as const, key: 'botPresets' }] },
                { rootMutations: [{ type: 'delete' as const, key: 'pluginCustomStorage' }] },
                { rootMutations: [rootMutations[0], rootMutations[0]] },
            ]) {
                await expect(
                    store.commit({ expectedRevision: committed.revision, ...invalid }),
                ).rejects.toThrow()
                expect(await store.readRoot()).toEqual({
                    revision: committed.revision,
                    value: expected,
                })
            }
            await lease.release()
            expect((await (await reopen()).readRoot()).value).toEqual(expected)
        })

        it('reads named root fields, member orders and members at the current and leased revisions', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [
                { id: 'module-a', name: 'Module A', description: '', lorebook: [] },
                { id: 'module-b', name: 'Module B', description: '', lorebook: [] },
            ] as Database['modules']
            database.explicitGlobalChatVariables = JSON.parse('{"__proto__":"special","plain":"value"}')
            database.loadouts = [{ id: 'loadout', n: 1 }, { id: 'loadout', n: 2 }] as unknown as Database['loadouts']
            const imported = await store.replaceFromDatabase(database)
            const lease = await store.acquireRevision(imported.revision)
            const selection = {
                // `constructor` is not stored, though every object inherits it.
                fields: ['username', 'customModels', 'formatversion', 'constructor' as keyof PersistentRoot],
                orders: ['modules', 'loadouts', 'personas'],
                members: {
                    modules: ['module-b', 'absent'],
                    explicitGlobalChatVariables: ['__proto__', 'constructor'],
                    loadouts: ['loadout'],
                },
            } as const
            const expected = {
                fields: { username: 'Fixture User', formatversion: 4 },
                orders: { modules: ['module-a', 'module-b'], loadouts: ['loadout', 'loadout'] },
                members: {
                    modules: { 'module-b': database.modules[1] },
                    explicitGlobalChatVariables: JSON.parse('{"__proto__":"special"}'),
                    loadouts: { loadout: { id: 'loadout', n: 1 } },
                },
            }
            const current = await store.readRootSelection(selection)
            expect(current).toEqual({ revision: imported.revision, ...expected })
            expect(Object.hasOwn(current.members.explicitGlobalChatVariables, '__proto__')).toBe(true)
            expect(Object.hasOwn(current.members.explicitGlobalChatVariables, 'constructor')).toBe(false)

            const committed = await store.commit({
                expectedRevision: imported.revision,
                rootMutations: [{ type: 'set', key: 'username', value: 'Changed' }],
            })
            expect(await lease.readRootSelection(selection)).toEqual({ revision: imported.revision, ...expected })
            expect(await store.readRootSelection({ fields: ['username'] }))
                .toEqual({ revision: committed.revision, fields: { username: 'Changed' }, orders: {}, members: {} })
            expect(await store.readRevision()).toBe(committed.revision)
            for (const invalid of [
                { fields: ['username', 'username'] },
                { orders: ['username'] },
                { members: { modules: ['module-a', 'module-a'] } },
            ]) {
                await expect(store.readRootSelection(invalid as never)).rejects.toThrow(TypeError)
            }
            await lease.release()
            await expect(lease.readRootSelection(selection)).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it.each(['root', 'rootMutations'] as const)(
            'isolates occurrence-located owner heads across a pinned reorder with %s',
            async (mode) => {
                const { store } = await createHarness()
                const database = structuredClone(fixtureDatabase)
                database.modules = [
                    {
                        id: 'module-1',
                        name: 'First duplicate',
                        description: '',
                        assets: [
                            ['first', 'assets/first.bin', 'BIN'],
                            ['first', 'assets/first.bin', 'BIN'],
                        ],
                    },
                    {
                        id: 'module-2',
                        name: 'Second duplicate',
                        description: '',
                        assets: [],
                    },
                ]
                database.personas = [
                    {
                        id: 'persona-1',

                        name: 'Stable ID and absent assets',
                        personaPrompt: '',
                        icon: '',
                        embeddedModule: {
                            id: 'embedded-1',
                            name: 'Absent assets',
                            description: '',
                        },
                    },
                    {
                        id: 'persona-2',

                        name: 'Stable ID and present assets',
                        personaPrompt: '',
                        icon: '',
                        embeddedModule: {
                            id: 'embedded-2',
                            name: 'Present assets',
                            description: '',
                            assets: [['persona', 'assets/persona.bin', 'OddExt']],
                        },
                    },
                ]
                const imported = await store.replaceFromDatabase(database)
                const root = (await store.readRoot()).value
                const originalHeads: AssetOwnerHead[] = [
                    {
                        owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                        present: true,
                        manifestHash: '11'.repeat(32),
                        entryCount: 2,
                    },
                    {
                        owner: { kind: 'root-module-assets', moduleId: database.modules?.[1 ]?.id ?? 'missing-module' },
                        present: true,
                        manifestHash: '22'.repeat(32),
                        entryCount: 0,
                    },
                    {
                        owner: { kind: 'persona-embedded-module-assets', personaId: database.personas?.[0]?.id ?? 'missing-persona', moduleId: database.personas?.[0]?.embeddedModule?.id ?? 'missing-module' },
                        present: false,
                        manifestHash: null,
                        entryCount: 0,
                    },
                    {
                        owner: { kind: 'persona-embedded-module-assets', personaId: database.personas?.[1]?.id ?? 'missing-persona', moduleId: database.personas?.[1]?.embeddedModule?.id ?? 'missing-module' },
                        present: true,
                        manifestHash: '33'.repeat(32),
                        entryCount: 1,
                    },
                ]
                const shadowed = await store.commit({
                    expectedRevision: imported.revision,
                    root,
                    assetOwnerHeads: originalHeads,
                })
                const lease = await store.acquireRevision(shadowed.revision)
                const reorderedRoot = structuredClone(root)
                reorderedRoot.modules.reverse()
                const reorderedHeads: AssetOwnerHead[] = [
                    {
                        owner: { kind: 'root-module-assets', moduleId: reorderedRoot.modules?.[0 ]?.id ?? 'missing-module' },
                        present: true,
                        manifestHash: '22'.repeat(32),
                        entryCount: 0,
                    },
                    {
                        owner: { kind: 'root-module-assets', moduleId: reorderedRoot.modules?.[1 ]?.id ?? 'missing-module' },
                        present: true,
                        manifestHash: '11'.repeat(32),
                        entryCount: 2,
                    },
                ]

                const reordered = await store.commit({
                    expectedRevision: shadowed.revision,
                    ...(mode === 'root'
                        ? { root: reorderedRoot }
                        : {
                              rootMutations: [
                                  {
                                      type: 'set' as const,
                                      key: 'modules',
                                      value: reorderedRoot.modules,
                                  },
                              ],
                          }),
                    assetOwnerHeads: reorderedHeads,
                })

                expect(
                    await store.readAssetOwnerHead({
                        kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module',
                    }),
                ).toEqual({ revision: reordered.revision, value: reorderedHeads[1] })
                expect(
                    await store.readAssetOwnerHead({
                        kind: 'persona-embedded-module-assets', personaId: database.personas?.[0]?.id ?? 'missing-persona', moduleId: database.personas?.[0]?.embeddedModule?.id ?? 'missing-module',
                    }),
                ).toEqual({ revision: reordered.revision, value: originalHeads[2] })
                expect(
                    await lease.readAssetOwnerHead({
                        kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module',
                    }),
                ).toEqual({ revision: shadowed.revision, value: originalHeads[0] })
                expect(
                    await lease.readAssetOwnerHead({
                        kind: 'persona-embedded-module-assets', personaId: database.personas?.[0]?.id ?? 'missing-persona', moduleId: database.personas?.[0]?.embeddedModule?.id ?? 'missing-module',
                    }),
                ).toEqual({ revision: shadowed.revision, value: originalHeads[2] })
                await lease.release()
            },
        )

        it('rejects stale or invalid owner-head commits without changing parent data', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [{
                id: 'module',
                name: 'Module',
                description: '',
                assets: [['kept', 'assets/kept.bin', 'BIN']],
            }]
            const imported = await store.replaceFromDatabase(database)
            const originalRoot = (await store.readRoot()).value
            const validHead: AssetOwnerHead = {
                owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                present: true,
                manifestHash: '44'.repeat(32),
                entryCount: 1,
            }
            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: originalRoot,
                assetOwnerHeads: [validHead],
            })
            const invalidRoot = structuredClone(originalRoot)
            invalidRoot.username = 'must not commit'
            const invalidHead = {
                ...validHead,
                manifestHash: 'INVALID',
            } as unknown as AssetOwnerHead

            await expect(store.commit({
                expectedRevision: committed.revision,
                root: invalidRoot,
                assetOwnerHeads: [invalidHead],
            })).rejects.toThrow('manifestHash')
            await expect(store.commit({
                expectedRevision: imported.revision,
                root: invalidRoot,
                assetOwnerHeads: [validHead],
            })).rejects.toBeInstanceOf(RevisionConflictError)

            expect(await store.readRoot()).toEqual({
                revision: committed.revision,
                value: originalRoot,
            })
            expect(await store.readAssetOwnerHead(validHead.owner)).toEqual({
                revision: committed.revision,
                value: validHead,
            })
        })

        it('preserves a character shadow head when unrelated parent fields change', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.characters[0].additionalAssets = [
                ['duplicate', 'assets/duplicate.bin', 'BIN'],
                ['duplicate', 'assets/duplicate.bin', 'BIN'],
            ]
            const imported = await store.replaceFromDatabase(database)
            const detail = (await store.readCharacter(database.characters[0].chaId))!.value
            const head: AssetOwnerHead = {
                owner: {
                    kind: 'character-additional-assets',
                    characterId: database.characters[0].chaId,
                },
                present: true,
                manifestHash: '55'.repeat(32),
                entryCount: 2,
            }
            const shadowed = await store.commit({
                expectedRevision: imported.revision,
                character: detail,
                assetOwnerHeads: [head],
            })

            expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                revision: shadowed.revision,
                value: head,
            })
            const changed = await store.commit({
                expectedRevision: shadowed.revision,
                character: { ...detail, name: 'Changed through the legacy path' },
            })

            expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                revision: changed.revision,
                value: head,
            })
            expect((await store.readCharacter(database.characters[0].chaId))!.revision).toBe(
                changed.revision,
            )

            const invalidated = await store.commit({
                expectedRevision: changed.revision,
                character: {
                    ...detail,
                    additionalAssets: [['replacement', 'assets/replacement.bin', 'BIN']],
                },
            })
            expect(invalidated.revision).toBe(changed.revision + 1)
            expect(await store.readAssetOwnerHead(head.owner)).toBeNull()
        })

        it('preserves root owner heads when unrelated root fields change', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [{
                id: 'module',
                name: 'Module',
                description: '',
                assets: [['kept', 'assets/kept.bin', 'BIN']],
            }]
            const imported = await store.replaceFromDatabase(database)
            const root = (await store.readRoot()).value
            const head: AssetOwnerHead = {
                owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                present: true,
                manifestHash: '56'.repeat(32),
                entryCount: 1,
            }
            const shadowed = await store.commit({
                expectedRevision: imported.revision,
                root,
                assetOwnerHeads: [head],
            })

            const changed = await store.commit({
                expectedRevision: shadowed.revision,
                root: { ...root, username: 'Unrelated root change' },
            })

            expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                revision: changed.revision,
                value: head,
            })

            const changedModules = structuredClone(root.modules!)
            changedModules[0].assets = [['replacement', 'assets/replacement.bin', 'BIN']]
            const invalidated = await store.commit({
                expectedRevision: changed.revision,
                root: { ...root, modules: changedModules },
            })
            expect(invalidated.revision).toBe(changed.revision + 1)
            expect(await store.readAssetOwnerHead(head.owner)).toBeNull()
        })

        it('preserves omitted owner heads by stable module IDs during reorder', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [
                {
                    id: 'module-a',
                    name: 'Module A',
                    description: '',
                    assets: [['a', 'assets/a.bin', 'BIN']],
                },
                {
                    id: 'module-b',
                    name: 'Module B',
                    description: '',
                    assets: [['b', 'assets/b.bin', 'BIN']],
                },
            ]
            const imported = await store.replaceFromDatabase(database)
            const root = (await store.readRoot()).value
            const heads: AssetOwnerHead[] = [
                {
                    owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '57'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: { kind: 'root-module-assets', moduleId: database.modules?.[1 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '58'.repeat(32),
                    entryCount: 1,
                },
            ]
            const shadowed = await store.commit({
                expectedRevision: imported.revision,
                root,
                assetOwnerHeads: heads,
            })
            const reorderedRoot = structuredClone(root)
            reorderedRoot.modules!.reverse()

            const reordered = await store.commit({
                expectedRevision: shadowed.revision,
                root: reorderedRoot,
            })

            expect(await store.readAssetOwnerHead({
                kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module',
            })).toEqual({
                revision: reordered.revision,
                value: heads[0],
            })
            expect(await store.readAssetOwnerHead({
                kind: 'root-module-assets', moduleId: database.modules?.[1 ]?.id ?? 'missing-module',
            })).toEqual({
                revision: reordered.revision,
                value: heads[1],
            })
        })

        it('validates a character owner head against the final same-ID parent atomically', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const imported = await store.replaceFromDatabase(database)
            const earlierDetail = (await store.readCharacter('char-a'))!.value
            earlierDetail.additionalAssets = [['earlier', 'assets/earlier.bin', 'BIN']]
            const finalCharacter = structuredClone(
                database.characters.find((character) => character.chaId === 'char-a')!,
            )
            finalCharacter.additionalAssets = [
                ['final-a', 'assets/final-a.bin', 'BIN'],
                ['final-b', 'assets/final-b.bin', 'OddExt'],
            ]
            const owner = {
                kind: 'character-additional-assets' as const,
                characterId: 'char-a',
            }
            const finalHead: AssetOwnerHead = {
                owner,
                present: true,
                manifestHash: '66'.repeat(32),
                entryCount: 2,
            }
            const committed = await store.commit({
                expectedRevision: imported.revision,
                characterDetails: [earlierDetail],
                replaceCharacter: finalCharacter,
                assetOwnerHeads: [finalHead],
            })

            const storedCharacter = await store.readCharacter('char-a')
            expect(storedCharacter?.value.additionalAssets).toEqual(
                finalCharacter.additionalAssets,
            )
            expect(await store.readAssetOwnerHead(owner)).toEqual({
                revision: committed.revision,
                value: finalHead,
            })

            const rootBefore = await store.readRoot()
            const earlierHead: AssetOwnerHead = {
                ...finalHead,
                manifestHash: '77'.repeat(32),
                entryCount: 1,
            }
            await expect(store.commit({
                expectedRevision: committed.revision,
                root: { ...rootBefore.value, username: 'must not commit' },
                characterDetails: [earlierDetail],
                replaceCharacter: finalCharacter,
                assetOwnerHeads: [earlierHead],
            })).rejects.toThrow('entryCount')

            expect(await store.readRoot()).toEqual(rootBefore)
            expect(await store.readCharacter('char-a')).toEqual(storedCharacter)
            expect(await store.readAssetOwnerHead(owner)).toEqual({
                revision: committed.revision,
                value: finalHead,
            })
        })

        it('isolates exact asset alias metadata across a pinned overwrite', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const original = {
                key: 'assets/shared.bin',
                objectHash: '11'.repeat(32),
                kind: 'asset' as const,
                size: 3,
                mime: 'application/octet-stream',
                name: 'Shared Original',
                ext: 'BIN',
            }
            const first = await store.commitAssetAlias(original, imported.revision)
            const lease = await store.acquireRevision(first.revision)
            const replacement = {
                key: original.key,
                objectHash: '22'.repeat(32),
                kind: 'asset' as const,
                size: 7,
                mime: 'application/octet-stream',
                name: 'Shared Replacement',
                ext: 'BIN',
            }

            const second = await store.commitAssetAlias(replacement, first.revision)

            expect(await store.readAssetAlias({ kind: original.kind, key: original.key })).toEqual({
                revision: second.revision,
                value: replacement,
            })
            expect(await lease.readAssetAlias({ kind: original.kind, key: original.key })).toEqual({
                revision: first.revision,
                value: original,
            })
            await lease.release()
        })

        it('reads found asset aliases by unique keys at the exact current and leased revisions', async () => {
            const { store } = await createHarness()
            const sharedKey = 'assets/batch-shared.bin'
            const asset: AssetAlias = {
                key: sharedKey,
                objectHash: '13'.repeat(32),
                kind: 'asset',
                size: 3,
                mime: 'application/octet-stream',
                name: 'Batch asset',
                ext: 'bin',
            }
            const inlay: AssetAlias = {
                key: sharedKey,
                objectHash: '14'.repeat(32),
                kind: 'inlay',
                size: 4,
                mime: 'image/webp',
                name: 'Batch inlay',
                ext: 'webp',
                inlayType: 'image',
            }
            const imported = await store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                undefined,
                [asset, inlay],
            )
            const lease = await store.acquireRevision(imported.revision)
            const replacement = { ...asset, objectHash: '15'.repeat(32), size: 5 }
            const committed = await store.commitAssetAlias(replacement, imported.revision)

            expect(await store.readAssetAliasesByKeys('asset', [sharedKey, 'assets/missing.bin']))
                .toEqual({ revision: committed.revision, value: [replacement] })
            expect(await store.readAssetAliasesByKeys('inlay', [sharedKey]))
                .toEqual({ revision: committed.revision, value: [inlay] })
            expect(await lease.readAssetAliasesByKeys('asset', [sharedKey, 'assets/missing.bin']))
                .toEqual({ revision: imported.revision, value: [asset] })
            await lease.release()
        })

        it('accepts exactly 512 asset alias keys', async () => {
            const { store } = await createHarness()
            const aliases: AssetAlias[] = Array.from({ length: 512 }, (_, index) => ({
                key: `assets/batch-${index}.bin`,
                objectHash: index.toString(16).padStart(64, '0'),
                kind: 'asset',
                size: index,
                mime: 'application/octet-stream',
                name: `Batch ${index}`,
                ext: 'bin',
            }))
            const imported = await store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                undefined,
                aliases,
            )

            const result = await store.readAssetAliasesByKeys(
                'asset',
                aliases.map((alias) => alias.key),
            )

            expect(result.revision).toBe(imported.revision)
            expect(new Map(result.value.map((alias) => [alias.key, alias]))).toEqual(
                new Map(aliases.map((alias) => [alias.key, alias])),
            )
        })

        it('rejects invalid asset alias key batches', async () => {
            const { store } = await createHarness()
            const keys = Array.from({ length: 513 }, (_, index) => `assets/${index}.bin`)

            await expect(store.readAssetAliasesByKeys('asset', [])).rejects.toThrow('between 1 and 512')
            await expect(store.readAssetAliasesByKeys('asset', ['duplicate', 'duplicate']))
                .rejects.toThrow('unique')
            await expect(store.readAssetAliasesByKeys('asset', keys)).rejects.toThrow('between 1 and 512')
            await expect(store.readAssetAliasesByKeys('invalid' as 'asset', ['assets/valid.bin']))
                .rejects.toThrow('kind')
            await expect(store.readAssetAliasesByKeys(
                'asset',
                ['assets/valid.bin', null] as unknown as string[],
            )).rejects.toThrow('string')
        })

        it('commits imported character and module aliases in one revision', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const root = structuredClone((await store.readRoot()).value)
            root.modules = [{
                id: 'native-module',
                name: 'Native module',
                description: '',
                assets: [['module asset', 'assets/native-module.bin', 'BIN']],
            }]
            const character = structuredClone(fixtureDatabase.characters[0])
            character.chaId = 'native-character'
            character.name = 'Native character'
            character.additionalAssets = [
                ['character asset', 'assets/native-character.bin', 'BIN'],
            ]
            const aliases: AssetAlias[] = [
                {
                    key: 'assets/native-character.bin',
                    objectHash: '91'.repeat(32),
                    kind: 'asset',
                    size: 4,
                    mime: 'application/octet-stream',
                    name: 'native-character.bin',
                    ext: 'BIN',
                },
                {
                    key: 'assets/native-module.bin',
                    objectHash: '92'.repeat(32),
                    kind: 'asset',
                    size: 5,
                    mime: 'application/octet-stream',
                    name: 'native-module.bin',
                    ext: 'BIN',
                },
            ]
            const ownerHeads: AssetOwnerHead[] = [
                {
                    owner: {
                        kind: 'character-additional-assets',
                        characterId: character.chaId,
                    },
                    present: true,
                    manifestHash: '93'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: { kind: 'root-module-assets', moduleId: root.modules?.[0 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '94'.repeat(32),
                    entryCount: 1,
                },
            ]

            const committed = await store.commit({
                expectedRevision: imported.revision,
                root,
                addCharacter: character,
                assetAliases: aliases,
                assetOwnerHeads: ownerHeads,
            })

            expect((await store.readCharacter(character.chaId))?.revision).toBe(committed.revision)
            expect((await store.readRoot()).revision).toBe(committed.revision)
            for (const alias of aliases) {
                expect(await store.readAssetAlias({ kind: alias.kind, key: alias.key })).toEqual({
                    revision: committed.revision,
                    value: alias,
                })
            }
            for (const head of ownerHeads) {
                expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                    revision: committed.revision,
                    value: head,
                })
            }
        })

        it('keeps colon-bearing character and conversation ids distinct', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const template = fixtureDatabase.characters[0]
            const first = structuredClone(template)
            first.chaId = 'colliding:character'
            first.name = 'Colliding One'
            first.chats = [{
                ...structuredClone(template.chats[0]),
                id: 'shared',
                name: 'First chat',
                message: [{ role: 'user', data: 'first payload', chatId: 'first-msg' }],
            }]
            const second = structuredClone(template)
            second.chaId = 'colliding'
            second.name = 'Colliding Two'
            second.chats = [{
                ...structuredClone(template.chats[0]),
                id: 'character:shared',
                name: 'Second chat',
                message: [{ role: 'user', data: 'second payload', chatId: 'second-msg' }],
            }]

            const one = await store.commit({
                expectedRevision: imported.revision,
                addCharacter: first,
            })
            const two = await store.commit({
                expectedRevision: one.revision,
                addCharacter: second,
            })

            expect((await store.readConversation('colliding:character', 'shared'))?.value.message)
                .toMatchObject([{ data: 'first payload' }])
            expect((await store.readConversation('colliding', 'character:shared'))?.value.message)
                .toMatchObject([{ data: 'second payload' }])

            await store.commit({
                expectedRevision: two.revision,
                conversations: [{
                    type: 'delete',
                    characterId: 'colliding',
                    conversationId: 'character:shared',
                }],
            })

            expect(await store.readConversation('colliding', 'character:shared')).toBeNull()
            expect((await store.readConversation('colliding:character', 'shared'))?.value.message)
                .toMatchObject([{ data: 'first payload' }])
        })

        it('rejects an imported alias batch without exposing its character or module', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const beforeRoot = await store.readRoot()
            const root = structuredClone(beforeRoot.value)
            root.modules = [{
                id: 'rejected-native-module',
                name: 'Rejected native module',
                description: '',
                assets: [['module asset', 'assets/rejected-module.bin', 'BIN']],
            }]
            const character = structuredClone(fixtureDatabase.characters[0])
            character.chaId = 'rejected-native-character'
            character.additionalAssets = [
                ['character asset', 'assets/rejected-character.bin', 'BIN'],
            ]
            const invalidAlias = {
                key: 'assets/rejected-character.bin',
                objectHash: 'INVALID',
                kind: 'asset',
                size: 4,
                mime: 'application/octet-stream',
                name: 'rejected-character.bin',
                ext: 'BIN',
            } as unknown as AssetAlias

            await expect(store.commit({
                expectedRevision: imported.revision,
                root,
                addCharacter: character,
                assetAliases: [invalidAlias],
            })).rejects.toThrow('objectHash')

            expect(await store.readRoot()).toEqual(beforeRoot)
            expect(await store.readCharacter(character.chaId)).toBeNull()
            expect(await store.readAssetAlias({
                kind: 'asset',
                key: invalidAlias.key,
            })).toBeNull()
        })

        it('keeps asset and inlay aliases with the same logical key independent', async () => {
            const { store } = await createHarness()
            const sharedKey = 'shared/same-key.bin'
            const asset = {
                key: sharedKey,
                objectHash: '31'.repeat(32),
                kind: 'asset' as const,
                size: 3,
                mime: 'application/octet-stream',
                name: 'Shared asset',
                ext: 'bin',
            }
            const inlay = {
                key: sharedKey,
                objectHash: '41'.repeat(32),
                kind: 'inlay' as const,
                size: 4,
                mime: 'image/webp',
                name: 'Shared inlay',
                ext: 'webp',
                inlayType: 'image' as const,
                width: 16,
                height: 9,
            }
            const imported = await store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                undefined,
                [asset, inlay],
            )
            const lease = await store.acquireRevision(imported.revision)
            const updatedAsset = {
                ...asset,
                objectHash: '51'.repeat(32),
                size: 5,
                name: 'Updated shared asset',
            }

            const committed = await store.commitAssetAlias(updatedAsset, imported.revision)

            expect(await store.readAssetAlias({ kind: 'asset', key: sharedKey })).toEqual({
                revision: committed.revision,
                value: updatedAsset,
            })
            expect(await store.readAssetAlias({ kind: 'inlay', key: sharedKey })).toEqual({
                revision: committed.revision,
                value: inlay,
            })
            expect(await lease.readAssetAlias({ kind: 'asset', key: sharedKey })).toEqual({
                revision: imported.revision,
                value: asset,
            })
            expect(await lease.readAssetAlias({ kind: 'inlay', key: sharedKey })).toEqual({
                revision: imported.revision,
                value: inlay,
            })
            await lease.release()
        })

        it('pages and deletes typed aliases without changing the pinned generation', async () => {
            const { store } = await createHarness()
            const sharedKey = 'shared/catalog-key'
            const asset: AssetAlias = {
                key: sharedKey,
                objectHash: '12'.repeat(32),
                kind: 'asset',
                size: 1,
                mime: 'application/octet-stream',
                name: 'Asset',
                ext: 'bin',
            }
            const inlay: AssetAlias = {
                key: sharedKey,
                objectHash: '34'.repeat(32),
                kind: 'inlay',
                size: 1,
                mime: 'audio/ogg',
                name: 'Inlay',
                ext: 'ogg',
                inlayType: 'audio',
            }
            const imported = await store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                undefined,
                [inlay, asset],
            )
            const lease = await store.acquireRevision(imported.revision)

            const first = await store.listAssetAliases({ limit: 1 })
            expect(first).toEqual({
                revision: imported.revision,
                items: [asset],
                nextCursor: expect.any(String),
            })
            expect(await store.listAssetAliases({
                limit: 1,
                cursor: first.nextCursor,
            })).toEqual({ revision: imported.revision, items: [inlay] })
            expect(await lease.listAssetAliases({ kind: 'asset', limit: 4 })).toEqual({
                revision: imported.revision,
                items: [asset],
            })

            const deleted = await store.deleteAssetAlias(
                { kind: 'asset', key: sharedKey },
                imported.revision,
            )
            expect(await store.readAssetAlias({ kind: 'asset', key: sharedKey })).toBeNull()
            expect(await store.readAssetAlias({ kind: 'inlay', key: sharedKey })).toEqual({
                revision: deleted.revision,
                value: inlay,
            })
            expect(await lease.readAssetAlias({ kind: 'asset', key: sharedKey })).toEqual({
                revision: imported.revision,
                value: asset,
            })
            await lease.release()
        })

        it('commits aliases and owner heads in one revision', async () => {
            const { store, reopen } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [{
                id: 'migration-module',
                name: 'Migration module',
                description: '',
                assets: [['asset', 'assets/migrated.bin', 'BIN']],
            }]
            const initial = await store.replaceFromDatabase(database)
            const lease = await store.acquireRevision(initial.revision)
            const alias: AssetAlias = {
                key: 'assets/migrated.bin',
                objectHash: '56'.repeat(32),
                kind: 'asset',
                size: 3,
                mime: 'application/octet-stream',
                name: 'Migrated',
                ext: 'BIN',
            }
            const head: AssetOwnerHead = {
                owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                present: true,
                manifestHash: '78'.repeat(32),
                entryCount: 1,
            }

            const activated = await store.commit({
                expectedRevision: initial.revision,
                root: database,
                assetAliases: [alias],
                assetOwnerHeads: [head],
            })

            expect(await store.readAssetAlias({ kind: 'asset', key: alias.key })).toEqual({
                revision: activated.revision,
                value: alias,
            })
            expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                revision: activated.revision,
                value: head,
            })
            expect(await lease.readAssetAlias({ kind: 'asset', key: alias.key })).toBeNull()
            await lease.release()

            const reopened = await reopen()
            expect(await reopened.readAssetAlias({ kind: 'asset', key: alias.key })).toEqual({
                revision: activated.revision,
                value: alias,
            })
        })

        it('rolls back rejected or stale asset metadata commits', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const initial = await store.replaceFromDatabase(database)
            const invalidHead = {
                owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                present: true,
                manifestHash: 'invalid',
                entryCount: 0,
            } as unknown as AssetOwnerHead

            await expect(store.commit({
                expectedRevision: initial.revision,
                assetOwnerHeads: [invalidHead],
            })).rejects.toThrow('manifestHash')
            expect((await store.readRoot()).revision).toBe(initial.revision)

            const changed = await store.commit({
                expectedRevision: initial.revision,
                root: { ...(await store.readRoot()).value, username: 'changed' },
            })
            await expect(store.commit({
                expectedRevision: initial.revision,
                assetOwnerHeads: [],
            })).rejects.toBeInstanceOf(RevisionConflictError)
            expect((await store.readRoot()).revision).toBe(changed.revision)
        })

        it('preserves repository aliases and only unchanged owner heads across a database-only replacement', async () => {
            const { store, reopen } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [
                {
                    id: 'kept-module',
                    name: 'Kept module',
                    description: '',
                    assets: [['kept', 'assets/kept.bin', 'BIN']],
                },
                {
                    id: 'changed-module',
                    name: 'Changed module',
                    description: '',
                    assets: [['old', 'assets/old.bin', 'BIN']],
                },
            ]
            database.characters[0].additionalAssets = [
                ['character', 'assets/character.bin', 'BIN'],
            ]
            database.personas = [{
                id: 'persona-owner',
                name: 'Absent module assets',
                personaPrompt: '',
                icon: '',
                embeddedModule: {
                    id: 'persona-module',
                    name: 'Persona module',
                    description: '',
                },
            }]
            const imported = await store.replaceFromDatabase(database)
            const aliases: AssetAlias[] = [
                {
                    key: 'assets/kept.bin',
                    objectHash: '61'.repeat(32),
                    kind: 'asset',
                    size: 4,
                    mime: 'application/octet-stream',
                    name: 'Kept',
                    ext: 'BIN',
                },
                {
                    key: 'assets/old.bin',
                    objectHash: '62'.repeat(32),
                    kind: 'asset',
                    size: 3,
                    mime: 'application/octet-stream',
                    name: 'Old',
                    ext: 'BIN',
                },
            ]
            const heads: AssetOwnerHead[] = [
                {
                    owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '63'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: { kind: 'root-module-assets', moduleId: database.modules?.[1 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '64'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: {
                        kind: 'character-additional-assets',
                        characterId: database.characters[0].chaId,
                    },
                    present: true,
                    manifestHash: '68'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: { kind: 'persona-embedded-module-assets', personaId: database.personas?.[0]?.id ?? 'missing-persona', moduleId: database.personas?.[0]?.embeddedModule?.id ?? 'missing-module' },
                    present: false,
                    manifestHash: null,
                    entryCount: 0,
                },
            ]
            const assetsActivated = await store.commit({
                expectedRevision: imported.revision,
                root: database,
                characterDetails: assetOwnerCharacterDetails(database),
                assetAliases: aliases,
                assetOwnerHeads: heads,
            })
            const replacement = structuredClone(database)
            replacement.username = 'Database-only replacement'
            replacement.modules[1].assets = [['new', 'assets/new.bin', 'BIN']]
            replacement.personas[0].embeddedModule!.assets = []

            const replaced = await store.replaceFromDatabase(replacement, assetsActivated.revision)

            expect(await store.listAssetAliases({ limit: 8 })).toEqual({
                revision: replaced.revision,
                items: aliases,
            })
            const ownerExpectations = [
                { head: heads[0], retained: true },
                { head: heads[1], retained: false },
                { head: heads[2], retained: true },
                { head: heads[3], retained: false },
            ]
            for (const { head, retained } of ownerExpectations) {
                expect(await store.readAssetOwnerHead(head.owner)).toEqual(retained
                    ? { revision: replaced.revision, value: head }
                    : null)
            }

            const reopened = await reopen()
            expect(await reopened.readAssetAlias({ kind: 'asset', key: aliases[0].key })).toEqual({
                revision: replaced.revision,
                value: aliases[0],
            })
            for (const { head, retained } of ownerExpectations) {
                expect(await reopened.readAssetOwnerHead(head.owner)).toEqual(retained
                    ? { revision: replaced.revision, value: head }
                    : null)
            }
        })

        it('preserves an owner head when nested object key insertion order changes', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [{
                id: 'semantic-module',
                name: 'Semantic module',
                description: '',
                assets: [[{
                    metadata: { first: 1, second: 2 },
                }]] as unknown as [string, string, string][],
            }]
            const imported = await store.replaceFromDatabase(database)
            const head: AssetOwnerHead = {
                owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                present: true,
                manifestHash: '69'.repeat(32),
                entryCount: 1,
            }
            const activated = await store.commit({
                expectedRevision: imported.revision,
                root: database,
                assetOwnerHeads: [head],
            })
            const replacement = structuredClone(database)
            replacement.modules[0].assets = [[{
                metadata: { second: 2, first: 1 },
            }]] as unknown as [string, string, string][]

            const replaced = await store.replaceFromDatabase(replacement, activated.revision)

            expect(await store.readAssetOwnerHead(head.owner)).toEqual({
                revision: replaced.revision,
                value: head,
            })
        })

        it('drops owner heads for malformed replacement parents without failing the replacement', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.modules = [{
                id: 'kept-module',
                name: 'Kept module',
                description: '',
                assets: [['kept', 'assets/kept.bin', 'BIN']],
            }]
            database.personas = [{
                id: 'persona-owner',
                name: 'Persona',
                personaPrompt: '',
                icon: '',
                embeddedModule: {
                    id: 'persona-module',
                    name: 'Persona module',
                    description: '',
                    assets: [['persona', 'assets/persona.bin', 'BIN']],
                },
            }]
            database.characters[0].additionalAssets = [['c', 'assets/c.bin', 'BIN']]
            const alias: AssetAlias = {
                key: 'assets/kept.bin',
                objectHash: '71'.repeat(32),
                kind: 'asset',
                size: 4,
                mime: 'application/octet-stream',
                name: 'Kept',
                ext: 'BIN',
            }
            const heads: AssetOwnerHead[] = [
                {
                    owner: { kind: 'root-module-assets', moduleId: database.modules?.[0 ]?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '72'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: { kind: 'persona-embedded-module-assets', personaId: database.personas?.[0]?.id ?? 'missing-persona', moduleId: database.personas?.[0]?.embeddedModule?.id ?? 'missing-module' },
                    present: true,
                    manifestHash: '73'.repeat(32),
                    entryCount: 1,
                },
                {
                    owner: {
                        kind: 'character-additional-assets',
                        characterId: database.characters[0].chaId,
                    },
                    present: true,
                    manifestHash: '74'.repeat(32),
                    entryCount: 1,
                },
            ]
            const imported = await store.replaceFromDatabase(database)
            const activated = await store.commit({
                expectedRevision: imported.revision,
                root: database,
                characterDetails: assetOwnerCharacterDetails(database),
                assetAliases: [alias],
                assetOwnerHeads: heads,
            })
            const replacement = structuredClone(database)
            replacement.username = 'Malformed replacement parents'
            replacement.modules = null as unknown as Database['modules']
            replacement.personas[0].embeddedModule = null as unknown as
                Database['personas'][number]['embeddedModule']
            replacement.characters[0].additionalAssets = null as unknown as
                Database['characters'][number]['additionalAssets']

            const replaced = await store.replaceFromDatabase(replacement, activated.revision)

            for (const head of heads) {
                expect(await store.readAssetOwnerHead(head.owner)).toBeNull()
            }
            expect(await store.readAssetAlias({ kind: 'asset', key: alias.key })).toEqual({
                revision: replaced.revision,
                value: alias,
            })
        })

        it('activates staged zero-byte and missing-payload aliases across reopen', async () => {
            const { store, reopen } = await createHarness()
            const initial = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const zeroByte = {
                key: 'assets/empty.bin',
                objectHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
                kind: 'asset' as const,
                size: 0,
                mime: 'application/octet-stream',
                name: '',
                ext: '',
            }
            const missingPayload = {
                key: 'inlay/missing',
                objectHash: null,
                kind: 'inlay' as const,
                size: 0,
                mime: 'image/png',
                name: 'Missing payload',
                ext: 'PNG',
                inlayType: 'image' as const,
                width: 0,
                height: 0,
            }
            const duplicateBytesAlias = {
                ...zeroByte,
                key: 'assets/empty-copy.dat',
                name: 'Empty Copy',
                ext: 'DAT',
            }

            const replaced = await store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                initial.revision,
                [zeroByte, duplicateBytesAlias, missingPayload],
            )
            const reopened = await reopen()

            expect(await reopened.readAssetAlias({
                kind: 'asset',
                key: 'assets/not-present.bin',
            })).toBeNull()
            expect(await reopened.readAssetAlias({ kind: zeroByte.kind, key: zeroByte.key })).toEqual({
                revision: replaced.revision,
                value: zeroByte,
            })
            expect(await reopened.readAssetAlias({
                kind: missingPayload.kind,
                key: missingPayload.key,
            })).toEqual({
                revision: replaced.revision,
                value: missingPayload,
            })
            expect(await reopened.readAssetAlias({
                kind: duplicateBytesAlias.kind,
                key: duplicateBytesAlias.key,
            })).toEqual({
                revision: replaced.revision,
                value: duplicateBytesAlias,
            })
        })

        it('rejects an invalid alias batch without exposing a partial alias or revision', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const valid = {
                key: 'assets/prepared.bin',
                objectHash: '33'.repeat(32),
                kind: 'asset' as const,
                size: 1,
                mime: 'application/octet-stream',
                name: 'Prepared',
                ext: 'bin',
            }
            const invalid = {
                ...valid,
                key: 'assets/invalid.bin',
                objectHash: 'INVALID',
            }

            await expect(store.replaceFromDatabase(
                structuredClone(fixtureDatabase),
                imported.revision,
                [valid, invalid],
            )).rejects.toThrow('objectHash')

            expect((await store.readRoot()).revision).toBe(imported.revision)
            expect(await store.readAssetAlias({ kind: valid.kind, key: valid.key })).toBeNull()
            expect(await store.readAssetAlias({ kind: invalid.kind, key: invalid.key })).toBeNull()
        })

        it('rejects aliases whose metadata does not match their kind', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const base = {
                key: 'assets/discriminated.bin',
                objectHash: '44'.repeat(32),
                size: 1,
                mime: 'application/octet-stream',
                name: 'Discriminated',
                ext: 'bin',
            }
            const inlayWithoutType = { ...base, kind: 'inlay' as const }
            const assetWithInlayMetadata = {
                ...base,
                kind: 'asset' as const,
                inlayType: 'image' as const,
                width: 1,
                height: 1,
            }

            await expect(store.commitAssetAlias(
                inlayWithoutType as unknown as AssetAlias,
                imported.revision,
            )).rejects.toThrow('inlayType')
            await expect(store.commitAssetAlias(
                assetWithInlayMetadata as unknown as AssetAlias,
                imported.revision,
            )).rejects.toThrow('Inlay metadata')

            expect((await store.readRoot()).revision).toBe(imported.revision)
            expect(await store.readAssetAlias({ kind: 'asset', key: base.key })).toBeNull()
        })

        it('stores plugin values outside root and materializes the legacy object losslessly', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { fixture: { value: 'stored' } }
            const imported = await store.replaceFromDatabase(database)

            expect((await store.readRoot()).value).not.toHaveProperty('pluginCustomStorage')
            expect(await store.queryPluginStorage()).toEqual({
                revision: imported.revision,
                items: [
                    {
                        owner: UNOWNED_PLUGIN_OWNER,
                        key: 'fixture',
                        byteSize: new TextEncoder().encode(
                            JSON.stringify(database.pluginCustomStorage.fixture),
                        ).byteLength,
                    },
                ],
            })
            expect((await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'fixture'))?.value).toEqual(
                database.pluginCustomStorage.fixture,
            )
            expect(await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'missing')).toBeNull()
            expect((await store.materializeDatabase()).pluginCustomStorage).toEqual(
                database.pluginCustomStorage,
            )
            expect((await store.queryPluginStorage(UNOWNED_PLUGIN_OWNER)).items.map(item => item.key)).toEqual(['fixture'])
            expect((await store.queryPluginStorage('another-owner')).items).toEqual([])
            const lease = await store.acquireRevision(imported.revision)
            try {
                expect((await lease.queryPluginStorage(UNOWNED_PLUGIN_OWNER)).items.map(item => item.key)).toEqual(['fixture'])
                expect((await lease.queryPluginStorage('another-owner')).items).toEqual([])
            } finally { await lease.release() }
        })

        it('atomically mutates plugin keys with root under revision CAS', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { alpha: 'old', beta: { keep: false } }
            const imported = await store.replaceFromDatabase(database)
            const root = (await store.readRoot()).value

            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: { ...root, username: 'Plugin commit' },
                pluginStorage: [
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'alpha', value: 'new' },
                    { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'beta' },
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'gamma', value: [1, 2, 3] },
                ],
            })

            expect((await store.readRoot()).value.username).toBe('Plugin commit')
            expect((await store.queryPluginStorage()).items.map((item) => item.key)).toEqual([
                'alpha',
                'gamma',
            ])
            expect((await store.materializeDatabase()).pluginCustomStorage).toEqual({
                alpha: 'new',
                gamma: [1, 2, 3],
            })

            await expect(store.commit({
                expectedRevision: imported.revision,
                root: { ...root, username: 'Stale plugin commit' },
                pluginStorage: [{ type: 'clear', owner: UNOWNED_PLUGIN_OWNER }],
            })).rejects.toBeInstanceOf(RevisionConflictError)
            expect((await store.readRoot()).revision).toBe(committed.revision)
            expect((await store.readRoot()).value.username).toBe('Plugin commit')
            expect((await store.materializeDatabase()).pluginCustomStorage).toEqual({
                alpha: 'new',
                gamma: [1, 2, 3],
            })

            await store.commit({
                expectedRevision: committed.revision,
                pluginStorage: [{ type: 'clear', owner: UNOWNED_PLUGIN_OWNER }],
            })
            expect((await store.queryPluginStorage()).items).toEqual([])
        })

        it('isolates plugin reads through a revision lease and rejects them after release', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { memory: { revision: 1 } }
            const imported = await store.replaceFromDatabase(database)
            const lease = await store.acquireRevision(imported.revision)

            await store.commit({
                expectedRevision: imported.revision,
                pluginStorage: [{ type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'memory', value: { revision: 2 } }],
            })

            expect((await lease.queryPluginStorage()).items.map((item) => item.key)).toEqual([
                'memory',
            ])
            expect((await lease.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'memory'))?.value).toEqual({ revision: 1 })
            expect((await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'memory'))?.value).toEqual({ revision: 2 })
            await lease.release()
            await expect(lease.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'memory')).rejects.toBeInstanceOf(
                SnapshotReleasedError,
            )
        })

        it('preserves legacy Object.keys plugin ordering across mutation and reopen', async () => {
            const { store, reopen } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const storage: Record<string, unknown> = {}
            storage.zeta = 'first string'
            storage['10'] = 'ten'
            storage['2'] = 'two'
            storage['01'] = 'non-index'
            storage['4294967294'] = 'largest index'
            storage['4294967295'] = 'non-index boundary'
            storage['\uffffx'] = 'high unicode'
            database.pluginCustomStorage = storage
            const imported = await store.replaceFromDatabase(database)
            const originalOrder = Object.keys(storage)

            expect((await store.queryPluginStorage()).items.map((item) => item.key)).toEqual(
                originalOrder,
            )
            expect(Object.keys((await store.materializeDatabase()).pluginCustomStorage)).toEqual(
                originalOrder,
            )
            expect((await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, '\uffffx'))?.value).toBe('high unicode')

            const updated = await store.commit({
                expectedRevision: imported.revision,
                pluginStorage: [
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'zeta', value: 'updated in place' },
                    { type: 'delete', owner: UNOWNED_PLUGIN_OWNER, key: 'zeta' },
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'zeta', value: 'reinserted last' },
                ],
            })
            const expectedAfterReinsert = originalOrder.filter((key) => key !== 'zeta')
            expectedAfterReinsert.push('zeta')
            const reopened = await reopen()

            expect((await reopened.queryPluginStorage()).items.map((item) => item.key)).toEqual(
                expectedAfterReinsert,
            )
            expect(Object.keys(
                (await reopened.materializeDatabase(updated.revision)).pluginCustomStorage,
            )).toEqual(expectedAfterReinsert)

            const cleared = await reopened.commit({
                expectedRevision: updated.revision,
                pluginStorage: [
                    { type: 'clear', owner: UNOWNED_PLUGIN_OWNER },
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: 'zeta', value: 'fresh string' },
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '2', value: 2 },
                    { type: 'set', owner: UNOWNED_PLUGIN_OWNER, key: '1', value: 1 },
                ],
            })
            expect((await reopened.queryPluginStorage()).items.map((item) => item.key)).toEqual([
                '1',
                '2',
                'zeta',
            ])
            expect(Object.keys(
                (await reopened.materializeDatabase(cleared.revision)).pluginCustomStorage,
            )).toEqual(['1', '2', 'zeta'])
        })

        it('always materializes empty plugin storage and ignores incidental root fields', async () => {
            const { store } = await createHarness()
            expect((await store.materializeDatabase()).pluginCustomStorage).toEqual({})
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { retained: 0 }
            const imported = await store.replaceFromDatabase(database)
            const root = (await store.readRoot()).value
            await store.commit({
                expectedRevision: imported.revision,
                root: {
                    ...root,
                    pluginCustomStorage: { incidental: 'must not replace records' },
                } as typeof root,
            })

            expect((await store.materializeDatabase()).pluginCustomStorage).toEqual({ retained: 0 })
        })

        it('stores presets outside root and preserves configured ordering and exact values', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))

            expect((await store.readRoot()).value).not.toHaveProperty('botPresets')
            expect(await store.queryPresets()).toEqual({
                revision: imported.revision,
                items: [
                    { id: 'preset-beta', name: 'Preset Beta', image: 'preset-beta.png', configuredIndex: 0 },
                    { id: 'preset-alpha', name: 'Preset Alpha', configuredIndex: 1 },
                ],
            })
            expect((await store.readPreset('preset-alpha'))?.value).toEqual(fixtureDatabase.botPresets[1])
            expect(await store.readPreset('missing')).toBeNull()
            expect((await store.materializeDatabase()).botPresets).toEqual(fixtureDatabase.botPresets)
        })

        it('atomically replaces presets with root and leaves both unchanged after stale CAS', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const root = (await store.readRoot()).value
            const replacement = [
                { ...fixtureDatabase.botPresets[1], name: 'Replacement' },
            ] as Database['botPresets']

            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: { ...root, username: 'Preset commit' },
                replacePresets: replacement,
            })
            expect((await store.readRoot()).value.username).toBe('Preset commit')
            expect((await store.materializeDatabase()).botPresets).toEqual(replacement)

            await expect(
                store.commit({
                    expectedRevision: imported.revision,
                    root: { ...root, username: 'Stale root' },
                    replacePresets: fixtureDatabase.botPresets,
                }),
            ).rejects.toBeInstanceOf(RevisionConflictError)
            expect((await store.readRoot()).revision).toBe(committed.revision)
            expect((await store.readRoot()).value.username).toBe('Preset commit')
            expect((await store.materializeDatabase()).botPresets).toEqual(replacement)
        })

        it('isolates preset reads through a revision lease and rejects them after release', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const lease = await store.acquireRevision(imported.revision)
            await store.commit({
                expectedRevision: imported.revision,
                replacePresets: [{ ...fixtureDatabase.botPresets[0], name: 'New active preset' }],
            })

            expect((await lease.queryPresets()).items.map((item) => item.name)).toEqual([
                'Preset Beta',
                'Preset Alpha',
            ])
            expect((await lease.readPreset('preset-beta'))?.value.name).toBe('Preset Beta')
            await lease.release()
            await expect(lease.queryPresets()).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it('reads detached conversation metadata at the exact current and leased revisions', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const original = database.characters
                .find((character) => character.chaId === 'char-a')!
                .chats.find((conversation) => conversation.id === 'conv-short')!
            const originalMetadata = original as unknown as Record<
                string,
                unknown
            >
            originalMetadata.unknownMetadata = { nested: ['preserved'] }
            delete originalMetadata.folderId
            const imported = await store.replaceFromDatabase(database)
            const lease = await store.acquireRevision(imported.revision)
            const replacement = structuredClone(original)
            replacement.name = 'Changed after lease'
            replacement.message.push({
                role: 'user',
                data: 'later',
                chatId: 'msg-later',
            })
            const changed = await store.commit({
                expectedRevision: imported.revision,
                conversations: [
                    {
                        type: 'replace-range',
                        characterId: 'char-a',
                        conversationId: 'conv-short',
                        start: 0,
                        deleteCount: original.message.length,
                        messages: replacement.message,
                        conversation: replacement,
                    },
                ],
            })

            const current = await store.readConversationMetadata(
                'char-a',
                'conv-short',
            )
            const pinned = await lease.readConversationMetadata(
                'char-a',
                'conv-short',
            )
            const {
                message: _currentMessages,
                ...expectedCurrentConversation
            } = replacement
            const { message: _pinnedMessages, ...expectedPinnedConversation } =
                original
            expect(current).toEqual({
                revision: changed.revision,
                value: {
                    characterId: 'char-a',
                    conversationId: 'conv-short',
                    conversation: expectedCurrentConversation,
                    totalMessages: 3,
                },
            })
            expect(pinned).toEqual({
                revision: imported.revision,
                value: {
                    characterId: 'char-a',
                    conversationId: 'conv-short',
                    conversation: expectedPinnedConversation,
                    totalMessages: 2,
                },
            })
            expect(Object.hasOwn(current!.value.conversation, 'message')).toBe(
                false,
            )
            expect(Object.hasOwn(current!.value.conversation, 'folderId')).toBe(
                false,
            )
            expect(
                await store.readConversationMetadata('char-b', 'conv-short'),
            ).toBeNull()
            expect(
                await store.readConversationMetadata('char-a', 'missing'),
            ).toBeNull()

            ;(
                current!.value.conversation as unknown as Record<
                    string,
                    unknown
                >
            ).name = 'mutated result'
            expect(
                (await store.readConversationMetadata('char-a', 'conv-short'))!
                    .value.conversation.name,
            ).toBe('Changed after lease')

            await lease.release()
            await expect(
                lease.readConversationMetadata('char-a', 'conv-short'),
            ).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it('keeps the acquired revision exact through active commits and staged replacement', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const lease = await store.acquireRevision(imported.revision)
            const root = (await store.readRoot()).value
            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: { ...root, username: 'Committed after lease' },
                deleteCharacterIds: ['char-b'],
                conversations: [
                    {
                        type: 'replace-range',
                        characterId: 'char-a',
                        conversationId: 'conv-short',
                        start: 2,
                        deleteCount: 0,
                        messages: [
                            { role: 'user', data: 'active append', chatId: 'active-append' },
                        ],
                    },
                ],
            })

            expect((await store.readRoot()).value.username).toBe('Committed after lease')
            expect(await store.readCharacter('char-b')).toBeNull()
            expect((await store.readConversation('char-a', 'conv-short'))?.value.message).toHaveLength(3)
            expect(await lease.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-short',
                startIndex: 1,
                limit: 2,
            })).toMatchObject({
                revision: imported.revision,
                value: {
                    startIndex: 1,
                    endIndex: 2,
                    totalMessages: 2,
                    messages: [{ chatId: 'msg-001' }],
                },
            })
            expect(await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-short',
                startIndex: 1,
                limit: 2,
            })).toMatchObject({
                revision: committed.revision,
                value: {
                    startIndex: 1,
                    endIndex: 3,
                    totalMessages: 3,
                    messages: [{ chatId: 'msg-001' }, { chatId: 'active-append' }],
                },
            })

            const replacement = structuredClone(fixtureDatabase)
            replacement.username = 'Staged after lease'
            await store.replaceFromDatabase(replacement, committed.revision)

            expect((await lease.readRoot()).value.username).toBe('Fixture User')
            expect((await lease.readCharacter('char-b'))?.value.name).toBe('Beta')
            expect((await lease.readConversation('char-a', 'conv-short'))?.value.message).toHaveLength(2)
            expect((await store.readRoot()).value.username).toBe('Staged after lease')

            await lease.release()
            await expect(lease.readRoot()).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it('releases shared revision leases independently', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(structuredClone(fixtureDatabase))
            const first = await store.acquireRevision(imported.revision)
            const second = await store.acquireRevision(imported.revision)

            await store.commit({
                expectedRevision: imported.revision,
                root: { ...(await store.readRoot()).value, username: 'New active root' },
            })
            await first.release()

            await expect(first.readRoot()).rejects.toBeInstanceOf(SnapshotReleasedError)
            expect((await second.readRoot()).value.username).toBe('Fixture User')

            await second.release()
            await expect(second.readRoot()).rejects.toBeInstanceOf(SnapshotReleasedError)
        })

        it('queries the character catalog without hydrating conversations', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)

            expect(
                await store.queryCharacters({ order: 'configured', trash: false, limit: 2 }),
            ).toHaveProperty('revision', imported.revision)

            expect(
                (await store.queryCharacters({ order: 'configured', trash: false, limit: 2 })).items.map(
                    (item) => item.id,
                ),
            ).toEqual(['char-b', 'char-a'])
            expect(
                (await store.queryCharacters({ order: 'recent', trash: false, limit: 10 })).items.map(
                    (item) => item.id,
                ),
            ).toEqual(['char-a', 'char-b'])
            expect(
                (await store.queryCharacters({ order: 'configured', trash: false, limit: 2 })).items[0],
            ).toMatchObject({ type: 'character', creatorNotes: '' })
            expect(
                (await store.queryCharacters({ order: 'configured', trash: true, limit: 10 })).items[0],
            ).toMatchObject({ type: 'character', creatorNotes: '', trashTime: 350 })
            expect(
                (
                    await store.queryCharacters({
                        search: 'beta',
                        order: 'configured',
                        trash: false,
                        limit: 10,
                    })
                ).items.map((item) => item.id),
            ).toEqual(['char-b'])

            const detail = await store.readCharacter('char-a')
            expect(detail?.value.chaId).toBe('char-a')
            expect(detail?.value).not.toHaveProperty('chats')
        })

        it('reads latest and anchored windows across an internal page boundary', async () => {
            const { store } = await createHarness()
            await store.replaceFromDatabase(fixtureDatabase)

            const latest = await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-long',
                limit: 4,
            })
            expect(latest?.value.messages.map((message) => message.chatId)).toEqual([
                'msg-126',
                'msg-127',
                'msg-128',
                'msg-129',
            ])
            expect(latest?.value).toMatchObject({
                startIndex: 126,
                endIndex: 130,
                totalMessages: 130,
                hasMoreBefore: true,
                hasMoreAfter: false,
            })

            const anchored = await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-long',
                anchorMessageId: 'msg-127',
                before: 2,
                after: 1,
            })
            expect(anchored?.value.messages.map((message) => message.chatId)).toEqual([
                'msg-125',
                'msg-126',
                'msg-127',
                'msg-128',
            ])
            expect(anchored?.value).toMatchObject({
                startIndex: 125,
                endIndex: 129,
                totalMessages: 130,
                hasMoreBefore: true,
                hasMoreAfter: true,
            })
        })

        it('resolves first, last, and absent far duplicate anchors directly', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const character = database.characters.find((entry) => entry.chaId === 'char-a')!
            const conversation = character.chats.find((entry) => entry.id === 'conv-long')!
            conversation.message[1].chatId = 'far-duplicate'
            conversation.message[128].chatId = 'far-duplicate'
            await store.replaceFromDatabase(database)

            const first = await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-long',
                anchorMessageId: 'far-duplicate',
                before: 0,
                after: 0,
            })
            const last = await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-long',
                anchorMessageId: 'far-duplicate',
                anchorOccurrence: 'last',
                before: 0,
                after: 0,
            })
            const absent = await store.readConversationWindow({
                characterId: 'char-a',
                conversationId: 'conv-long',
                anchorMessageId: 'absent',
                anchorOccurrence: 'last',
                before: 0,
                after: 0,
            })

            expect(first?.value).toMatchObject({ startIndex: 1, endIndex: 2 })
            expect(last?.value).toMatchObject({ startIndex: 128, endIndex: 129 })
            expect(absent).toBeNull()
        })

        it('keeps anchor occurrences truthful across message ID and range mutations', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            const character = database.characters.find((entry) => entry.chaId === 'char-a')!
            const conversation = character.chats.find((entry) => entry.id === 'conv-long')!
            conversation.message = [
                { role: 'user', data: 'first', chatId: 'duplicate' },
                { role: 'char', data: 'middle', chatId: 'middle' },
                { role: 'user', data: 'last', chatId: 'duplicate' },
            ]
            let revision = (await store.replaceFromDatabase(database)).revision
            const anchor = (messageId: string, anchorOccurrence: 'first' | 'last') =>
                store.readConversationWindow({
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    anchorMessageId: messageId,
                    anchorOccurrence,
                    before: 0,
                    after: 0,
                })

            expect((await anchor('duplicate', 'first'))?.value.startIndex).toBe(0)
            expect((await anchor('duplicate', 'last'))?.value.startIndex).toBe(2)

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 3,
                    deleteCount: 0,
                    messages: [{ role: 'char', data: 'appended', chatId: 'duplicate' }],
                }],
            })).revision
            expect((await anchor('duplicate', 'last'))?.value.startIndex).toBe(3)

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 3,
                    deleteCount: 1,
                    messages: [{ role: 'char', data: 'edited ID', chatId: 'edited' }],
                }],
            })).revision
            expect((await anchor('duplicate', 'last'))?.value.startIndex).toBe(2)
            expect((await anchor('edited', 'first'))?.value.startIndex).toBe(3)

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 0,
                    deleteCount: 1,
                    messages: [],
                }],
            })).revision
            expect((await anchor('duplicate', 'first'))?.value.startIndex).toBe(1)
            expect((await anchor('duplicate', 'last'))?.value.startIndex).toBe(1)
            expect((await anchor('edited', 'first'))?.value.startIndex).toBe(2)

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 1,
                    deleteCount: 2,
                    messages: [],
                }],
            })).revision
            expect(await anchor('duplicate', 'last')).toBeNull()
            expect(await anchor('edited', 'first')).toBeNull()

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 0,
                    deleteCount: 1,
                    messages: [
                        { role: 'user', data: 'replacement first', chatId: 'replacement' },
                        { role: 'char', data: 'replacement last', chatId: 'replacement' },
                    ],
                }],
            })).revision
            expect((await anchor('replacement', 'first'))?.value.startIndex).toBe(0)
            expect((await anchor('replacement', 'last'))?.value.startIndex).toBe(1)

            revision = (await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'delete',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                }],
            })).revision
            await store.commit({
                expectedRevision: revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 0,
                    deleteCount: 0,
                    messages: [{ role: 'user', data: 'recreated', chatId: 'recreated' }],
                    conversation: {
                        id: 'conv-long',
                        name: 'Recreated',
                        note: '',
                        localLore: [],
                    },
                    configuredIndex: 0,
                }],
            })
            expect(await anchor('replacement', 'last')).toBeNull()
            expect((await anchor('recreated', 'first'))?.value.startIndex).toBe(0)
        })

        it('reads absolute conversation ranges with zero-based exclusive-end semantics', async () => {
            const { store } = await createHarness()
            await store.replaceFromDatabase(fixtureDatabase)

            const cases = [
                {
                    startIndex: 0,
                    limit: 3,
                    ids: ['msg-000', 'msg-001', 'msg-002'],
                    resultStart: 0,
                    resultEnd: 3,
                    hasMoreBefore: false,
                    hasMoreAfter: true,
                },
                {
                    startIndex: 126,
                    limit: 3,
                    ids: ['msg-126', 'msg-127', 'msg-128'],
                    resultStart: 126,
                    resultEnd: 129,
                    hasMoreBefore: true,
                    hasMoreAfter: true,
                },
                {
                    startIndex: 127,
                    limit: 1,
                    ids: ['msg-127'],
                    resultStart: 127,
                    resultEnd: 128,
                    hasMoreBefore: true,
                    hasMoreAfter: true,
                },
                {
                    startIndex: 128,
                    limit: 10,
                    ids: ['msg-128', 'msg-129'],
                    resultStart: 128,
                    resultEnd: 130,
                    hasMoreBefore: true,
                    hasMoreAfter: false,
                },
                {
                    startIndex: 130,
                    limit: 4,
                    ids: [],
                    resultStart: 130,
                    resultEnd: 130,
                    hasMoreBefore: true,
                    hasMoreAfter: false,
                },
                {
                    startIndex: 200,
                    limit: 4,
                    ids: [],
                    resultStart: 130,
                    resultEnd: 130,
                    hasMoreBefore: true,
                    hasMoreAfter: false,
                },
            ]

            for (const range of cases) {
                const result = await store.readConversationWindow({
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    startIndex: range.startIndex,
                    limit: range.limit,
                })
                expect(result?.value.messages.map((message) => message.chatId)).toEqual(range.ids)
                expect(result?.value).toMatchObject({
                    startIndex: range.resultStart,
                    endIndex: range.resultEnd,
                    totalMessages: 130,
                    hasMoreBefore: range.hasMoreBefore,
                    hasMoreAfter: range.hasMoreAfter,
                })
            }

            expect(
                await store.readConversationWindow({
                    characterId: 'missing',
                    conversationId: 'missing',
                    startIndex: 0,
                    limit: 1,
                }),
            ).toBeNull()
        })

        it('strictly validates only the absolute conversation range mode', async () => {
            const { store } = await createHarness()
            await store.replaceFromDatabase(fixtureDatabase)
            const base = {
                characterId: 'char-a',
                conversationId: 'conv-long',
            }

            for (const query of [
                { ...base, startIndex: -1, limit: 1 },
                { ...base, startIndex: 1.5, limit: 1 },
                { ...base, startIndex: Number.POSITIVE_INFINITY, limit: 1 },
                { ...base, startIndex: Number.MAX_SAFE_INTEGER + 1, limit: 1 },
                { ...base, startIndex: 0 },
                { ...base, startIndex: 0, limit: 0 },
                { ...base, startIndex: 0, limit: -1 },
                { ...base, startIndex: 0, limit: 1.5 },
                { ...base, startIndex: 0, limit: Number.NaN },
                { ...base, startIndex: 0, limit: 4_097 },
                { ...base, startIndex: 0, limit: 1, anchorMessageId: 'msg-000' },
            ]) {
                await expect(store.readConversationWindow(query)).rejects.toBeInstanceOf(RangeError)
            }

            await expect(store.readConversationWindow({ ...base, limit: -1 })).resolves.not.toThrow()
            await expect(
                store.readConversationWindow({
                    ...base,
                    anchorMessageId: 'msg-000',
                    before: -1,
                    after: -1,
                }),
            ).resolves.not.toThrow()
        })

        it('returns the active revision with every conversation page, including an empty page', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)

            expect(
                await store.queryConversations({
                    characterId: 'char-a',
                    order: 'configured',
                    limit: 1,
                }),
            ).toHaveProperty('revision', imported.revision)
            expect(
                await store.queryConversations({
                    characterId: 'missing',
                    order: 'configured',
                    limit: 10,
                }),
            ).toEqual({ revision: imported.revision, items: [] })
        })

        it('preserves catalog and message results after reopening', async () => {
            const harness = await createHarness()
            await harness.store.replaceFromDatabase(fixtureDatabase)
            const reopened = await harness.reopen()

            expect(
                (await reopened.queryCharacters({ order: 'configured', trash: true, limit: 10 })).items.map(
                    (item) => item.id,
                ),
            ).toEqual(['char-c'])
            expect(
                (
                    await reopened.readConversationWindow({
                        characterId: 'char-a',
                        conversationId: 'conv-long',
                        limit: 2,
                    })
                )?.value.messages.map((message) => message.chatId),
            ).toEqual(['msg-128', 'msg-129'])
            const conversation = await reopened.readConversation('char-a', 'conv-short')
            expect(conversation?.revision).toBe(1)
            expect(conversation?.value).toEqual(fixtureDatabase.characters[1].chats[1])
        })

        it('rejects stale commits without changing the current data', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)

            await expect(
                store.commit({ expectedRevision: imported.revision - 1, deleteCharacterIds: ['char-a'] }),
            ).rejects.toBeInstanceOf(RevisionConflictError)
            expect((await store.readCharacter('char-a'))?.revision).toBe(imported.revision)
        })
        it('atomically deletes a character with batch details and preserves plugin records', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { zero: 0 }
            const imported = await store.replaceFromDatabase(database)
            const lease = await store.acquireRevision(imported.revision)
            const root = (await store.readRoot()).value
            const before = (await store.readCharacter('char-b'))!.value
            const detail = { ...before, name: 'Updated Beta' }
            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: { ...root, characterOrder: ['char-b', 'char-c'] },
                deleteCharacterIds: ['char-a'],
                characterDetails: [detail],
            })
            expect(committed.revision).toBe(imported.revision + 1)
            expect(await store.readCharacter('char-a')).toBeNull()
            expect((await store.readCharacter('char-b'))?.value).toEqual({ ...before, name: 'Updated Beta' })
            expect((await lease.readCharacter('char-b'))?.value).toEqual(before)
            expect((await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'zero'))?.value).toBe(0)
            await lease.release()
        })

        it.each(['empty', 'duplicate', 'deleted', 'missing'] as const)(
            'rejects %s IDs in batch details without changing any character rows',
            async (invalidCase) => {
                const { store } = await createHarness()
                const imported = await store.replaceFromDatabase(fixtureDatabase)
                const beforeDatabase = await store.materializeDatabase()
                const beforeCatalog = await store.queryCharacters({
                    order: 'configured',
                    trash: false,
                    limit: 100,
                })
                const beforeConversations = await store.queryConversations({
                    characterId: 'char-b',
                    order: 'configured',
                    limit: 100,
                })
                const detail = (await store.readCharacter('char-b'))!.value
                const invalidDetail = structuredClone(detail)
                let characterDetails = [invalidDetail]
                let deleteCharacterIds: string[] | undefined
                if (invalidCase === 'empty') invalidDetail.chaId = ''
                if (invalidCase === 'duplicate') {
                    characterDetails = [invalidDetail, structuredClone(invalidDetail)]
                }
                if (invalidCase === 'deleted') deleteCharacterIds = ['char-b']
                if (invalidCase === 'missing') invalidDetail.chaId = 'missing-character'

                await expect(store.commit({
                    expectedRevision: imported.revision,
                    root: { ...(await store.readRoot()).value, username: 'Must not persist' },
                    characterDetails,
                    deleteCharacterIds,
                })).rejects.toThrow()

                expect((await store.readRoot()).revision).toBe(imported.revision)
                expect(await store.queryCharacters({
                    order: 'configured',
                    trash: false,
                    limit: 100,
                })).toEqual(beforeCatalog)
                expect(await store.queryConversations({
                    characterId: 'char-b',
                    order: 'configured',
                    limit: 100,
                })).toEqual(beforeConversations)
                expect(await store.materializeDatabase()).toEqual(beforeDatabase)
            },
        )

        it('commits a replacement range and increments the revision once', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const committed = await store.commit({
                expectedRevision: imported.revision,
                conversations: [
                    {
                        type: 'replace-range',
                        characterId: 'char-a',
                        conversationId: 'conv-long',
                        start: 0,
                        deleteCount: 130,
                        messages: [{ role: 'user', data: 'replacement', chatId: 'msg-replacement' }],
                    },
                ],
            })

            expect(committed.revision).toBe(imported.revision + 1)
            expect((await store.readRoot()).value.username).toBe('Fixture User')
            expect(
                (
                    await store.readConversationWindow({
                        characterId: 'char-a',
                        conversationId: 'conv-long',
                        limit: 10,
                    })
                )?.value.messages.map((message) => message.chatId),
            ).toEqual(['msg-replacement'])
            expect(
                (
                    await store.queryConversations({
                        characterId: 'char-a',
                        order: 'configured',
                        limit: 10,
                    })
                ).items[0].messageCount,
            ).toBe(1)
            expect((await store.materializeDatabase()).characters[1].chats[0].message).toEqual([
                { role: 'user', data: 'replacement', chatId: 'msg-replacement' },
            ])
        })

        it('creates a conversation at an explicit configured position without replacing siblings', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const source = fixtureDatabase.characters[1].chats[0]
            const { message: _sourceMessages, ...sourceDetail } = structuredClone(source)
            const conversation = {
                ...sourceDetail,
                id: 'conv-branch',
                name: 'Long chat (Branch)',
                note: 'branch detail',
                fmIndex: -1,
                unknownDetail: { keep: false },
            }
            const branchMessages = [
                { role: 'user' as const, data: 'duplicate first', chatId: 'duplicate' },
                { role: 'char' as const, data: 'missing ID' },
                { role: 'user' as const, data: 'duplicate second', chatId: 'duplicate' },
            ]

            await store.commit({
                expectedRevision: imported.revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-branch',
                    start: 0,
                    deleteCount: 0,
                    messages: branchMessages,
                    conversation,
                    configuredIndex: 0,
                }],
            })

            const summaries = (await store.queryConversations({
                characterId: 'char-a',
                order: 'configured',
                limit: 10,
            })).items
            expect(summaries.map(({ id, configuredIndex }) => ({ id, configuredIndex }))).toEqual([
                { id: 'conv-branch', configuredIndex: 0 },
                { id: 'conv-long', configuredIndex: 1 },
                { id: 'conv-short', configuredIndex: 2 },
            ])
            expect(summaries[0]).toHaveProperty('fmIndex', -1)
            expect(summaries[1]).not.toHaveProperty('fmIndex')
            const materialized = await store.materializeDatabase()
            expect(materialized.characters[1].chats.map((chat) => chat.id)).toEqual([
                'conv-branch',
                'conv-long',
                'conv-short',
            ])
            expect(materialized.characters[1].chats[0]).toEqual({
                ...conversation,
                message: branchMessages,
            })
        })

        it('reorders every conversation of a character without touching their messages', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const before = await store.materializeDatabase()

            const committed = await store.commit({
                expectedRevision: imported.revision,
                conversations: [{
                    type: 'reorder',
                    characterId: 'char-a',
                    conversationIds: ['conv-short', 'conv-long'],
                }],
            })

            const summaries = (await store.queryConversations({
                characterId: 'char-a',
                order: 'configured',
                limit: 10,
            })).items
            expect(summaries.map(({ id, configuredIndex }) => ({ id, configuredIndex }))).toEqual([
                { id: 'conv-short', configuredIndex: 0 },
                { id: 'conv-long', configuredIndex: 1 },
            ])
            const materialized = await store.materializeDatabase()
            expect(materialized.characters[1].chats).toEqual([
                before.characters[1].chats[1],
                before.characters[1].chats[0],
            ])

            for (const conversationIds of [
                ['conv-short'],
                ['conv-short', 'conv-short'],
                ['conv-short', 'conv-missing'],
            ]) {
                await expect(store.commit({
                    expectedRevision: committed.revision,
                    conversations: [{ type: 'reorder', characterId: 'char-a', conversationIds }],
                })).rejects.toThrow(/each conversation once/)
            }
            expect((await store.readRoot()).revision).toBe(committed.revision)
        })

        it('rejects an explicit conversation insertion when the target ID already exists', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const before = await store.materializeDatabase()

            await expect(store.commit({
                expectedRevision: imported.revision,
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    start: 0,
                    deleteCount: 0,
                    messages: [{ role: 'user', data: 'must not insert' }],
                    conversation: {
                        id: 'conv-long',
                        name: 'Collision',
                        note: '',
                        localLore: [],
                    },
                    configuredIndex: 0,
                }],
            })).rejects.toThrow('already exists')
            expect(await store.materializeDatabase()).toEqual(before)
            expect((await store.readRoot()).revision).toBe(imported.revision)
        })

        it('atomically replaces the selected character and root while preserving catalog order', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const replacement = structuredClone(fixtureDatabase.characters[1])
            const longChat = replacement.chats[0]
            const shortChat = replacement.chats[1]
            shortChat.name = 'Renamed inactive chat'
            longChat.message = longChat.message.slice(0, 1)
            replacement.chats = [
                shortChat,
                longChat,
                {
                    id: 'conv-added',
                    name: 'Added chat',
                    note: 'supplied ID',
                    localLore: [],
                    message: [{ role: 'user', data: 'added', chatId: 'msg-added' }],
                    lastDate: 500,
                },
            ]
            const root = (await store.readRoot()).value

            const committed = await store.commit({
                expectedRevision: imported.revision,
                root: { ...root, username: 'Committed with character' },
                replaceCharacter: replacement,
            })

            expect(committed.revision).toBe(imported.revision + 1)
            expect((await store.readRoot()).value.username).toBe('Committed with character')
            expect(
                (await store.queryCharacters({ order: 'configured', trash: false, limit: 10 })).items,
            ).toMatchObject([
                { id: 'char-b', configuredIndex: 0 },
                { id: 'char-a', configuredIndex: 1, conversationCount: 3 },
            ])
            expect(
                (
                    await store.queryConversations({
                        characterId: 'char-a',
                        order: 'configured',
                        limit: 10,
                    })
                ).items.map((item) => item.id),
            ).toEqual(['conv-short', 'conv-long', 'conv-added'])
            expect((await store.readConversation('char-a', 'conv-short'))?.value.name).toBe(
                'Renamed inactive chat',
            )
            expect((await store.readConversation('char-a', 'conv-long'))?.value.message).toHaveLength(1)
            expect(await store.readConversation('char-a', 'conv-added')).toMatchObject({
                revision: imported.revision + 1,
                value: {
                    id: 'conv-added',
                    note: 'supplied ID',
                    message: [{ chatId: 'msg-added', data: 'added' }],
                },
            })
        })

        it('appends a new character after the greatest configured index despite catalog gaps', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const afterDelete = await store.commit({
                expectedRevision: imported.revision,
                deleteCharacterIds: ['char-a'],
            })
            const replacement = structuredClone(fixtureDatabase.characters[1])
            replacement.chaId = 'char-new'
            replacement.name = 'New character'

            await store.commit({
                expectedRevision: afterDelete.revision,
                replaceCharacter: replacement,
            })

            expect(
                (await store.queryCharacters({ order: 'configured', trash: false, limit: 10 })).items,
            ).toMatchObject([
                { id: 'char-b', configuredIndex: 0 },
                { id: 'char-new', configuredIndex: 3 },
            ])
        })

        it('removes omitted conversations and their message pages', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const replacement = structuredClone(fixtureDatabase.characters[1])
            replacement.chats = [replacement.chats[1]]

            const committed = await store.commit({
                expectedRevision: imported.revision,
                replaceCharacter: replacement,
            })

            expect(await store.readConversation('char-a', 'conv-long')).toBeNull()
            expect(
                await store.readConversationWindow({
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    limit: 10,
                }),
            ).toBeNull()
            expect(
                (
                    await store.queryConversations({
                        characterId: 'char-a',
                        order: 'configured',
                        limit: 10,
                    })
                ).items.map((item) => item.id),
            ).toEqual(['conv-short'])
            expect((await store.readConversation('char-a', 'conv-short'))?.revision).toBe(
                committed.revision,
            )
        })

        it('rejects invalid selected-character IDs without changing revision or data', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const original = await store.readConversation('char-a', 'conv-long')

            for (const invalidId of ['', 'conv-long']) {
                const replacement = structuredClone(fixtureDatabase.characters[1])
                replacement.chats[1].id = invalidId
                await expect(
                    store.commit({
                        expectedRevision: imported.revision,
                        replaceCharacter: replacement,
                    }),
                ).rejects.toThrow('unique, nonempty chat IDs')
                expect(await store.readConversation('char-a', 'conv-long')).toEqual(original)
                expect((await store.readRoot()).revision).toBe(imported.revision)
            }

            const missingCharacterId = structuredClone(fixtureDatabase.characters[1])
            missingCharacterId.chaId = ''
            await expect(
                store.commit({
                    expectedRevision: imported.revision,
                    replaceCharacter: missingCharacterId,
                }),
            ).rejects.toThrow('nonempty character ID')
            expect((await store.readRoot()).revision).toBe(imported.revision)

            const invalidAndStale = structuredClone(fixtureDatabase.characters[1])
            invalidAndStale.chats[0].id = ''
            await expect(
                store.commit({
                    expectedRevision: imported.revision - 1,
                    replaceCharacter: invalidAndStale,
                }),
            ).rejects.toBeInstanceOf(RevisionConflictError)
        })

        it('aborts a failed transaction without changing its revision or data', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const rootBefore = await store.readRoot()
            const detail = (await store.readCharacter('char-a'))!.value

            await expect(
                store.commit({
                    expectedRevision: imported.revision,
                    root: { ...rootBefore.value, username: 'Must not persist' },
                    character: {
                        ...detail,
                        invalidFixtureValue: () => undefined,
                    } as unknown as typeof detail,
                }),
            ).rejects.toThrow()

            expect(await store.readRoot()).toEqual(rootBefore)
            expect((await store.readCharacter('char-a'))?.value.name).toBe('Alpha')
        })

        it('rolls back root, deletion, and every batch detail when one detail cannot be stored', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            database.pluginCustomStorage = { zero: 0 }
            const imported = await store.replaceFromDatabase(database)
            const rootBefore = await store.readRoot()
            const detailBefore = (await store.readCharacter('char-c'))!.value
            const updatedDetail = structuredClone(detailBefore)
            updatedDetail.name = 'Updated detail'

            await expect(store.commit({
                expectedRevision: imported.revision,
                root: { ...rootBefore.value, username: 'Must roll back' },
                deleteCharacterIds: ['char-a'],
                characterDetails: [
                    updatedDetail,
                    {
                        ...structuredClone(detailBefore),
                        chaId: 'char-b',
                        invalidFixtureValue: () => undefined,
                    } as unknown as typeof detailBefore,
                ],
            })).rejects.toThrow()

            expect(await store.readRoot()).toEqual(rootBefore)
            expect((await store.readCharacter('char-a'))?.value.name).toBe('Alpha')
            expect((await store.readCharacter('char-c'))?.value).toEqual(detailBefore)
            expect((await store.readPluginStorage(UNOWNED_PLUGIN_OWNER, 'zero'))?.value).toBe(0)
        })

        it('does not activate an invalid staged replacement', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const invalidDatabase = structuredClone(fixtureDatabase)
            invalidDatabase.characters[1].chaId = 'char-b'

            await expect(store.replaceFromDatabase(invalidDatabase)).rejects.toThrow(
                'unique character IDs',
            )

            expect((await store.readRoot()).revision).toBe(imported.revision)
            expect((await store.readCharacter('char-a'))?.value.name).toBe('Alpha')
        })

        it('applies root, collection record, identity and chat variable units', async () => {
            const { store } = await createHarness()
            const database = structuredClone(fixtureDatabase)
            Object.assign(database, {
                personas: [
                    { id: 'persona-a', name: 'Persona A', personaPrompt: '', icon: '', largePortrait: false },
                    { id: 'persona-b', name: 'Persona B', personaPrompt: '', icon: '', largePortrait: false },
                ],
                modules: [{ id: 'module-a', name: 'Module A', description: '' }],
                plugins: [{ name: 'plugin-a', displayName: 'Plugin A', script: '', version: 3 }],
                characterOrder: ['char-b', 'char-a', 'char-c'],
                explicitGlobalChatVariables: { kept: 'yes', toggle_old: '1' },
                protectedPresetValues: { seperateModels: { memory: 'old' } },
            })
            const imported = await store.replaceFromDatabase(database)

            const committed = await store.commit({
                expectedRevision: imported.revision,
                unitMutations: [
                    { type: 'set', key: '["root","username"]', value: 'Unit User' },
                    { type: 'delete', key: '["root","apiType"]' },
                    { type: 'set', key: '["exists","modules","module-b"]', value: true },
                    {
                        type: 'set',
                        key: '["record","modules","module-b"]',
                        value: { id: 'module-b', name: 'Module B', description: '' },
                    },
                    { type: 'set', key: '["order","modules"]', value: ['module-b', 'module-a'] },
                    {
                        type: 'set',
                        key: '["record","plugins","plugin-b"]',
                        value: { name: 'plugin-b', displayName: 'Plugin B', script: '', version: 3 },
                    },
                    { type: 'delete', key: '["record","plugins","plugin-a"]' },
                    { type: 'set', key: '["exists","persona","persona-c"]', value: true },
                    { type: 'set', key: '["persona","persona-c","name"]', value: 'Persona C' },
                    { type: 'set', key: '["persona","persona-b","personaPrompt"]', value: 'Unit prompt' },
                    { type: 'delete', key: '["exists","persona","persona-a"]' },
                    { type: 'set', key: '["order","personas"]', value: ['persona-c', 'persona-b'] },
                    { type: 'set', key: '["order","characters"]', value: ['char-a', 'char-b', 'char-c'] },
                    { type: 'set', key: '["preset-protected","seperateModels"]', value: { memory: 'new' } },
                    { type: 'set', key: '["variable","added"]', value: 'value' },
                    { type: 'delete', key: '["variable","kept"]' },
                    { type: 'set', key: '["toggle","toggle_new"]', value: '1' },
                ],
            })

            expect(committed.revision).toBe(imported.revision + 1)
            const root = (await store.readRoot()).value as unknown as Record<string, unknown>
            expect(root.username).toBe('Unit User')
            expect(root).not.toHaveProperty('apiType')
            expect(root.modules).toEqual([
                { id: 'module-b', name: 'Module B', description: '' },
                { id: 'module-a', name: 'Module A', description: '' },
            ])
            expect(root.plugins).toEqual([
                { name: 'plugin-b', displayName: 'Plugin B', script: '', version: 3 },
            ])
            expect((root.personas as Array<Record<string, unknown>>).map(({ id, name, personaPrompt }) => (
                { id, name, personaPrompt }
            ))).toEqual([
                { id: 'persona-c', name: 'Persona C', personaPrompt: undefined },
                { id: 'persona-b', name: 'Persona B', personaPrompt: 'Unit prompt' },
            ])
            expect(root.characterOrder).toEqual(['char-a', 'char-b', 'char-c'])
            expect(root.protectedPresetValues).toEqual({ seperateModels: { memory: 'new' } })
            expect(root.explicitGlobalChatVariables).toEqual({
                added: 'value',
                toggle_old: '1',
                toggle_new: '1',
            })
        })

        it('applies character and conversation units', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)

            await store.commit({
                expectedRevision: imported.revision,
                unitMutations: [
                    { type: 'set', key: '["character","char-a","desc"]', value: 'Unit description' },
                    { type: 'delete', key: '["character","char-a","creatorNotes"]' },
                    { type: 'delete', key: '["exists","character","char-c"]' },
                    { type: 'set', key: '["conversation","char-a","conv-short","name"]', value: 'Unit chat' },
                    { type: 'set', key: '["conversation","char-a","conv-short","note"]', value: 'Unit note' },
                    { type: 'set', key: '["conversation","char-a","conv-short","lastDate"]', value: 900 },
                    { type: 'delete', key: '["conversation","char-b","conv-beta","note"]' },
                    { type: 'set', key: '["exists","conversation","char-b","conv-new"]', value: true },
                    { type: 'delete', key: '["exists","conversation","char-a","conv-long"]' },
                ],
            })

            const alpha = (await store.readCharacter('char-a'))?.value
            expect(alpha).toMatchObject({ name: 'Alpha', desc: 'Unit description' })
            expect(alpha).not.toHaveProperty('creatorNotes')
            expect(await store.readCharacter('char-c')).toBeNull()
            const renamed = (await store.readConversationMetadata('char-a', 'conv-short'))?.value
            expect(renamed?.conversation).toMatchObject({ name: 'Unit chat', note: 'Unit note' })
            expect(renamed?.totalMessages).toBe(2)
            expect((await store.queryConversations({ characterId: 'char-a', order: 'configured', limit: 10 }))
                .items.map(({ id, name, recentAt }) => ({ id, name, recentAt })))
                .toEqual([{ id: 'conv-short', name: 'Unit chat', recentAt: 900 }])
            expect((await store.readConversation('char-a', 'conv-short'))?.value.message)
                .toEqual(fixtureDatabase.characters[1].chats[1].message)
            expect((await store.readConversationMetadata('char-b', 'conv-beta'))?.value.conversation)
                .not.toHaveProperty('note')
            expect((await store.readConversationMetadata('char-b', 'conv-new'))?.value.totalMessages).toBe(0)
            expect(await store.readConversationMetadata('char-a', 'conv-long')).toBeNull()
        })

        it('applies a conversation order unit with the conversations created in the same commit', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const folders = [{ id: 'folder-unit', name: 'Unit folder', folded: false }]

            await store.commit({
                expectedRevision: imported.revision,
                unitMutations: [{
                    type: 'set',
                    key: '["order","conversations","char-a"]',
                    value: { ids: ['conv-short', 'conv-new', 'conv-long'], folders },
                }],
                conversations: [{
                    type: 'replace-range',
                    characterId: 'char-a',
                    conversationId: 'conv-new',
                    start: 0,
                    deleteCount: 0,
                    messages: [{ role: 'user', data: 'new chat', chatId: 'new-chat' }],
                    conversation: { id: 'conv-new', name: 'New chat', note: '', localLore: [] },
                    configuredIndex: 1,
                }],
            })

            expect((await store.queryConversations({ characterId: 'char-a', order: 'configured', limit: 10 }))
                .items.map(({ id }) => id)).toEqual(['conv-short', 'conv-new', 'conv-long'])
            expect((await store.readCharacter('char-a'))?.value.chatFolders).toEqual(folders)
            expect((await store.readConversation('char-a', 'conv-long'))?.value.message)
                .toEqual(fixtureDatabase.characters[1].chats[0].message)
        })

        it('applies preset field, existence and order units', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)

            await store.commit({
                expectedRevision: imported.revision,
                unitMutations: [
                    { type: 'set', key: '["preset","preset-alpha","mainPrompt"]', value: 'unit prompt' },
                    { type: 'set', key: '["exists","preset","preset-gamma"]', value: true },
                    { type: 'set', key: '["preset","preset-gamma","name"]', value: 'Preset Gamma' },
                    { type: 'delete', key: '["exists","preset","preset-beta"]' },
                    { type: 'set', key: '["order","presets"]', value: ['preset-gamma', 'preset-alpha'] },
                ],
            })

            expect((await store.readPreset('preset-alpha'))?.value).toMatchObject({
                name: 'Preset Alpha',
                mainPrompt: 'unit prompt',
            })
            expect((await store.readPreset('preset-gamma'))?.value).toMatchObject({ name: 'Preset Gamma' })
            expect(await store.readPreset('preset-beta')).toBeNull()
            expect((await store.queryPresets()).items.map(({ id, name }) => ({ id, name }))).toEqual([
                { id: 'preset-gamma', name: 'Preset Gamma' },
                { id: 'preset-alpha', name: 'Preset Alpha' },
            ])
        })

        it('refuses an unsupported unit without applying the rest of the commit', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const before = await store.materializeDatabase()

            await expect(store.commit({
                expectedRevision: imported.revision,
                unitMutations: [
                    { type: 'set', key: '["root","username"]', value: 'Must not apply' },
                    { type: 'set', key: '["unsupported-unit","value"]', value: true },
                ],
            })).rejects.toThrow()

            expect((await store.readRoot()).revision).toBe(imported.revision)
            expect(await store.materializeDatabase()).toEqual(before)
        })

        it('reads message metadata windows at the exact current and leased revisions', async () => {
            const { store } = await createHarness()
            const imported = await store.replaceFromDatabase(fixtureDatabase)
            const lease = await store.acquireRevision(imported.revision)
            try {
                const committed = await store.commit({
                    expectedRevision: imported.revision,
                    conversations: [{
                        type: 'replace-range',
                        characterId: 'char-a',
                        conversationId: 'conv-long',
                        start: 1,
                        deleteCount: 1,
                        messages: [
                            { role: 'char', data: '{{history}}', chatId: 'dynamic', disabled: 'allBefore' },
                            { role: 'user', data: 'disabled', chatId: 'disabled', disabled: true },
                        ],
                    }],
                })
                const query = {
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    startIndex: 0,
                    limit: 3,
                }

                const current = await store.readConversationMessageMetadataWindow!(query)
                expect(current?.revision).toBe(committed.revision)
                expect(current?.value).toMatchObject({
                    characterId: 'char-a',
                    conversationId: 'conv-long',
                    startIndex: 0,
                    endIndex: 3,
                    totalMessages: 131,
                    hasMoreBefore: false,
                    hasMoreAfter: true,
                })
                expect(current?.value.messages).toEqual([
                    { chatId: 'msg-000', role: 'user', parserInert: true },
                    { chatId: 'dynamic', role: 'char', disabled: 'allBefore', parserInert: false },
                    { chatId: 'disabled', role: 'user', disabled: true, parserInert: true },
                ])
                const pinned = await lease.readConversationMessageMetadataWindow!(query)
                expect(pinned?.revision).toBe(imported.revision)
                expect(pinned?.value.totalMessages).toBe(130)
                expect(pinned?.value.messages.map(({ chatId }) => chatId)).toEqual(['msg-000', 'msg-001', 'msg-002'])
                expect(await store.readConversationMessageMetadataWindow!({ ...query, conversationId: 'conv-missing' }))
                    .toBeNull()
            } finally {
                await lease.release()
            }
        })
    })
}
