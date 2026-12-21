import type { folder } from '../storage/database.svelte'

export type CharacterOrder = (string | folder)[]
export type CatalogTab = 'folders' | 'all' | 'archive' | 'trash'
export type CatalogSort = 'recent' | 'name' | 'chats' | 'sidebar'

export interface CatalogCharacter {
    id: string
    /** Index in `DBState.db.characters`. */
    index: number
    name: string
    image: string
    readonly chats: number
    lastInteraction: number
    archived: boolean
    trashTime?: number
}

export type CatalogRootItem =
    | { kind: 'character', id: string }
    | { kind: 'folder', id: string, folder: folder, members: string[], total: number }

export type CatalogMoving = { kind: 'character', ids: string[] } | { kind: 'folder', id: string }

export type CatalogDrop =
    | { type: 'before' | 'after', id: string, parent?: string }
    | { type: 'end' }
    | { type: 'into', folder: string }
    | { type: 'group', id: string }
    | { type: 'out' }
    | { type: 'newFolder' }

export function normalizeCatalogSearch(value: string): string {
    return value.replace(/ /g, '').toLocaleLowerCase()
}

function matches(name: string, query: string) {
    return !query || normalizeCatalogSearch(name).includes(query)
}

const isFolder = (entry: unknown): entry is folder => typeof entry === 'object' && entry !== null && 'data' in entry

/** Folder that holds each character in the sidebar order. */
export function folderOfCharacters(order: CharacterOrder): Map<string, folder> {
    const owners = new Map<string, folder>()
    for (const entry of order) if (isFolder(entry)) for (const id of entry.data) owners.set(id, entry)
    return owners
}

/** Position of each character in the sidebar order, folders flattened in place. */
export function sidebarPositions(order: CharacterOrder): Map<string, number> {
    const positions = new Map<string, number>()
    for (const entry of order) {
        if (isFolder(entry)) for (const id of entry.data) positions.set(id, positions.size)
        else positions.set(entry, positions.size)
    }
    return positions
}

/**
 * The folder tab: sidebar entries of listed characters. With a query, characters must match it and a folder stays when
 * its name or a member matches; a folder whose name matches keeps all its members.
 */
export function folderView(order: CharacterOrder, listed: ReadonlyMap<string, CatalogCharacter>, search: string): CatalogRootItem[] {
    const query = normalizeCatalogSearch(search)
    const items: CatalogRootItem[] = []
    for (const entry of order) {
        if (!isFolder(entry)) {
            const character = listed.get(entry)
            if (character && matches(character.name, query)) items.push({ kind: 'character', id: entry })
            continue
        }
        const present = entry.data.filter(id => listed.has(id))
        if (!present.length) continue
        const named = !!query && matches(entry.name, query)
        const members = query && !named ? present.filter(id => matches(listed.get(id)!.name, query)) : present
        if (query && !members.length) continue
        items.push({ kind: 'folder', id: entry.id, folder: entry, members, total: present.length })
    }
    return items
}

/** Characters filtered by the query and sorted for the all, archive and trash tabs. */
export function sortedCharacters<T extends CatalogCharacter>(
    characters: Iterable<T>, sort: CatalogSort, search: string, positions: ReadonlyMap<string, number>,
): T[] {
    const query = normalizeCatalogSearch(search)
    const list = [...characters].filter(character => matches(character.name, query))
    const byName = (a: T, b: T) => a.name.localeCompare(b.name)
    const compare: Record<CatalogSort, (a: T, b: T) => number> = {
        recent: (a, b) => b.lastInteraction - a.lastInteraction || byName(a, b),
        name: (a, b) => byName(a, b) || b.lastInteraction - a.lastInteraction,
        chats: (a, b) => b.chats - a.chats || b.lastInteraction - a.lastInteraction || byName(a, b),
        sidebar: (a, b) => (positions.get(a.id) ?? Infinity) - (positions.get(b.id) ?? Infinity) || byName(a, b),
    }
    return list.sort(compare[sort])
}

function snapshot(order: CharacterOrder): string {
    return JSON.stringify(order.map(entry => isFolder(entry) ? [entry.id, entry.data] : entry))
}

/** True when both orders list the same entries and folder members. */
export function sameCatalogOrder(a: CharacterOrder, b: CharacterOrder): boolean {
    return a === b || snapshot(a) === snapshot(b)
}

/**
 * Moves characters or one folder. Folders move only among root entries, a folder never enters a folder, and a folder that
 * loses its last character is removed. Returns `order` itself when the move changes nothing or is not allowed.
 */
