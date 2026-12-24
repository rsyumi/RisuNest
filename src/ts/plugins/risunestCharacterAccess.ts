import { get } from 'svelte/store'
import type { character } from '../storage/database.svelte'
import { activeCharacterIds, characterSlot, placeCharacter, repairCharacterOrder, trashCharacterFromOrder, type OrderPlacement, type OrderSlot } from '../storage/characterOrderMutation'
import { defineOwnEnumerableProperty } from '../storage/ownEnumerableProperty'
import { orderPlacement } from './risunestOrderArguments'
import { validatePluginCompleteCharacter } from './pluginDatabaseAccess'
import {
    checkKnownKeys,
    isPlainJsonObject,
    normalizeTarget,
    runDatabaseWrite,
    type RisunestHostContext,
    type RisunestWriteResult,
} from './risunestHostContext'

// Characters by ID: create, move to trash, restore.

type ChangeFailure = Exclude<RisunestWriteResult, { status: 'applied' } | { status: 'denied' }>
type TrashResult = { status: 'applied'; from: OrderSlot } | ChangeFailure
type RestoreResult = { status: 'applied'; at: OrderSlot } | ChangeFailure

export interface RisunestCharacterStore {
    /** The blank character the app creates from scratch, with a new ID. */
    createBlankCharacter(): Promise<character>
    /** Throws the message of the complete-character check `setDatabase` applies. */
    validateCharacter(value: unknown): Promise<void>
    addCharacter(value: character, to: OrderPlacement): Promise<OrderSlot>
    trashCharacter(id: string): Promise<TrashResult>
    restoreCharacter(id: string, to: OrderPlacement): Promise<RestoreResult>
}

export type RisunestCreateCharacterResult =
    | { status: 'applied'; id: string; at: OrderSlot }
    | { status: 'denied' }
    | { status: 'rejected'; reason: string }

// The host assigns the ID, and a plugin creates neither a group nor a trashed character.
const hostOwnedFields = new Set(['chaId', 'type', 'trashTime', '__proto__', 'prototype', 'constructor'])

export function createRisunestCharacterAccessCore(
    context: Pick<RisunestHostContext, 'hasDatabaseWritePermission' | 'lifetimeSignal'>,
    store: RisunestCharacterStore,
) {
    return {
        async createCharacter(input?: unknown): Promise<RisunestCreateCharacterResult> {
            checkKnownKeys(input, ['fields', 'to'])
            const to = 'to' in input ? orderPlacement(input.to) : {}
            if (input.fields !== undefined && !isPlainJsonObject(input.fields)) {
                throw new TypeError('fields must be an object')
            }
            // Stored as JSON, so the character in memory holds what the store holds.
            const fields = JSON.parse(JSON.stringify(input.fields ?? {})) as Record<string, unknown>
            for (const key of Object.keys(fields)) {
                if (hostOwnedFields.has(key)) return { status: 'rejected', reason: `${key} cannot be set` }
            }
            const candidate = await store.createBlankCharacter()
            for (const [key, value] of Object.entries(fields)) defineOwnEnumerableProperty(candidate, key, value)
            try {
                await store.validateCharacter(candidate)
            } catch (error) {
                return { status: 'rejected', reason: error instanceof Error ? error.message : String(error) }
            }
            return runDatabaseWrite(context, async () => {
                const at = await store.addCharacter(candidate, to)
                return { status: 'applied' as const, id: candidate.chaId, at }
            })
        },
        async trashCharacter(target?: unknown) {
            const { id } = normalizeTarget(target)
            return runDatabaseWrite(context, () => store.trashCharacter(id))
        },
        async restoreCharacter(target?: unknown, options: unknown = {}) {
            const { id } = normalizeTarget(target)
            checkKnownKeys(options, ['to'])
            const to = 'to' in options ? orderPlacement(options.to) : {}
            return runDatabaseWrite(context, () => store.restoreCharacter(id, to))
        },
    }
}

// The app's modules load when a method is called, so building the host object evaluates none of them.
async function appModules() {
    const stores = await import('../stores.svelte')
    const runtime = await import('../storage/persistentDataRuntime.svelte')
    const catalog = await import('../storage/workingSetCatalog')
    const characters = await import('../characters')
    const resident = (id: string) => stores.DBState.db.characters.find((value) => value.chaId === id)
    const isOpen = (id: string) => stores.DBState.db.characters[get(stores.selectedCharID)]?.chaId === id
    return { runtime, catalog, characters, resident, isOpen, database: () => stores.DBState.db }
}

// Trash and restore decide from the working copy before their commit is queued, so they run one
// at a time and take effect in the order they were called.
let characterChanges: Promise<unknown> = Promise.resolve()
function inOrder<T>(change: () => Promise<T>): Promise<T> {
    const next = characterChanges.then(change)
    characterChanges = next.catch(() => undefined)
    return next
}

const productionCharacterStore: RisunestCharacterStore = {
    async createBlankCharacter() {
        return (await appModules()).characters.createBlankChar()
    },
    async validateCharacter(value) {
        validatePluginCompleteCharacter(value)
    },
    async addCharacter(value, to) {
        const { runtime, characters } = await appModules()
        await runtime.flushPendingDataLocally('plugin-character-create')
        return characters.commitDetachedCharacterAt(value, 'create-character', to)
    },
    trashCharacter: (id) => inOrder(async (): Promise<TrashResult> => {
        const { runtime, catalog, characters, resident, isOpen, database } = await appModules()
        const current = resident(id)
        if (current && catalog.isArchivedCharacter(current)) return { status: 'rejected', reason: 'archived' }
        if (id === '§playground' || current?.trashTime !== undefined) return { status: 'not-found' }
        let from: OrderSlot | undefined
        if (isOpen(id)) {
            const outcome = await characters.removeConfirmedCharacter(id, 'normal', slot => { from = slot })
            if (outcome === 'blocked') return { status: 'rejected', reason: 'busy' }
        } else {
            await runtime.mutatePersistentCharacterDetail(id, 'character-removal', ({ root, character }) => {
                if (character.trashTime !== undefined) return
                from = trashCharacterFromOrder(root, id, database().characters)
                if (from) character.trashTime = Date.now()
            }, { characterOrder: true })
        }
        return from ? { status: 'applied', from } : { status: 'not-found' }
    }),
    restoreCharacter: (id, to) => inOrder(async (): Promise<RestoreResult> => {
        const { runtime, catalog, resident, database } = await appModules()
        if (id === '§playground') return { status: 'not-found' }
        const current = resident(id)
        let at: OrderSlot | undefined
        if (current && catalog.isArchivedCharacter(current)) {
            if (current.trashTime !== undefined) return { status: 'rejected', reason: 'archived' }
            await runtime.flushPendingDataLocally('plugin-character-restore')
            at = characterSlot(repairCharacterOrder(database().characterOrder, activeCharacterIds(database().characters)), id)
        } else {
            await runtime.mutatePersistentCharacterDetail(id, 'character-restore', ({ root, character }) => {
                if (character.trashTime === undefined) return
                const active = activeCharacterIds(database().characters).filter(activeId => activeId !== id)
                root.characterOrder = repairCharacterOrder(root.characterOrder ?? [], active)
                at = placeCharacter(root.characterOrder, id, to)
                delete character.trashTime
            }, { characterOrder: true })
        }
        return at ? { status: 'applied', at } : { status: 'not-found' }
    }),
}

export function createRisunestCharacterAccess(context: RisunestHostContext) {
    return createRisunestCharacterAccessCore(context, productionCharacterStore)
}
