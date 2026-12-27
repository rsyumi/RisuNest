import type { PersistentUnitMutation } from './persistentDataStore'

/** What decides where a root field is stored, as far as another writer stored it differently from the page. */
export interface SelectionElsewhere {
    presetId?: string
    personaIds?: readonly (string | null)[]
    appearancePresetId?: string
    appearancePresetIds?: readonly (string | null)[]
    /** The switches that keep fields apart from the presets. */
    flags: Record<string, unknown>
}

interface PersistentIdentityHooks {
    beforeCapture(): void
    afterRemoteApply(): void
    translateRootUnitIntents?(mutations: readonly PersistentUnitMutation[], elsewhere?: SelectionElsewhere): PersistentUnitMutation[]
    /** Loaded presets applied in place of the selection, which a projected working set keeps loaded. */
    residentPresetIds?(): string[]
}

let hooks: PersistentIdentityHooks | null = null

export function configurePersistentIdentityHooks(value: PersistentIdentityHooks): void {
    hooks = value
}

export function flushPersistentIdentityEdits(): void { hooks?.beforeCapture() }
export function derivePersistentIdentityMirrors(): void { hooks?.afterRemoteApply() }
export function getResidentPresetIds(): string[] { return hooks?.residentPresetIds?.() ?? [] }
export function translatePersistentRootUnitIntents(mutations: readonly PersistentUnitMutation[], elsewhere?: SelectionElsewhere): PersistentUnitMutation[] {
    return hooks?.translateRootUnitIntents?.(mutations, elsewhere) ?? [...mutations]
}