export function moveCatalogItems(
    order: CharacterOrder, moving: CatalogMoving, drop: CatalogDrop, createFolder: (ids: string[]) => folder,
): CharacterOrder {
    const next: CharacterOrder = order.map(entry => isFolder(entry) ? { ...entry, data: entry.data.slice() } : entry)
    const rootIndex = (id: string) => next.findIndex(entry => isFolder(entry) ? entry.id === id : entry === id)
    const folderById = (id: string) => next.find((entry): entry is folder => isFolder(entry) && entry.id === id)

    if (moving.kind === 'folder') {
        if (drop.type !== 'before' && drop.type !== 'after' && drop.type !== 'end') return order
        if (drop.type !== 'end' && (drop.parent || drop.id === moving.id)) return order
        const from = rootIndex(moving.id)
        if (from < 0) return order
        const [entry] = next.splice(from, 1)
        let at = next.length
        if (drop.type !== 'end') {
            const target = rootIndex(drop.id)
            if (target < 0) return order
            at = target + Number(drop.type === 'after')
        }
        next.splice(at, 0, entry)
        return sameCatalogOrder(order, next) ? order : next
    }

    const positions = sidebarPositions(order)
    const ids = [...new Set(moving.ids)].filter(id => positions.has(id)).sort((a, b) => positions.get(a)! - positions.get(b)!)
    if (!ids.length) return order
    const moved = new Set(ids)
    const owners = folderOfCharacters(order)

    if (drop.type === 'into') {
        const target = order.find((entry): entry is folder => isFolder(entry) && entry.id === drop.folder)
        if (!target || ids.every(id => owners.get(id)?.id === drop.folder)) return order
    }
    if ((drop.type === 'before' || drop.type === 'after' || drop.type === 'group') && moved.has(drop.id)) return order
    if (drop.type === 'group' && (owners.has(drop.id) || !order.includes(drop.id))) return order

    // Removed characters leave an anchor where a new folder goes, or follow the folders they leave.
    const anchor = { anchor: true } as const
    type Slot = string | folder | typeof anchor
    const owner = (id: string) => owners.get(id)?.id
    const leaving = new Map<string, string[]>()
    for (const id of ids) {
        const from = owner(id)
        if (from) leaving.set(from, [...(leaving.get(from) ?? []), id])
    }
    const first = ids[0]
    const list: Slot[] = []
    for (const entry of next) {
        if (isFolder(entry)) {
            list.push(entry)
            if (drop.type === 'newFolder' && owner(first) === entry.id) list.push(anchor)
            if (drop.type === 'out' && leaving.has(entry.id)) list.push(...leaving.get(entry.id)!)
            entry.data = entry.data.filter(id => !moved.has(id))
        } else if (!moved.has(entry) || drop.type === 'out') {
            list.push(entry)
        } else if (drop.type === 'newFolder' && entry === first) {
            list.push(anchor)
        }
    }
    const rootAt = (id: string) => list.findIndex(entry => entry !== anchor && (isFolder(entry) ? entry.id === id : entry === id))

    switch (drop.type) {
        case 'out':
            break
        case 'newFolder':
            list.splice(list.indexOf(anchor), 1, createFolder(ids))
            break
        case 'end':
            list.push(...ids)
            break
        case 'into':
            folderById(drop.folder)!.data.push(...ids)
            break
        case 'group':
            list.splice(rootAt(drop.id), 1, createFolder([...ids, drop.id]))
            break
        case 'before':
        case 'after': {
            if (drop.parent) {
                const data = folderById(drop.parent)?.data
                const at = data?.indexOf(drop.id) ?? -1
                if (!data || at < 0) return order
                data.splice(at + Number(drop.type === 'after'), 0, ...ids)
            } else {
                const at = rootAt(drop.id)
                if (at < 0) return order
                list.splice(at + Number(drop.type === 'after'), 0, ...ids)
            }
            break
        }
    }
    // Only the folders this move empties go away; a folder that was already empty stays.
    const result = list.filter((entry): entry is string | folder => entry !== anchor && (!isFolder(entry) || entry.data.length > 0 || !leaving.has(entry.id)))
    return sameCatalogOrder(order, result) ? order : result
}

/** The order without these characters and without the folders they leave empty. */
export function withoutCatalogCharacters(order: CharacterOrder, ids: readonly string[]): CharacterOrder {
    const gone = new Set(ids)
    const next: CharacterOrder = []
    for (const entry of order) {
        if (!isFolder(entry)) {
            if (!gone.has(entry)) next.push(entry)
            continue
        }
        const data = entry.data.filter(id => !gone.has(id))
        if (data.length === entry.data.length) next.push(entry)
        else if (data.length) next.push({ ...entry, data })
    }
    return next
}
