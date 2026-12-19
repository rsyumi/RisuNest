import { describe, expect, it, vi } from 'vitest'

import {
    createCoordinatorOwnedAssetBlobStore,
    createRuntimeAssetRepositoryDispatcher,
} from './assetRepositoryRuntime'
import type { CompleteAssetRepositoryBlobStore } from './assetRepository'
import { PersistentMutationFencedError } from './saveCoordinator'

const metadata = {
    kind: 'asset' as const,
    mime: 'application/octet-stream',
    name: 'item.bin',
    ext: 'bin',
}

function repository(input: {
    prepareOwnedPut?: CompleteAssetRepositoryBlobStore['prepareOwnedPut']
} = {}): CompleteAssetRepositoryBlobStore {
    return {
        prepareOwnedPut: input.prepareOwnedPut ?? vi.fn(),
        prepareOwnedNewInlayImage: vi.fn(),
        put: vi.fn(),
        putNewInlayImage: vi.fn(),
        read: vi.fn(),
        stat: vi.fn(),
        list: vi.fn(),
        remove: vi.fn(),
        resolveUrl: vi.fn(),
    }
}

describe('current asset repository dispatcher', () => {
    it('prepares and activates writes through the one native repository', async () => {
        const abort = vi.fn(async () => undefined)
        const activate = vi.fn(async () => ({
            ...metadata,
            key: 'assets/item.bin',
            size: 1,
        }))
        const current = repository({
            prepareOwnedPut: vi.fn(async () => ({ abort, activate })),
        })
        const dispatcher = createRuntimeAssetRepositoryDispatcher(current)

        const staged = await dispatcher.stagePut(
            'assets/item.bin',
            Uint8Array.of(1),
            metadata,
        )

        await expect(dispatcher.activateStagedWrite(staged)).resolves.toEqual(
            expect.objectContaining({ key: 'assets/item.bin' }),
        )
        expect(activate).toHaveBeenCalledOnce()
        expect(abort).not.toHaveBeenCalled()
    })
})

