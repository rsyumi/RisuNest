import type { folder } from '../storage/database.svelte'
import type { CharacterOrder, OrderPlacement } from '../storage/characterOrderMutation'
import {
    applyFolderDraft, folderDraftFrom, releaseFolder, resolveFolderAppearance,
    type FolderPresetColor, type folderColorAngles,
} from '../gui/folderAppearance'

export type FolderIcon = { type: 'text'; text: string } | { type: 'glyph' } | { type: 'image'; asset: string }
export type FolderColor =
    | { type: 'preset'; preset: FolderPresetColor }
    | { type: 'solid'; color: string }
    | { type: 'gradient'; colors: [string, string]; angle?: typeof folderColorAngles[number] }

export interface FolderEdit {
    name?: string
    icon?: FolderIcon
    color?: FolderColor
    textColor?: string | null
}

export type OrderOperation =
    | { type: 'move'; id: string; to: OrderPlacement }
    | ({ type: 'createFolder'; characters: string[]; index?: number } & FolderEdit)
    | ({ type: 'updateFolder'; id: string } & FolderEdit)
    | { type: 'deleteFolder'; id: string }

export type EditFailure =
    | { status: 'not-found'; operation: number }
    | { status: 'rejected'; reason: 'kind' | 'nested-folder' | 'value'; operation: number; field?: string }

export function describeCharacterOrder(order: CharacterOrder, names: ReadonlyMap<string, string>) {
    const character = (id: string) => ({ type: 'character' as const, id, name: names.get(id)! })
    const items = order.map(entry => {
        if (typeof entry === 'string') return character(entry)
        const { iconType, stops, angle, preset, textColor } = resolveFolderAppearance(entry)
        let icon: FolderIcon
        if (iconType === 'image') icon = { type: 'image', asset: entry.imgFile! }
        else if (iconType === 'glyph') icon = { type: 'glyph' }
        else icon = { type: 'text', text: typeof entry.iconText === 'string' && entry.iconText.trim() ? entry.iconText : '' }
        const color: FolderColor = !stops ? { type: 'preset', preset }
            : stops.length === 1 ? { type: 'solid', color: stops[0] }
            : { type: 'gradient', colors: [stops[0], stops[1]], angle: angle as typeof folderColorAngles[number] }
        return { type: 'folder' as const, id: entry.id, name: typeof entry.name === 'string' ? entry.name : '', icon, color, textColor, characters: entry.data.map(character) }
    })
    return { items, total: items.length }
}

function editFolder(stored: folder, edit: FolderEdit, images: ReadonlyMap<string, string>): folder {
    // Inactive picker colors are never written. Every custom color is supplied in full.
    const draft = folderDraftFrom(stored, { darkbg: '#000000' })
    if (edit.icon) {
        // As in the folder manager, the image and text a new type hides stay stored.
        draft.iconType = edit.icon.type
        if (edit.icon.type === 'image') draft.imgFile = edit.icon.asset
        if (edit.icon.type === 'text') draft.iconText = edit.icon.text
    }
    if (edit.color) {
        draft.colorMode = edit.color.type
        if (edit.color.type === 'preset') draft.preset = edit.color.preset
        if (edit.color.type === 'solid') draft.solid = edit.color.color
        if (edit.color.type === 'gradient') {
            draft.gradient = edit.color.colors
            draft.angle = edit.color.angle ?? 135
        }
    }
    if (edit.textColor !== undefined) {
        draft.textMode = edit.textColor === null ? 'auto' : 'manual'
        if (edit.textColor !== null) draft.textColor = edit.textColor
    }
    const converted = applyFolderDraft(stored, draft)
    if (edit.icon?.type === 'image') converted.img = images.get(edit.icon.asset)!
    // The manager saves its entire draft. The API replaces only the parts named by the caller.
    const next = { ...stored }
    const copy = <K extends keyof folder>(key: K) => {
        if (Object.hasOwn(converted, key)) next[key] = converted[key]
        else delete next[key]
    }
    if (edit.name !== undefined) next.name = edit.name
    if (edit.icon) for (const key of ['iconType', 'iconText', 'imgFile', 'img'] as const) copy(key)
    if (edit.color) for (const key of ['color', 'colorStops', 'colorAngle'] as const) copy(key)
    if (edit.textColor !== undefined) copy('textColor')
    return next
}

/** Evaluate a batch on private lists. Empty folders remain addressable until the last operation. */
export function applyOrderOperations(
    initial: CharacterOrder,
    operations: readonly OrderOperation[],
    defaults: { folderName: string; newIds: readonly string[]; images: ReadonlyMap<string, string> },
): { status: 'applied'; order: CharacterOrder; createdFolders: string[]; removedFolders: string[] } | EditFailure {
    let order = initial.map(entry => typeof entry === 'string' ? entry : { ...entry, data: [...entry.data] })
    const folders = new Map<string, folder>()
    const parents = new Map<string, folder | null>()
    for (const entry of order) {
        if (typeof entry === 'string') parents.set(entry, null)
        else {
            folders.set(entry.id, entry)
            for (const id of entry.data) parents.set(id, entry)
        }
    }
    const createdFolders: string[] = []
    const removedFolders: string[] = []
    const detach = (id: string) => {
        const list = parents.get(id)?.data ?? order
        list.splice(list.indexOf(id), 1)
    }
    for (const [operation, op] of operations.entries()) {
        const missing = { status: 'not-found' as const, operation }
        const wrongKind = { status: 'rejected' as const, reason: 'kind' as const, operation }
        if (op.type === 'createFolder') {
            for (const id of op.characters) {
                if (!parents.has(id)) return folders.has(id) ? wrongKind : missing
                detach(id)
            }
            const id = defaults.newIds[createdFolders.length]
            const entry = editFolder({ id, data: [...op.characters], name: defaults.folderName, color: 'default' }, op, defaults.images)
            createdFolders.push(id)
            for (const child of entry.data) parents.set(child, entry)
            order.splice(op.index ?? order.length, 0, entry)
            continue
        }
        const entry = folders.get(op.id)
        if (!entry && !parents.has(op.id)) return missing
        if (op.type === 'move') {
            if (entry && op.to.folder !== undefined) return { status: 'rejected', reason: 'nested-folder', operation }
            const destination = op.to.folder === undefined ? undefined : folders.get(op.to.folder)
            if (op.to.folder !== undefined && !destination) return parents.has(op.to.folder) ? wrongKind : missing
            if (entry) {
                order.splice(order.indexOf(entry), 1)
                order.splice(op.to.index ?? order.length, 0, entry)
            } else {
                detach(op.id)
                const list = destination?.data ?? order
                list.splice(op.to.index ?? list.length, 0, op.id)
                parents.set(op.id, destination ?? null)
            }
        } else if (!entry) {
            return wrongKind
        } else if (op.type === 'deleteFolder') {
            order = releaseFolder(order, entry.id)
            folders.delete(entry.id)
            removedFolders.push(entry.id)
            for (const id of entry.data) parents.set(id, null)
        } else {
            const next = editFolder(entry, op, defaults.images)
            order[order.indexOf(entry)] = next
            folders.set(entry.id, next)
            for (const id of next.data) parents.set(id, next)
        }
    }
    order = order.filter(entry => {
        if (typeof entry === 'string' || entry.data.length) return true
        removedFolders.push(entry.id)
        return false
    })
    return { status: 'applied', order, createdFolders, removedFolders }
}
