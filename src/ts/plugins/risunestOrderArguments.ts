import { folderColorAngles, folderPresetColors, normalizeHexColor } from '../gui/folderAppearance'
import type { OrderPlacement } from '../storage/characterOrderMutation'
import { checkKnownKeys, isPlainJsonObject } from './risunestHostContext'
import type { EditFailure, FolderColor, FolderEdit, FolderIcon, OrderOperation } from './risunestOrderOperations'

function string(value: unknown): string {
    if (typeof value !== 'string') throw new TypeError('Expected a string')
    return value
}

function id(value: unknown): string {
    const result = string(value)
    if (!result.length) throw new TypeError('Expected a non-empty ID')
    return result
}

function index(value: unknown): number {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new TypeError('Expected a non-negative integer index')
    return value
}

export function orderPlacement(value: unknown): OrderPlacement {
    checkKnownKeys(value, ['folder', 'index'])
    return {
        ...('folder' in value && { folder: id(value.folder) }),
        ...('index' in value && { index: index(value.index) }),
    }
}

class InvalidAppearance {
    constructor(readonly field: string) {}
}

function hex(value: unknown, field: string): string {
    const raw = string(value)
    const color = normalizeHexColor(raw)
    if (!color || raw !== raw.trim()) throw new InvalidAppearance(field)
    return color
}

function folderColor(value: unknown): FolderColor {
    if (!isPlainJsonObject(value)) throw new TypeError('Expected a color object')
    switch (value.type) {
        case 'preset': {
            checkKnownKeys(value, ['type', 'preset'])
            const preset = string(value.preset)
            const match = folderPresetColors.find(color => color === preset)
            if (!match) throw new InvalidAppearance('color')
            return { type: 'preset', preset: match }
        }
        case 'solid':
            checkKnownKeys(value, ['type', 'color'])
            return { type: 'solid', color: hex(value.color, 'color') }
        case 'gradient': {
            checkKnownKeys(value, ['type', 'colors', 'angle'])
            if (!Array.isArray(value.colors) || value.colors.length !== 2) throw new TypeError('Expected two gradient colors')
            if ('angle' in value && typeof value.angle !== 'number') throw new TypeError('Expected a numeric angle')
            const angle = folderColorAngles.find(angle => angle === (value.angle ?? 135))
            if (angle === undefined) throw new InvalidAppearance('color')
            return { type: 'gradient', colors: [hex(value.colors[0], 'color'), hex(value.colors[1], 'color')], angle }
        }
        default: throw new TypeError('Unknown color type')
    }
}

function folderIcon(value: unknown): FolderIcon {
    if (!isPlainJsonObject(value)) throw new TypeError('Expected an icon object')
    switch (value.type) {
        case 'glyph':
            checkKnownKeys(value, ['type'])
            return { type: 'glyph' }
        case 'text':
            checkKnownKeys(value, ['type', 'text'])
            return { type: 'text', text: string(value.text) }
        case 'image':
            checkKnownKeys(value, ['type', 'asset'])
            return { type: 'image', asset: string(value.asset) }
        default: throw new TypeError('Unknown icon type')
    }
}

const appearanceKeys = ['name', 'icon', 'color', 'textColor']
function appearance(value: Record<string, unknown>): FolderEdit {
    const edit: FolderEdit = {}
    if ('name' in value) {
        edit.name = string(value.name)
        // The folder manager cannot save a name without visible characters either.
        if (!edit.name.trim()) throw new InvalidAppearance('name')
    }
    if ('color' in value) edit.color = folderColor(value.color)
    if ('icon' in value) edit.icon = folderIcon(value.icon)
    if ('textColor' in value) edit.textColor = value.textColor === null ? null : hex(value.textColor, 'textColor')
    return edit
}

function operationFrom(value: unknown): OrderOperation {
    if (!isPlainJsonObject(value)) throw new TypeError('Expected an order operation')
    switch (value.type) {
        case 'move':
            checkKnownKeys(value, ['type', 'id', 'to'])
            return { type: 'move', id: id(value.id), to: orderPlacement(value.to) }
        case 'deleteFolder':
            checkKnownKeys(value, ['type', 'id'])
            return { type: 'deleteFolder', id: id(value.id) }
        case 'updateFolder':
            checkKnownKeys(value, ['type', 'id', ...appearanceKeys])
            return { type: 'updateFolder', id: id(value.id), ...appearance(value) }
        case 'createFolder': {
            checkKnownKeys(value, ['type', 'characters', 'index', ...appearanceKeys])
            if (!Array.isArray(value.characters) || !value.characters.length) throw new TypeError('Expected a non-empty character list')
            const characters = Array.from(value.characters, id)
            if (new Set(characters).size !== characters.length) throw new TypeError('Duplicate character ID')
            return { type: 'createFolder', characters, ...('index' in value && { index: index(value.index) }), ...appearance(value) }
        }
        default: throw new TypeError('Unknown order operation')
    }
}

export function parseOrderOperations(input: unknown): OrderOperation[] | EditFailure {
    if (!Array.isArray(input)) throw new TypeError('Expected an operations array')
    const operations: OrderOperation[] = []
    for (const [operation, value] of input.entries()) {
        try {
            operations.push(operationFrom(value))
        } catch (error) {
            if (!(error instanceof InvalidAppearance)) throw error
            return { status: 'rejected', reason: 'value', operation, field: error.field }
        }
    }
    return operations
}
