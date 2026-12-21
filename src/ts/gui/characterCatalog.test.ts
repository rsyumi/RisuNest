import { describe, expect, it } from 'vitest'
import type { folder } from '../storage/database.svelte'
import {
    folderView,
    moveCatalogItems,
    sortedCharacters,
    sidebarPositions,
    withoutCatalogCharacters,
    type CatalogCharacter,
    type CatalogDrop,
    type CharacterOrder,
} from './characterCatalog'
import { moveSidebarItem } from './sidebarDrop'

const f = (id: string, data: string[], name = id): folder => ({ id, name, data, color: 'red' })
let created = 0
const create = (data: string[]): folder => ({ id: `new${++created}`, name: 'New Folder', data, color: '' })
const shape = (order: CharacterOrder) => order.map(entry => typeof entry === 'string' ? entry : `${entry.id}[${entry.data.join(',')}]`)
const character = (id: string, extra: Partial<CatalogCharacter> = {}): CatalogCharacter => ({
    id, index: 0, name: id, image: '', chats: 0, lastInteraction: 0, archived: false, ...extra,
})

describe('folderView', () => {
    const order: CharacterOrder = ['a', f('F', ['b', 'c'], 'Fantasy'), 'gone', f('G', ['gone2']), 'd']
    const listed = new Map(['a', 'b', 'c', 'd'].map(id => [id, character(id, { name: { a: 'Alice', b: 'Bob', c: 'Cara', d: 'Dan' }[id]! })]))

    it('keeps the sidebar order with folders in place and leaves out characters that are not listed', () => {
        expect(folderView(order, listed, '').map(item => item.kind === 'folder' ? `${item.id}:${item.members.join('')}` : item.id))
            .toEqual(['a', 'F:bc', 'd'])
    })

    it('keeps a folder with only its matching characters, or all of them when its own name matches', () => {
        expect(folderView(order, listed, 'ca').map(item => item.kind === 'folder' ? `${item.id}:${item.members.join('')}/${item.total}` : item.id))
            .toEqual(['F:c/2'])
        expect(folderView(order, listed, 'fant').map(item => item.kind === 'folder' ? `${item.id}:${item.members.join('')}` : item.id))
            .toEqual(['F:bc'])
        expect(folderView(order, listed, 'D A N').map(item => item.id)).toEqual(['d'])
    })
})

describe('sortedCharacters', () => {
    const list = [
        character('x', { name: 'Charlie', chats: 2, lastInteraction: 30 }),
        character('y', { name: 'alpha', chats: 9, lastInteraction: 10 }),
        character('z', { name: 'Bravo', chats: 2, lastInteraction: 20 }),
    ]
    const positions = sidebarPositions([f('F', ['z']), 'y', 'x'])

    it.each([
        ['recent', ['x', 'z', 'y']],
        ['name', ['y', 'z', 'x']],
        ['chats', ['y', 'x', 'z']],
        ['sidebar', ['z', 'y', 'x']],
    ] as const)('sorts by %s', (sort, expected) => {
        expect(sortedCharacters(list, sort, '', positions).map(c => c.id)).toEqual(expected)
    })

    it('filters by name before sorting', () => {
        expect(sortedCharacters(list, 'name', 'AV', positions).map(c => c.id)).toEqual(['z'])
    })
})

