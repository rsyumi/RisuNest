import type { folder } from './database.svelte'
import type { PersistentRoot } from './persistentDataStore'

/** The root fields the order helpers read and replace. */
type OrderHolder = { characterOrder?: PersistentRoot['characterOrder'] }

function containsCharacterId(root: OrderHolder, characterId: string): boolean {
    return (root.characterOrder ?? []).some((entry) =>
        typeof entry === 'string'
            ? entry === characterId
            : entry.data.includes(characterId),
    )
}

export function removeCharacterIdFromOrder(
    root: OrderHolder,
    characterId: string,
): void {
    const order: PersistentRoot['characterOrder'] = []
    for (const entry of root.characterOrder ?? []) {
        if (typeof entry === 'string') {
            if (entry !== characterId) order.push(entry)
            continue
        }
        order.push({
            ...entry,
            data: entry.data.filter((id) => id !== characterId),
        })
    }
    root.characterOrder = order
}

export function appendCharacterIdToOrder(
    root: OrderHolder,
    characterId: string,
): void {
    if (containsCharacterId(root, characterId)) return
    root.characterOrder = [...(root.characterOrder ?? []), characterId]
}

export type CharacterOrder = (string | folder)[]
export type OrderPlacement = { folder?: string; index?: number }
export type OrderSlot = { folder?: string; index: number }

/**
 * Keeps the first place of each character and gives a folder an ID of its own when an earlier folder has the same one.
 * The sidebar and the catalog find entries by ID, so a repeat stops them from rendering. An imported, received or
 * plugin-written order can hold one. Returns `order` itself when nothing repeats.
 */
export function uniqueCharacterOrder(order: CharacterOrder): CharacterOrder {
    const characters = new Set<string>()
    const folders = new Set<string>()
    const isFirst = (id: string) => {
        if (characters.has(id)) return false
        characters.add(id)
        return true
    }
    const unique: CharacterOrder = []
    for (const entry of order) {
        if (typeof entry === 'string') {
            if (isFirst(entry)) unique.push(entry)
        } else if (entry) {
            const stored = Array.isArray(entry.data) ? entry.data : []
            const data = stored.filter(isFirst)
            if (stored.length && !data.length) continue
            let id = entry.id
            for (let copy = 2; folders.has(id); copy++) id = `${entry.id}-${copy}`
            folders.add(id)
            unique.push(id === entry.id && data.length === entry.data?.length ? entry : { ...entry, id, data })
        }
    }
    return unique.length === order.length && unique.every((entry, index) => entry === order[index]) ? order : unique
}

/** Keep the first sidebar location of each active character, then append missing IDs in catalog order. */
export function repairCharacterOrder(order: CharacterOrder, activeIds: Iterable<string>): CharacterOrder {
    const remaining = new Set(activeIds)
    remaining.delete('§playground')
    const repaired: CharacterOrder = []
    for (const entry of uniqueCharacterOrder(order)) {
        if (typeof entry === 'string') {
            if (remaining.delete(entry)) repaired.push(entry)
        } else if (entry) {
            const data = entry.data.filter(id => remaining.delete(id))
            if (data.length) repaired.push(data.length === entry.data.length ? entry : { ...entry, data })
        }
    }
    for (const id of remaining) repaired.push(id)
    return repaired.length === order.length && repaired.every((entry, index) => entry === order[index]) ? order : repaired
}

export function activeCharacterIds(characters: readonly { chaId: string; trashTime?: number }[]): string[] {
    return characters.filter(character => character.trashTime === undefined).map(character => character.chaId)
}

export function characterSlot(order: CharacterOrder, id: string): OrderSlot | undefined {
    for (const [index, entry] of order.entries()) {
        if (entry === id) return { index }
        if (typeof entry !== 'string') {
            const child = entry.data.indexOf(id)
            if (child >= 0) return { folder: entry.id, index: child }
        }
    }
}

/** Inserts an absent character. A missing destination folder falls back to the end of the sidebar. */
export function placeCharacter(order: CharacterOrder, id: string, to: OrderPlacement): OrderSlot {
    const destination = to.folder === undefined ? undefined : order.find(
        (entry): entry is folder => typeof entry !== 'string' && entry.id === to.folder,
    )
    const list = destination?.data ?? order
    const index = to.folder !== undefined && !destination ? list.length : Math.min(to.index ?? list.length, list.length)
    list.splice(index, 0, id)
    return destination ? { folder: destination.id, index } : { index }
}

export function trashCharacterFromOrder(
    root: OrderHolder, id: string, characters: readonly { chaId: string; trashTime?: number }[],
): OrderSlot | undefined {
    const remaining = new Set(activeCharacterIds(characters))
    const order = repairCharacterOrder(root.characterOrder ?? [], remaining)
    const from = characterSlot(order, id)
    if (!from) return
    remaining.delete(id)
    root.characterOrder = repairCharacterOrder(order, remaining)
    return from
}
