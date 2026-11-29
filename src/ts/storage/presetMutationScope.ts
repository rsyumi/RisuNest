import type { botPreset } from './database.svelte'
import type { PresetSummary } from './persistentDataStore'

/**
 * Names the presets whose stored bodies a preset mutation reads or edits, from the stored list in
 * its order and the index of the stored selection. A mutation given a scope may run twice: when it
 * reaches a body outside the scope, it runs again on fresh state that holds every body.
 */
export type PresetBodyScope = (
    presets: readonly PresetSummary[],
    selected: number,
) => Iterable<string | undefined>

export class PresetBodyNotLoadedError extends Error {
    constructor(readonly presetId: string) {
        super(`Preset ${presetId} body was not loaded`)
        this.name = 'PresetBodyNotLoadedError'
    }
}

// `then` reads as absent instead of throwing: a promise that resolves to a stand-in looks for it.
const summaryFields: ReadonlySet<PropertyKey> = new Set(['id', 'name', 'image', 'then'])
const standIns = new WeakSet<object>()

/**
 * Stands in a preset list for a preset whose body was not read. It answers `id`, `name` and `image`;
 * any other read, every write and every copy throws, so a partial body is never stored as a preset.
 */
export function createPresetSummaryStandIn(summary: Pick<PresetSummary, 'id' | 'name' | 'image'>): botPreset {
    const fields = { id: summary.id, name: summary.name, image: summary.image }
    const refuse = (): never => { throw new PresetBodyNotLoadedError(summary.id) }
    const standIn = new Proxy(fields, {
        get: (target, key) => typeof key === 'symbol' || summaryFields.has(key) ? Reflect.get(target, key) : refuse(),
        has: (target, key) => typeof key === 'symbol' || summaryFields.has(key) ? Reflect.has(target, key) : refuse(),
        getOwnPropertyDescriptor: (target, key) => typeof key === 'symbol' || summaryFields.has(key)
            ? Reflect.getOwnPropertyDescriptor(target, key) : refuse(),
        set: refuse,
        defineProperty: refuse,
        deleteProperty: refuse,
        ownKeys: refuse,
    })
    standIns.add(standIn)
    return standIn as unknown as botPreset
}

export function isPresetSummaryStandIn(value: unknown): boolean {
    return typeof value === 'object' && value !== null && standIns.has(value)
}
