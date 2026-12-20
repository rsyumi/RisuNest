import {
    RevisionConflictError,
    ROOT_MEMBER_IDENTITIES,
    validateRootSelection,
    type DataRevision,
    type PersistentDataStore,
    type PersistentRevisionLease,
    type PersistentRevisionReader,
    type PersistentRoot,
    type RootMember,
    type RootMemberField,
    type RootSelection,
    type RootSelectionResult,
} from './persistentDataStore'
import { acquireCurrentRevisionWithRetry, withPersistentRevisionLease } from './persistentRecordIterator'

// The complete root read stays on `PersistentRevisionReader` and `PersistentDataStore`, passed only
// where a full result is part of the contract. Everything else takes one of these.

/** A revision reader without the complete root read. */
export type ScopedRevisionReader = Omit<PersistentRevisionReader, 'readRoot'>

/** A revision lease without the complete root read. */
export type ScopedRevisionLease = Omit<PersistentRevisionLease, 'readRoot'>

/** A store without complete reads, whose leases are scoped as well. */
export type ScopedPersistentDataStore = Omit<PersistentDataStore, 'readRoot' | 'materializeDatabase' | 'acquireRevision'> & {
    acquireRevision(revision: DataRevision): Promise<ScopedRevisionLease>
}

/** Reads a root selection on the reader's revision. */
export async function readRootSelection<
    F extends keyof PersistentRoot = never,
    O extends RootMemberField = never,
    M extends RootMemberField = never,
>(
    reader: Pick<ScopedRevisionReader, 'revision' | 'readRootSelection'>,
    selection: RootSelection<F, O, M>,
): Promise<RootSelectionResult<F, O, M>> {
    const result = await reader.readRootSelection(selection)
    if (result.revision !== reader.revision) throw new RevisionConflictError(reader.revision, result.revision)
    return result
}

/** A member of a selection result, or `undefined` when the field lacks it. */
export function selectedMember<M extends RootMemberField>(
    result: { members: { [K in M]: Record<string, RootMember<K>> } },
    field: M,
    name: string,
): RootMember<M> | undefined {
    const members: Record<string, RootMember<M>> = result.members[field]
    return Object.hasOwn(members, name) ? members[name] : undefined
}

/** Targets for one read of root members: at most `maxItems` members and about `maxBytes` stored bytes. */
export interface RootMemberBudget {
    readonly maxItems?: number
    readonly maxBytes?: number
}

/**
 * The members of a collection or map on the reader's revision, in stored order. Members kept apart
 * are read in selections within the budget; a member over the byte target is read alone, and the
 * smaller members around it share selections. A field without member sizes, or with a member that
 * has no name of its own or shares one, is read whole. `known` is the order and sizes an earlier
 * selection on the same reader returned.
 */
export async function* iterateRootMembers<M extends RootMemberField>(
    reader: Pick<ScopedRevisionReader, 'revision' | 'readRootSelection'>,
    field: M,
    budget: RootMemberBudget = {},
    known?: { readonly order: readonly (string | null)[]; readonly sizes?: readonly number[] },
): AsyncGenerator<RootMember<M>> {
    const maxItems = budget.maxItems ?? 128
    const maxBytes = budget.maxBytes ?? 256 * 1024
    let order = known?.order
    let sizes = known?.sizes
    if (!known) {
        const read = await readRootSelection(reader, { orders: [field], sizes: [field] })
        order = read.orders[field]
        sizes = read.sizes?.[field]
    }
    if (!order) return
    if (!sizes || order.some((name) => name === null) || new Set(order).size !== order.length) {
        const whole: unknown = (await readRootSelection(reader, { fields: [field] })).fields[field]
        yield* (Array.isArray(whole) ? whole : Object.values(whole ?? {})) as RootMember<M>[]
        return
    }
    if (sizes.length !== order.length) throw new Error(`Root member sizes of ${field} do not match its order`)
    const names = order as string[]
    // Each member's batch in reading order, or -1 for a member read alone.
    const batchOf = new Int32Array(names.length)
    const batches: string[][] = []
    let current: string[] = []
    let bytes = 0
    for (let index = 0; index < names.length; index++) {
        if (sizes[index] > maxBytes) {
            batchOf[index] = -1
            continue
        }
        if (current.length && (current.length >= maxItems || bytes + sizes[index] > maxBytes)) {
            batches.push(current)
            current = []
            bytes = 0
        }
        batchOf[index] = batches.length
        current.push(names[index])
        bytes += sizes[index]
    }
    if (current.length) batches.push(current)
    const read = async (batch: string[]) => {
        const found = (await readRootSelection(reader, { members: { [field]: batch } as { [K in M]: string[] } })).members[field]
        for (const name of batch) {
            if (!Object.hasOwn(found, name)) {
                throw new Error(`Root member ${field}/${name} is missing from revision ${reader.revision}`)
            }
        }
        return found
    }
    let loaded = -1
    let members: Record<string, RootMember<M>> = {}
    for (let index = 0; index < names.length; index++) {
        const batch = batchOf[index]
        if (batch < 0) {
            yield (await read([names[index]]))[names[index]]
            continue
        }
        if (batch !== loaded) {
            members = await read(batches[batch])
            loaded = batch
        }
        yield members[names[index]]
    }
}

