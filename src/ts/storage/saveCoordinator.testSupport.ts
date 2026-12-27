import { vi } from 'vitest'
import {
    SaveCoordinator as ProductionSaveCoordinator,
    type SaveCoordinatorDependencies,
} from './saveCoordinator'
import type { Database } from './database.svelte'
import type { PersistentDataStore, PersistentRoot, PersistentUnitMutation, RootMutation, WorkingSetCommit } from './persistentDataStore'
import { createStoreStub } from './persistentDataStore.testSupport'
import { projectRootSelection } from './storeSelectors'
import { canonicalJson } from './saveCoordinatorHelpers'
import { diffRootMutations } from './rootMutation'
import { diffFields, recordCollections } from './persistentUnitCapture'
import { createGenerationDiagnostics } from '../generationDiagnostics'

export function makeDatabase(): Database {
    return {
        username: 'Fixture',
        botPresets: [],
        characters: [
            {
                type: 'character',
                chaId: 'char-a',
                name: 'Alpha',
                chats: [],
            },
        ],
    } as unknown as Database
}

/** Diagnostics whose native boundary records each store operation event. */
export function recordedDiagnostics() {
    const events: Record<string, unknown>[] = []
    const diagnostics = createGenerationDiagnostics({
        enabled: true,
        invoke: async (_command, args) => {
            const event = args.event as Record<string, unknown>
            if (event.kind !== 'document-start') events.push(event)
            return 1
        },
    })
    diagnostics.startDocument()
    const phases = () => events.map(({ operation, phase, revision, error }) => ({ operation, phase, revision, error }))
    return { diagnostics, events, phases }
}

export function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise
        reject = rejectPromise
    })
    return { promise, resolve, reject }
}

export function makeStore(commit = vi.fn(), members: Partial<PersistentDataStore> = {}) {
    return createStoreStub({ commit, replaceFromDatabase: vi.fn(), ...members })
}

/** Marks a root key that a commit removes. */
export const deletedRootKey = Symbol('deleted root key')

export type CommittedChanges = Omit<WorkingSetCommit, 'root' | 'rootMutations'> & {
    /** Every root key the commit writes, mapped to its new value or `deletedRootKey`. */
    rootChanges: Record<string, unknown>
}

/**
 * One store commit with its root changes in a single shape, whether the commit replaces the
 * whole root or lists root mutations.
 */
export function committedChanges(commit: WorkingSetCommit): CommittedChanges {
    const { root, rootMutations, ...rest } = commit
    const rootChanges: Record<string, unknown> = { ...root }
    for (const mutation of rootMutations ?? [])
        rootChanges[mutation.key] = mutation.type === 'set' ? mutation.value : deletedRootKey
    return { ...rest, rootChanges }
}

/** A root selection read answered from a test root at the given revision. */
export function rootSelectionReader(root: () => object, revision: number | (() => number)): PersistentDataStore['readRootSelection'] {
    return async (selection) => projectRootSelection(root(), typeof revision === 'number' ? revision : revision(), selection)
}

/** Writes the root edits a preset or character publication carries into a test working set, field by field. */
export function publishRootMutations(database: Database, mutations: readonly RootMutation[]): void {
    const record = database as unknown as Record<string, unknown>
    for (const mutation of mutations) {
        if (mutation.type === 'delete') delete record[mutation.key]
        else record[mutation.key] = structuredClone(mutation.value)
    }
}

export function captureRoot(database: Database): PersistentRoot {
    const {
        characters: _characters,
        botPresets: _botPresets,
        pluginCustomStorage: _pluginCustomStorage,
        pluginStorageMeta: _pluginStorageMeta,
        ...root
    } = database
    return root
}

export interface OracleRootChanges {
    /** The whole canonical root string the capture compared. */
    canonical: string
    /** Set when the root differs from the baseline; empty when only split collections differ. */
    rootMutations?: RootMutation[]
    unitMutations: PersistentUnitMutation[]
}

/**
 * The previous whole-root capture and dirty logic: one canonical string per captured root, compared
 * with the acknowledged string, then field mutations split into units. Kept only as a test oracle.
 */