describe('coordinated staged asset activation', () => {
    function harness() {
        let revision = 1
        let authorityEpoch = 1
        let alias: unknown = { ...metadata, key: 'assets/item.bin', objectHash: '4bf5122f344554c53bde2ebb8cd2b7e3d1600ad631c385a5d7cce23c7785459a', size: 1 }
        let failure: 'admission' | 'fence' | 'gate' | 'revision' | null = null
        let prepareHook: (() => Promise<void>) | null = null
        let resolvePreparationStarted!: () => void
        const preparationStarted = new Promise<void>((resolve) => {
            resolvePreparationStarted = resolve
        })
        const handles: Array<{
            abort: ReturnType<typeof vi.fn>
            activate: ReturnType<typeof vi.fn>
        }> = []
        const current = repository({
            prepareOwnedPut: vi.fn(async () => {
                resolvePreparationStarted()
                await prepareHook?.()
                const handle = {
                    abort: vi.fn(async () => undefined),
                    activate: vi.fn(async () => {
                        revision++
                        return {
                            ...metadata,
                            key: 'assets/item.bin',
                            size: 1,
                        }
                    }),
                }
                handles.push(handle)
                return handle
            }),
        })
        const dispatcher = createRuntimeAssetRepositoryDispatcher(current)
        const runtime = {
            getStorageAuthorityEpoch: () => authorityEpoch,
            runStorageOnlyMutation(operation: (expectedRevision: number) => Promise<number>) {
                if (failure === 'admission' || failure === 'fence') {
                    const currentFailure = failure
                    failure = null
                    throw currentFailure === 'fence'
                        ? new PersistentMutationFencedError()
                        : new Error('coordinator admission failed')
                }
                return operation(revision).then((nextRevision) => {
                    revision = nextRevision
                })
            },
        }
        const authority = {
            rawStore: {
                async readAssetAlias() { return alias ? { revision, value: structuredClone(alias) } : null },
                readRevision: vi.fn(async () => {
                    if (failure === 'revision') {
                        failure = null
                        throw new Error('revision read failed')
                    }
                    return revision
                }),
            },
            gate: {
                async runKeyedWrite(_key: string, operation: () => Promise<unknown>) {
                    if (failure === 'gate') {
                        failure = null
                        throw new Error('keyed gate failed')
                    }
                    return operation()
                },
            },
        }
        return {
            handles,
            rawStore: authority.rawStore,
            setAlias(value: unknown) { alias = value },
            preparationStarted,
            currentRemove: current.remove as ReturnType<typeof vi.fn>,
            setFailure(value: typeof failure) {
                failure = value
            },
            setPrepareHook(value: (() => Promise<void>) | null) {
                prepareHook = value
            },
            bumpAuthorityEpoch() {
                authorityEpoch++
            },
            blob: createCoordinatorOwnedAssetBlobStore(dispatcher, authority as never, runtime),
        }
    }

    it.each(['replacement', 'deletion', 'authority'] as const)('rejects stale conditional optimization after %s and releases staging', async (change) => {
        const setup = harness()
        const writer = await setup.blob.captureConditionalWrite!('assets/item.bin')
        expect(writer).not.toBeNull()
        if (change === 'deletion') setup.setAlias(null)
        if (change === 'replacement') setup.setAlias({ ...metadata, key: 'assets/item.bin', objectHash: 'b'.repeat(64), size: 1 })
        if (change === 'authority') setup.bumpAuthorityEpoch()
        expect(await writer!(Uint8Array.of(2), metadata, Uint8Array.of(1))).toBeNull()
        expect(setup.handles[0].activate).not.toHaveBeenCalled()
        expect(setup.handles[0].abort).toHaveBeenCalledOnce()
        await expect(writer!(Uint8Array.of(2), metadata, Uint8Array.of(1))).rejects.toThrow('already used')
    })

    it('checks download ownership inside activation and aborts a rejected prepared write', async () => {
        const setup = harness()
        await expect(setup.blob.putVerified!('assets/item.bin', Uint8Array.of(1), metadata, async () => {
            throw new Error('Download library was replaced')
        })).rejects.toThrow('Download library was replaced')
        expect(setup.handles[0].activate).not.toHaveBeenCalled()
        expect(setup.handles[0].abort).toHaveBeenCalledOnce()
    })

    it('rejects transformed B when the captured A alias was restored before activation', async () => {
        const setup = harness()
        const writer = await setup.blob.captureConditionalWrite!('assets/item.bin')
        const sourceB = Uint8Array.of(3)
        expect(await writer!(Uint8Array.of(2), metadata, sourceB)).toBeNull()
        expect(setup.handles).toHaveLength(0)
    })

    it('publishes an unchanged conditional source once', async () => {
        const setup = harness()
        const writer = await setup.blob.captureConditionalWrite!('assets/item.bin')
        expect(await writer!(Uint8Array.of(2), metadata, Uint8Array.of(1))).toMatchObject({ key: 'assets/item.bin' })
        expect(setup.handles[0].activate).toHaveBeenCalledOnce()
        expect(setup.handles[0].abort).not.toHaveBeenCalled()
    })

    it('checks the revision around an activation', async () => {
        const setup = harness()
        const writer = await setup.blob.captureConditionalWrite!('assets/item.bin')
        expect(await writer!(Uint8Array.of(2), metadata, Uint8Array.of(1))).toMatchObject({ key: 'assets/item.bin' })
        expect(setup.rawStore.readRevision).toHaveBeenCalledTimes(2)
    })

    it.each([
        ['synchronous coordinator admission', 'admission'],
        ['destructive replacement fence', 'fence'],
        ['keyed gate admission', 'gate'],
        ['raw revision precheck', 'revision'],
    ] as const)('aborts exactly once after %s failure and settles the key tail', async (_name, point) => {
        const test = harness()
        test.setFailure(point)

        await expect(test.blob.put(
            'assets/item.bin',
            Uint8Array.of(1),
            metadata,
        )).rejects.toThrow()

        expect(test.handles[0].abort).toHaveBeenCalledOnce()
        expect(test.handles[0].activate).not.toHaveBeenCalled()
        await expect(test.blob.put(
            'assets/item.bin',
            Uint8Array.of(2),
            metadata,
        )).resolves.toEqual(expect.objectContaining({ key: 'assets/item.bin' }))
        expect(test.handles[1].activate).toHaveBeenCalledOnce()
    })

    it('aborts without alias activation when the storage authority changes', async () => {
        const test = harness()
        let releasePrepare!: () => void
        const prepareBlocked = new Promise<void>((resolve) => { releasePrepare = resolve })
        test.setPrepareHook(async () => prepareBlocked)

        const write = test.blob.put('assets/item.bin', Uint8Array.of(3), metadata)
        await test.preparationStarted
        test.bumpAuthorityEpoch()
        releasePrepare()

        await expect(write).rejects.toThrow('authority changed')
        expect(test.handles[0].abort).toHaveBeenCalledOnce()
        expect(test.handles[0].activate).not.toHaveBeenCalled()
    })

    it('rejects a queued delete after destructive replacement and settles the key tail', async () => {
        const test = harness()
        let releasePrepare!: () => void
        const prepareBlocked = new Promise<void>((resolve) => { releasePrepare = resolve })
        test.setPrepareHook(async () => prepareBlocked)

        const write = test.blob.put('assets/item.bin', Uint8Array.of(4), metadata)
        await test.preparationStarted
        const remove = test.blob.remove('assets/item.bin')
        const writeRejection = expect(write).rejects.toThrow('authority changed')
        const removeRejection = expect(remove).rejects.toThrow('authority changed')

        test.bumpAuthorityEpoch()
        releasePrepare()

        await writeRejection
        await removeRejection
        expect(test.currentRemove).not.toHaveBeenCalled()
        await expect(test.blob.remove('assets/item.bin')).resolves.toBeUndefined()
        expect(test.currentRemove).toHaveBeenCalledOnce()
    })
})


it('records derived dimensions outside the save coordinator and rejects an obsolete source after activation', async () => {
    let epoch = 1
    const recordDimensions = vi.fn(async () => {})
    const save = vi.fn()
    const raw = repository()
    raw.resolveImageSource = vi.fn(async () => ({ url: 'risuasset://synthetic', contentHash: 'a'.repeat(64), metadata: { ...metadata, key: 'assets/item.bin', size: 1 }, recordDimensions }))
    const store = createCoordinatorOwnedAssetBlobStore(createRuntimeAssetRepositoryDispatcher(raw), {} as never,
        { getStorageAuthorityEpoch: () => epoch, runStorageOnlyMutation: save } as never)
    const source = await store.resolveImageSource!('assets/item.bin')
    await source!.recordDimensions(30, 20)
    expect(recordDimensions).toHaveBeenCalledExactlyOnceWith(30, 20)
    expect(save).not.toHaveBeenCalled()
    epoch++
    await expect(source!.recordDimensions(30, 20)).rejects.toMatchObject({ name: 'AbortError' })
    expect(recordDimensions).toHaveBeenCalledTimes(1)
})
