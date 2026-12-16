import { v4 } from 'uuid'
import isEqual from 'lodash/isEqual'
import { language } from '../../lang'
import { repairCharacterOrder } from '../storage/characterOrderMutation'
import { readCurrentRevision, type PersistentRevisionReader } from '../storage/persistentDataStore'
import { acquireCurrentRevisionWithRetry, iterateCharacterSummaries, withPersistentRevisionLease } from '../storage/persistentRecordIterator'
import { requireDatabaseRead, runDatabaseWrite, type RisunestHostContext } from './risunestHostContext'
import { parseOrderOperations } from './risunestOrderArguments'
import { applyOrderOperations, describeCharacterOrder, type EditFailure } from './risunestOrderOperations'

async function readOrder(reader: PersistentRevisionReader) {
    const stored = (await reader.readRoot()).value.characterOrder ?? []
    const names = new Map<string, string>()
    for await (const summary of iterateCharacterSummaries(reader, false)) names.set(summary.id, summary.name)
    return { stored, order: repairCharacterOrder(stored, names.keys()), names }
}

const host = {
    async flush(reason: string) {
        const { flushPendingDataLocally } = await import('../storage/persistentDataRuntime.svelte')
        await flushPendingDataLocally(reason)
    },
    async read() {
        const { getPersistentDataStore } = await import('../storage/persistentDataStoreFactory')
        const store = getPersistentDataStore()
        const lease = await acquireCurrentRevisionWithRetry(rev => store.acquireRevision(rev), () => readCurrentRevision(store))
        return withPersistentRevisionLease(lease, readOrder)
    },
    async commit(prepare: Parameters<typeof import('../storage/persistentDataRuntime.svelte').commitPreparedUnitIntent>[1]) {
        const { commitPreparedUnitIntent } = await import('../storage/persistentDataRuntime.svelte')
        await commitPreparedUnitIntent('plugin-character-order-edit', prepare)
    },
    async imageSource(asset: string): Promise<string | null> {
        if (!/^assets\/[^/\\:?#%\x00-\x1f]+$/u.test(asset) || asset === 'assets/.' || asset === 'assets/..') return null
        const { readImage, getFileSrc } = await import('../globalApi.svelte')
        const { requireImage } = await import('../media/imageFormats')
        try {
            const bytes = await readImage(asset, { background: true })
            if (!bytes) return null
            const format = requireImage(bytes)
            const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: format.mime }))
            try {
                const image = new Image()
                image.src = url
                await image.decode()
            } finally { URL.revokeObjectURL(url) }
            return await getFileSrc(asset) || null
        } catch { return null }
    },
}

export function createRisunestCharacterOrderAccess(context: RisunestHostContext, dependencies = host) {
    return {
        async read() {
            await requireDatabaseRead(context, 'risunestReadCharacterOrder')
            await dependencies.flush('plugin-character-order-read')
            const { order, names } = await dependencies.read()
            return describeCharacterOrder(order, names)
        },
        async edit(input?: unknown) {
            const operations = parseOrderOperations(input)
            if (!Array.isArray(operations)) return operations
            const images = new Map<string, string>()
            for (const [operation, op] of operations.entries()) {
                if (!('icon' in op) || op.icon?.type !== 'image' || images.has(op.icon.asset)) continue
                const source = await dependencies.imageSource(op.icon.asset)
                if (!source) return { status: 'rejected' as const, reason: 'value', operation, field: 'icon' }
                images.set(op.icon.asset, source)
            }
            return runDatabaseWrite(context, async () => {
                await dependencies.flush('plugin-character-order-edit')
                const newIds = operations.filter(op => op.type === 'createFolder').map(() => v4())
                let result: EditFailure | { status: 'applied'; createdFolders: string[]; removedFolders: string[] }
                await dependencies.commit(async reader => {
                    const { order, stored } = await readOrder(reader)
                    const applied = applyOrderOperations(order, operations, { folderName: language.risuNest.folderManager.defaultName, images, newIds })
                    if (applied.status !== 'applied') {
                        result = applied
                        return null
                    }
                    const { order: updated, ...outcome } = applied
                    result = outcome
                    if (isEqual(updated, stored)) return null
                    return { unitMutations: [{ key: JSON.stringify(['order', 'characters']), type: 'set', value: updated }], conversations: [] }
                })
                return result!
            })
        },
    }
}
