import { SvelteMap } from 'svelte/reactivity'
import { holdDeletedOwnerAssetCleanup } from './storage/deletedOwnerAssetCleanup'

// How many running removals cover each character.
const removing = new SvelteMap<string, number>()
const running = new Set<Promise<unknown>>()

/** Whether a confirmed removal of this character is not saved yet. The character stays stored until it is. */
export const isCharacterBeingRemoved = (id: string): boolean => removing.has(id)

/**
 * Runs the confirmed removal of `ids`, which count as being removed until it settles. The assets of
 * deleted characters are cleaned up once no removal is left, so a cleanup never delays a removal
 * confirmed before it.
 */
export function trackCharacterRemoval<T>(ids: readonly string[], remove: () => Promise<T>): Promise<T> {
    for (const id of ids) removing.set(id, (removing.get(id) ?? 0) + 1)
    const releaseCleanup = holdDeletedOwnerAssetCleanup()
    const removal = remove().finally(() => {
        running.delete(removal)
        for (const id of ids) {
            const left = removing.get(id)! - 1
            if (left) removing.set(id, left)
            else removing.delete(id)
        }
        releaseCleanup()
    })
    running.add(removal)
    return removal
}

/** Resolves once every confirmed removal was saved or failed. */
export async function settleCharacterRemovals(): Promise<void> {
    while (running.size) await Promise.allSettled(running)
}
