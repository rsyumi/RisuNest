import type { PersistentUnitMutation } from './persistentDataStore'
import { readRootSelection, type ScopedRevisionReader } from './storeSelectors'

const SELECTION = JSON.stringify(['root', 'selectedPersona'])
const ORDER = JSON.stringify(['order', 'personas'])

/**
 * Units that remove the persona selected at the reader's revision, and select none themselves, also select the
 * first one that is left. Without that the store keeps naming the removed persona.
 */
export async function selectRemainingPersona(
    reader: Pick<ScopedRevisionReader, 'revision' | 'readRootSelection'>, units: readonly PersistentUnitMutation[],
): Promise<PersistentUnitMutation[]> {
    const removed = new Set<string | null>(), added: string[] = []
    let written: readonly string[] = []
    for (const unit of units) {
        const [kind, scope, id] = JSON.parse(unit.key) as string[]
        if (kind === 'exists' && scope === 'persona') {
            if (unit.type === 'delete') removed.add(id)
            else added.push(id)
        } else if (unit.key === ORDER && unit.type === 'set') written = unit.value as string[]
    }
    if (!removed.size || units.some(({ key }) => key === SELECTION)) return [...units]
    const { fields: { selectedPersona = 0 }, orders: { personas: stored = [] } } = await readRootSelection(reader, { fields: ['selectedPersona'], orders: ['personas'] })
    const selected = stored[typeof selectedPersona === 'string' ? Math.max(0, stored.indexOf(selectedPersona)) : selectedPersona]
    if (selected === undefined || !removed.has(selected)) return [...units]
    // The written order can still name personas that another writer removed.
    const left = new Set([...stored, ...added].filter((id) => !removed.has(id)))
    const first = [...written, ...left].find((id) => left.has(id))
    // The app selects the persona that it adds to an empty list.
    return first ? [...units, { key: SELECTION, type: 'set', value: first }] : [...units]
}