export function oracleRootChanges(baseline: string | null, root: object): OracleRootChanges {
    const canonical = canonicalJson(root)
    const unitMutations: PersistentUnitMutation[] = []
    if (canonical === baseline || baseline === null) return { canonical, unitMutations }
    const before = JSON.parse(baseline) as Record<string, unknown>
    let rootMutations = diffRootMutations(before as PersistentRoot, JSON.parse(canonical))
    rootMutations = rootMutations.filter((mutation) => {
        const identity = recordCollections.get(mutation.key)
        if (!identity) return true
        const records = (values: unknown) => new Map((values as Record<string, unknown>[]).map((value) => [value[identity] as string, value]))
        const previous = records(before[mutation.key] ?? [])
        const next = records(mutation.type === 'set' ? mutation.value : [])
        for (const id of new Set([...previous.keys(), ...next.keys()])) {
            if (canonicalJson(previous.get(id) ?? null) === canonicalJson(next.get(id) ?? null)) continue
            if (mutation.key !== 'plugins' && previous.has(id) !== next.has(id)) unitMutations.push(next.has(id)
                ? { key: JSON.stringify(['exists', mutation.key, id]), type: 'set', value: true }
                : { key: JSON.stringify(['exists', mutation.key, id]), type: 'delete' })
            unitMutations.push(next.has(id)
                ? { key: JSON.stringify(['record', mutation.key, id]), type: 'set', value: next.get(id) }
                : { key: JSON.stringify(['record', mutation.key, id]), type: 'delete' })
        }
        if (canonicalJson([...previous.keys()]) !== canonicalJson([...next.keys()])) unitMutations.push({ key: JSON.stringify(['order', mutation.key]), type: 'set', value: [...next.keys()] })
        return false
    })
    rootMutations = rootMutations.filter((mutation) => {
        if (!['explicitGlobalChatVariables', 'protectedPresetValues', 'personas', 'appearancePresets'].includes(mutation.key)) return true
        const isRecordByField = mutation.key === 'personas' || mutation.key === 'appearancePresets'
        const after = mutation.type === 'set' ? mutation.value : isRecordByField ? [] : {}
        const prefix = mutation.key === 'protectedPresetValues' ? ['preset-protected'] : []
        if (isRecordByField) {
            const unitKind = mutation.key === 'personas' ? 'persona' : 'appearance-preset'
            const previous = new Map(((before[mutation.key] ?? []) as { id: string }[]).map((value) => [value.id, value]))
            for (const value of after as { id: string }[]) {
                if (!previous.has(value.id)) unitMutations.push({ key: JSON.stringify(['exists', unitKind, value.id]), type: 'set', value: true })
                unitMutations.push(...diffFields([unitKind, value.id], previous.get(value.id) as object ?? {}, value, new Set(['id'])))
            }
            const next = new Set((after as { id: string }[]).map((value) => value.id))
            for (const id of previous.keys()) if (!next.has(id)) unitMutations.push({ key: JSON.stringify(['exists', unitKind, id]), type: 'delete' })
            if (canonicalJson([...previous.keys()]) !== canonicalJson([...next])) unitMutations.push({ key: JSON.stringify(['order', mutation.key]), type: 'set', value: [...next] })
        } else {
            const fields = diffFields(prefix, (before[mutation.key] ?? {}) as object, after as object)
            if (mutation.key === 'explicitGlobalChatVariables') for (const value of fields) {
                const name = JSON.parse(value.key)[0]
                value.key = JSON.stringify([name.startsWith('toggle_') ? 'toggle' : 'variable', name])
            }
            unitMutations.push(...fields)
        }
        return false
    })
    return { canonical, rootMutations, unitMutations }
}

type TestCoordinatorDependencies =Omit<SaveCoordinatorDependencies, 'captureCharacter'> &
    Partial<Pick<SaveCoordinatorDependencies, 'captureCharacter'>>

export class SaveCoordinator extends ProductionSaveCoordinator {
    constructor(dependencies: TestCoordinatorDependencies) {
        super({
            ...dependencies,
            captureCharacter: dependencies.captureCharacter ?? ((id) => {
                const selected = dependencies.captureSelectedCharacter()
                return selected?.chaId === id ? selected : null
            }),
        })
    }
}
