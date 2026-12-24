import { commitPreparedUnitIntent } from '../storage/persistentDataRuntime.svelte'
import { readRootSelection } from '../storage/storeSelectors'

/**
 * `installed` with the `chosen` names in the chosen order, in the places those names hold now.
 * A name that is no longer installed is left out, and every other installed name keeps its place.
 */
export function arrangePluginNames(installed: readonly string[], chosen: readonly string[]): string[] {
    const places = new Set(installed)
    const next = [...new Set(chosen)].filter((name) => places.has(name))
    const moving = new Set(next)
    let index = 0
    return installed.map((name) => moving.delete(name) ? next[index++] : name)
}

/** Stores the load order the user chose for the plugins they were shown. Plugins load in the order of the list. */
export async function savePluginOrder(chosen: readonly string[]): Promise<void> {
    await commitPreparedUnitIntent('plugin-order', async (reader) => {
        // Read at the revision the order is written to, so a plugin added or removed meanwhile is counted.
        const stored = (await readRootSelection(reader, { orders: ['plugins'] })).orders.plugins ?? []
        const installed = stored.filter((name) => name !== null)
        const next = arrangePluginNames(installed, chosen)
        if (next.every((name, index) => name === installed[index])) return null
        return { unitMutations: [{ key: JSON.stringify(['order', 'plugins']), type: 'set', value: next }], conversations: [] }
    })
}