/**
 * Runs one operation's reads on a lease at the current revision. A head that moves before the
 * lease is taken is retried, an aborted operation stops before it reads, and the lease is released
 * on every exit.
 */
export async function readAtCurrentRevision<T>(
    store: Pick<ScopedPersistentDataStore, 'acquireRevision' | 'readRevision'>,
    read: (reader: ScopedRevisionLease) => Promise<T>,
    signal?: AbortSignal,
): Promise<T> {
    signal?.throwIfAborted()
    const lease = await acquireCurrentRevisionWithRetry((revision) => store.acquireRevision(revision), () => store.readRevision())
    return withPersistentRevisionLease(lease, async (reader) => {
        signal?.throwIfAborted()
        const result = await read(reader)
        signal?.throwIfAborted()
        return result
    })
}

/** Answers a root selection from a root kept as one value, as a store without root members does. */
export function projectRootSelection<
    F extends keyof PersistentRoot = never,
    O extends RootMemberField = never,
    M extends RootMemberField = never,
>(
    root: object | undefined,
    revision: DataRevision,
    selection: RootSelection<F, O, M>,
): RootSelectionResult<F, O, M> {
    validateRootSelection(selection)
    const value = (root ?? {}) as Record<string, unknown>
    const has = (name: string) => Object.hasOwn(value, name) && value[name] !== undefined
    const members = (field: RootMemberField): [string | null, unknown][] | null => {
        if (!has(field) || value[field] === null) return null
        const stored = value[field]
        const identity = ROOT_MEMBER_IDENTITIES[field]
        if (identity === null && typeof stored === 'object' && !Array.isArray(stored)) {
            return Object.entries(stored as object)
        }
        if (identity !== null && Array.isArray(stored)) {
            return stored.map((member) => {
                const name = member && typeof member === 'object' ? (member as Record<string, unknown>)[identity] : undefined
                return [typeof name === 'string' ? name : null, member]
            })
        }
        throw new TypeError('A root field does not hold members')
    }
    const fields = Object.fromEntries((selection.fields ?? []).filter(has).map((name) => [name, value[name]]))
    const orders = Object.fromEntries((selection.orders ?? []).flatMap((field) => {
        const entries = members(field)
        return entries ? [[field, entries.map(([name]) => name)]] : []
    }))
    const selected = Object.fromEntries(Object.entries(selection.members ?? {}).map(([field, names]) => {
        const entries = members(field as RootMemberField) ?? []
        // The first member with the name, as a search of the stored list finds it.
        return [field, Object.fromEntries((names as readonly string[]).flatMap((name) => {
            const found = entries.find(([member]) => member === name)
            return found ? [[name, found[1]]] : []
        }))]
    }))
    return { revision, fields, orders, members: selected } as RootSelectionResult<F, O, M>
}