describe('moveCatalogItems', () => {
    const base = (): CharacterOrder => ['a', f('F', ['b', 'c']), 'd', f('G', ['e']), 'h']
    const one = (id: string) => ({ kind: 'character' as const, ids: [id] })

    it('reorders root characters and returns the same order when nothing moves', () => {
        const order = base()
        expect(shape(moveCatalogItems(order, one('h'), { type: 'before', id: 'a' }, create))).toEqual(['h', 'a', 'F[b,c]', 'd', 'G[e]'])
        expect(shape(moveCatalogItems(order, one('d'), { type: 'after', id: 'F' }, create))).toEqual(shape(order))
        expect(moveCatalogItems(order, one('d'), { type: 'after', id: 'F' }, create)).toBe(order)
        expect(moveCatalogItems(order, one('a'), { type: 'before', id: 'a' }, create)).toBe(order)
    })

    it('takes a character out of a folder into a root gap and removes only the folder it empties', () => {
        expect(shape(moveCatalogItems(base(), one('e'), { type: 'before', id: 'a' }, create))).toEqual(['e', 'a', 'F[b,c]', 'd', 'h'])
        expect(shape(moveCatalogItems([...base(), f('E', [])], one('h'), { type: 'before', id: 'a' }, create)))
            .toEqual(['h', 'a', 'F[b,c]', 'd', 'G[e]', 'E[]'])
    })

    it('reorders inside a folder', () => {
        expect(shape(moveCatalogItems(base(), one('c'), { type: 'before', id: 'b', parent: 'F' }, create))).toEqual(['a', 'F[c,b]', 'd', 'G[e]', 'h'])
    })

    it('puts characters at the end of a folder and ignores a drop on the folder they are all in', () => {
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['h', 'a'] }, { type: 'into', folder: 'F' }, create)))
            .toEqual(['F[b,c,a,h]', 'd', 'G[e]'])
        const order = base()
        expect(moveCatalogItems(order, one('b'), { type: 'into', folder: 'F' }, create)).toBe(order)
    })

    it('groups with a root character in its place, and never with a character inside a folder', () => {
        created = 0
        expect(shape(moveCatalogItems(base(), one('h'), { type: 'group', id: 'd' }, create))).toEqual(['a', 'F[b,c]', 'new1[h,d]', 'G[e]'])
        const order = base()
        expect(moveCatalogItems(order, one('h'), { type: 'group', id: 'b' }, create)).toBe(order)
    })

    it('takes characters out right after the folders they leave and leaves root characters in place', () => {
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['c', 'e', 'b', 'a'] }, { type: 'out' }, create)))
            .toEqual(['a', 'b', 'c', 'd', 'e', 'h'])
        const order = base()
        expect(moveCatalogItems(order, one('a'), { type: 'out' }, create)).toBe(order)
    })

    it('makes a new folder where the first chosen character was in sidebar order', () => {
        created = 0
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['h', 'd'] }, { type: 'newFolder' }, create)))
            .toEqual(['a', 'F[b,c]', 'new1[d,h]', 'G[e]'])
        created = 0
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['h', 'c'] }, { type: 'newFolder' }, create)))
            .toEqual(['a', 'F[b]', 'new1[c,h]', 'd', 'G[e]'])
        created = 0
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['e', 'a'] }, { type: 'newFolder' }, create)))
            .toEqual(['new1[a,e]', 'F[b,c]', 'd', 'h'])
    })

    it('inserts several characters together in sidebar order', () => {
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['h', 'b'] }, { type: 'after', id: 'a' }, create)))
            .toEqual(['a', 'b', 'h', 'F[c]', 'd', 'G[e]'])
        expect(shape(moveCatalogItems(base(), { kind: 'character', ids: ['a'] }, { type: 'end' }, create)))
            .toEqual(['F[b,c]', 'd', 'G[e]', 'h', 'a'])
    })

    it('moves a folder only among root entries', () => {
        const order = base()
        expect(shape(moveCatalogItems(order, { kind: 'folder', id: 'G' }, { type: 'before', id: 'a' }, create))).toEqual(['G[e]', 'a', 'F[b,c]', 'd', 'h'])
        expect(shape(moveCatalogItems(order, { kind: 'folder', id: 'F' }, { type: 'end' }, create))).toEqual(['a', 'd', 'G[e]', 'h', 'F[b,c]'])
        expect(moveCatalogItems(order, { kind: 'folder', id: 'G' }, { type: 'before', id: 'b', parent: 'F' }, create)).toBe(order)
        expect(moveCatalogItems(order, { kind: 'folder', id: 'G' }, { type: 'into', folder: 'F' }, create)).toBe(order)
        expect(moveCatalogItems(order, { kind: 'folder', id: 'F' }, { type: 'after', id: 'a' }, create)).toBe(order)
    })

    it('removes characters with the folders they empty and keeps a folder that was already empty', () => {
        const order: CharacterOrder = ['a', f('F', ['b', 'c']), f('E', []), f('G', ['e'])]
        expect(shape(withoutCatalogCharacters(order, ['a', 'c', 'e']))).toEqual(['F[b]', 'E[]'])
        expect(withoutCatalogCharacters(order, ['x'])).toEqual(order)
    })

    it('keeps folder appearance fields and leaves the input untouched', () => {
        const order = base()
        const before = JSON.stringify(order)
        const next = moveCatalogItems(order, one('a'), { type: 'into', folder: 'F' }, create)
        expect(JSON.stringify(order)).toBe(before)
        expect(next[0]).toMatchObject({ id: 'F', color: 'red', data: ['b', 'c', 'a'] })
    })
})

describe('moveCatalogItems and the sidebar', () => {
    it('moves any one character or folder the way a sidebar drag does', () => {
        const order = (): CharacterOrder => ['a', f('F', ['b', 'c']), 'd', f('G', ['e']), 'h']
        const make = (data: string[]): folder => ({ id: 'new', name: 'New Folder', data, color: '' })
        const items: { type: 'normal' | 'folder', id: string, parent?: string }[] = [
            ...['a', 'd', 'h'].map(id => ({ type: 'normal' as const, id })),
            ...[['b', 'F'], ['c', 'F'], ['e', 'G']].map(([id, parent]) => ({ type: 'normal' as const, id, parent })),
            ...['F', 'G'].map(id => ({ type: 'folder' as const, id })),
        ]
        const position = (item: typeof items[number]) => ({ item: { type: item.type, id: item.id, slot: 0 }, parent: item.parent })
        let compared = 0
        for (const from of items) {
            for (const to of items) {
                for (const side of ['before', 'after', 'centre'] as const) {
                    const parent = to.parent
                    // The catalog offers a centre drop only on root entries, and a drop on the folder a character is in does nothing.
                    if (side === 'centre' && (parent || from.parent === to.id)) continue
                    const drop: CatalogDrop = side !== 'centre' ? { type: side, id: to.id, parent }
                        : to.type === 'folder' ? { type: 'into' as const, folder: to.id } : { type: 'group' as const, id: to.id }
                    const moving = from.type === 'folder' ? { kind: 'folder' as const, id: from.id } : { kind: 'character' as const, ids: [from.id] }
                    expect(shape(moveCatalogItems(order(), moving, drop, make)), `${from.id} ${side} ${to.id}`)
                        .toEqual(shape(moveSidebarItem(order(), position(from), { ...position(to), side }, make)))
                    compared++
                }
            }
        }
        expect(compared).toBeGreaterThan(150)
    })
})

