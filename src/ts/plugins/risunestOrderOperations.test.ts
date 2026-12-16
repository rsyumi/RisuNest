import { describe, expect, it } from 'vitest'
import { nearestFolderPreset } from '../gui/folderAppearance'
import { repairCharacterOrder } from '../storage/characterOrderMutation'
import { applyOrderOperations, describeCharacterOrder, type OrderOperation } from './risunestOrderOperations'

const defaults = { folderName: 'New Folder', newIds: ['new'], images: new Map([['assets/pic.png', 'image-source']]) }
const folder = (id: string, ...data: string[]) => ({ id, data, name: id, color: 'green' })

describe('plugin sidebar order', () => {
    it('repairs in sidebar order, keeping the first occurrence and appending omitted active characters', () => {
        const names = new Map(['a', 'b', 'c', 'd', '§playground'].map(id => [id, id.toUpperCase()]))
        const original = ['a', { ...folder('f', 'a', 'b', 'gone'), iconType: 'glyph' as const, imgFile: 'unused', colorStops: ['bad'] },
            folder('empty', 'gone'), folder('g', 'c', 'b'), '§playground', 'missing', 'a']
        const order = repairCharacterOrder(original, names.keys())
        const char = (id: string) => ({ type: 'character', id, name: id.toUpperCase() })
        expect(describeCharacterOrder(order, names)).toEqual({ total: 4, items: [char('a'),
            { type: 'folder', id: 'f', name: 'f', characters: [char('b')], icon: { type: 'glyph' }, color: { type: 'preset', preset: 'green' }, textColor: null },
            { type: 'folder', id: 'g', name: 'g', characters: [char('c')], icon: { type: 'text', text: '' }, color: { type: 'preset', preset: 'green' }, textColor: null },
            char('d')] })
    })

    it('counts indexes after removal and replays a saved layout in read order', () => {
        const original = ['a', folder('f', 'b', 'c'), 'd']
        const changed = applyOrderOperations(original, [
            { type: 'move', id: 'a', to: { index: 2 } },
            { type: 'move', id: 'c', to: { folder: 'f', index: 0 } },
        ], defaults)
        expect(changed).toMatchObject({ order: [folder('f', 'c', 'b'), 'd', 'a'] })
        if (changed.status !== 'applied') throw Error(changed.status)
        const restored = applyOrderOperations(changed.order, [
            { type: 'move', id: 'a', to: { index: 0 } },
            { type: 'move', id: 'f', to: { index: 1 } },
            { type: 'move', id: 'b', to: { folder: 'f', index: 0 } },
            { type: 'move', id: 'c', to: { folder: 'f', index: 90 } },
            { type: 'move', id: 'd', to: {} },
        ], defaults)
        expect(restored).toMatchObject({ order: original })
    })

    it('keeps an empty folder as a destination until the batch ends and reports created and emptied IDs', () => {
        const original = [folder('first', 'a', 'b'), 'c', 'd']
        const result = applyOrderOperations(original, [
            { type: 'createFolder', characters: ['b', 'c', 'a'], index: 0 },
            { type: 'move', id: 'c', to: { folder: 'first' } },
            { type: 'move', id: 'b', to: { folder: 'first' } },
            { type: 'move', id: 'a', to: { index: 99 } },
            { type: 'deleteFolder', id: 'first' },
        ], defaults)
        expect(result).toEqual({ status: 'applied', order: ['c', 'b', 'd', 'a'], createdFolders: ['new'], removedFolders: ['first', 'new'] })
    })

    it('reports the failing operation and preserves the input even after an earlier move', () => {
        for (const [bad, failure] of [
            [{ type: 'move', id: 'f', to: { folder: 'g' } }, { reason: 'nested-folder' }],
            [{ type: 'createFolder', characters: ['a', 'f'] }, { reason: 'kind' }],
            [{ type: 'move', id: 'a', to: { folder: 'b' } }, { reason: 'kind' }],
            [{ type: 'deleteFolder', id: 'b' }, { reason: 'kind' }],
            [{ type: 'updateFolder', id: 'missing' }, {}],
        ] as const) {
            const order = ['a', folder('f', 'b'), folder('g', 'c')]
            const result = applyOrderOperations(order, [{ type: 'move', id: 'c', to: { index: 0 } }, bad as OrderOperation], defaults)
            expect(result).toEqual({ status: 'reason' in failure ? 'rejected' : 'not-found', ...failure, operation: 1 })
            expect(order).toEqual(['a', folder('f', 'b'), folder('g', 'c')])
        }
    })

    it('stores manager colors and image fields, and replaces only the named parts', () => {
        const original = { ...folder('f', 'a'), colorStops: ['invalid'], imgFile: 'assets/hidden.png', iconType: 'glyph' as const }
        expect(applyOrderOperations([original], [{ type: 'updateFolder', id: 'f', name: 'renamed' }], defaults)).toMatchObject({ order: [{ ...original, name: 'renamed' }] })
        const appearance = { color: { type: 'gradient', colors: ['#ABC', '#123456'] }, icon: { type: 'image', asset: 'assets/pic.png' }, textColor: '#DEF' } as const
        const changed = applyOrderOperations([original], [{ type: 'updateFolder', id: 'f', ...appearance, color: { ...appearance.color, colors: [...appearance.color.colors] } }], defaults)
        if (changed.status !== 'applied') throw Error(changed.status)
        expect(changed.order).toEqual([{ ...folder('f', 'a'), color: nearestFolderPreset(['#aabbcc', '#123456']), colorStops: ['#aabbcc', '#123456'], colorAngle: 135, imgFile: 'assets/pic.png', img: 'image-source', textColor: '#ddeeff' }])
        const reset = applyOrderOperations(changed.order, [{ type: 'updateFolder', id: 'f', icon: { type: 'text', text: 'AB' }, textColor: null, color: { type: 'solid', color: '#f00' } }], defaults)
        expect(reset).toMatchObject({ order: [{ iconType: 'text', iconText: 'AB', imgFile: 'assets/pic.png', img: 'image-source', colorStops: ['#ff0000'], color: nearestFolderPreset(['#ff0000']) }] })
        // As in the folder manager, a type change keeps what the new type hides.
        if (reset.status !== 'applied') throw Error(reset.status)
        expect(applyOrderOperations(reset.order, [{ type: 'updateFolder', id: 'f', icon: { type: 'glyph' } }], defaults))
            .toMatchObject({ order: [{ iconType: 'glyph', iconText: 'AB', imgFile: 'assets/pic.png', img: 'image-source' }] })
    })
})
