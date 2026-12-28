import type { botPreset } from './database.svelte'
import type { PersistentRoot, PersistentUnitMutation, RootMutation } from './persistentDataStore'
import { defineOwnEnumerableProperty } from './ownEnumerableProperty'
import { diffFields, diffRecordCollection, recordCollections } from './persistentUnitCapture'
import { canonicalClone, canonicalJson, canonicalValuesEqual, requiresWholeObjectCapture } from './saveCoordinatorHelpers'

/**
 * Captured root fields by key. Each value is an owned JSON value that is never mutated, so an
 * acknowledged baseline and later captures share every unchanged field, and every unchanged member
 * of a field that is stored by member.
 */
export type RootEntries = ReadonlyMap<string, unknown>

const memberMapFields = new Set(['explicitGlobalChatVariables', 'protectedPresetValues'])

/** Root fields stored as one unit per member: records by ID or name, personas and appearance presets by ID and field, and keyed maps. */
export function isMemberRootField(key: string): boolean {
    return recordCollections.has(key) || key === 'personas' || key === 'appearancePresets' || memberMapFields.has(key)
}

/** Whether two captured values have the same JSON, by reference first. */
export function sameEntryValue(left: unknown, right: unknown): boolean {
    if (left === right) return true
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
    if (Array.isArray(left) !== Array.isArray(right)) return false
    if (Array.isArray(left)) {
        const other = right as unknown[]
        if (left.length !== other.length) return false
        for (let index = 0; index < left.length; index++) {
            if (!sameEntryValue(left[index], other[index])) return false
        }
        return true
    }
    // Captured objects keep canonical key order, so equal key sets list in the same order.
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (let index = 0; index < leftKeys.length; index++) {
        const key = leftKeys[index]
        if (key !== rightKeys[index]) return false
        if (!sameEntryValue((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key])) return false
    }
    return true
}

export function sameRootEntries(left: RootEntries | null, right: RootEntries | null): boolean {
    if (left === right) return true
    if (!left || !right || left.size !== right.size) return false
    for (const [key, value] of left) {
        if (!right.has(key) || !sameEntryValue(value, right.get(key))) return false
    }
    return true
}

/**
 * The captured value of one root field, or undefined when JSON omits it. A serialization hook on
 * the field value receives the field key, as it does when the whole root is serialized.
 */
export function captureEntryValue(key: string, value: unknown): unknown {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
    if (typeof value === 'number') return Number.isFinite(value) ? value === 0 ? 0 : value : null
    if (value === undefined || typeof value === 'symbol') return undefined
    if (typeof value === 'object' && !requiresWholeObjectCapture(value)) return canonicalClone(value)
    const parsed = JSON.parse(canonicalJson({ [key]: value })) as Record<string, unknown>
    return Object.hasOwn(parsed, key) ? parsed[key] : undefined
}

/** Whether serializing the object calls its own hook, which then sees the whole object. */
export function hasSerializationHook(value: object): boolean {
    const hook = Object.getOwnPropertyDescriptor(value, 'toJSON')
    return Boolean(hook?.enumerable && (hook.get || typeof hook.value === 'function'))
}

/**
 * Captures a plain root field by field. A value equal to the one in `previous` keeps that value,
 * and so does an equal member of a field stored by member.
 */
export function captureRootEntries(
    root: object,
    previous?: RootEntries | null,
    omit?: ReadonlySet<string>,
    transform?: (key: string, value: unknown) => unknown,
): RootEntries {
    const source = root as Record<string, unknown>
    const next = new Map<string, unknown>()
    if (hasSerializationHook(source)) {
        // A hook on the root sees every field, so only the complete serializer gives its result.
        const copy: Record<string, unknown> = {}
        for (const key of Object.keys(source)) {
            if (!omit?.has(key)) defineOwnEnumerableProperty(copy, key, transform ? transform(key, source[key]) : source[key])
        }
        const value = JSON.parse(canonicalJson(copy)) as unknown
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Persistent root must serialize to an object')
        for (const key of Object.keys(value).sort()) next.set(key, (value as Record<string, unknown>)[key])
    } else {
        for (const key of Object.keys(source).sort()) {
            if (omit?.has(key)) continue
            const value = captureEntryValue(key, transform ? transform(key, source[key]) : source[key])
            if (value !== undefined) next.set(key, value)
        }
    }
    return reuseRootEntries(next, previous)
}

/**
 * The baseline with each value that equals the live one replaced by the live value, so later
 * comparisons stop at the reference check. Returns `live` itself when every field is equal.
 */
export function shareRootEntries(baseline: RootEntries, live: RootEntries): RootEntries {
    if (baseline === live) return live
    return reuseRootEntries(new Map(baseline), live)
}

/** Keeps each value of `previous` that equals its replacement, and `previous` itself when nothing changed. */
export function reuseRootEntries(next: Map<string, unknown>, previous?: RootEntries | null): RootEntries {
    if (!previous) return next
    let unchanged = next.size === previous.size
    for (const [key, value] of next) {
        if (!previous.has(key)) {
            unchanged = false
            continue
        }
        const shared = shareEntryValue(key, previous.get(key), value)
        if (shared !== value) next.set(key, shared)
        if (shared !== previous.get(key)) unchanged = false
    }
    return unchanged ? previous : next
}

function shareEntryValue(key: string, before: unknown, after: unknown): unknown {
    if (sameEntryValue(before, after)) return before
    if (!isMemberRootField(key) || !before || !after || typeof before !== 'object' || typeof after !== 'object') return after
    if (Array.isArray(before) && Array.isArray(after)) return shareMembers(before, after, recordCollections.get(key) ?? 'id')
    if (Array.isArray(before) || Array.isArray(after)) return after
    let replaced = false
    const shared: Record<string, unknown> = {}
    for (const member of Object.keys(after)) {
        const value = (after as Record<string, unknown>)[member]
        const previous = Object.hasOwn(before, member) ? (before as Record<string, unknown>)[member] : undefined
        const keep = previous !== undefined && previous !== value && sameEntryValue(previous, value)
        replaced ||= keep
        defineOwnEnumerableProperty(shared, member, keep ? previous : value)
    }
    return replaced ? shared : after
}

/** `after` with each member equal to the member of `before` with the same identity replaced by that member. */
function shareMembers(before: readonly unknown[], after: unknown[], identity: string): unknown[] {
    const members = new Map<unknown, unknown>()
    for (const member of before) {
        if (member && typeof member === 'object') members.set((member as Record<string, unknown>)[identity], member)
    }
    let replaced = false
    const shared = after.map((member) => {
        const id = member && typeof member === 'object' ? (member as Record<string, unknown>)[identity] : undefined
        const previous = typeof id === 'string' ? members.get(id) : undefined
        if (previous === undefined || previous === member || !sameEntryValue(previous, member)) return member
        replaced = true
        return previous
    })
    return replaced ? shared : after
}

/**
 * The captured preset list, or null when there is none, sharing `previous` when it is equal and
 * otherwise each preset equal to the one in `previous` with the same ID.
 */
export function capturePresetEntries(presets: unknown, previous?: readonly botPreset[] | null): readonly botPreset[] | null {
    // Serialized alone, a hook on the list receives the empty key.
    const value = captureEntryValue('', presets)
    if (value === undefined || value === null) return null
    if (!previous || !Array.isArray(value)) return value as botPreset[]
    if (sameEntryValue(previous, value)) return previous
    return shareMembers(previous, value, 'id') as botPreset[]
}

/**
 * A root holding the values of `entries` themselves. A projection may replace or delete its fields
 * but must copy a value before editing it in place, since the values belong to the entries.
 */
export function rootDraft(entries: RootEntries): PersistentRoot {
    const root: Record<string, unknown> = {}
    for (const [key, value] of entries) defineOwnEnumerableProperty(root, key, value)
    return root as PersistentRoot
}

/** The fields a projection replaced or deleted in a draft of `source`, as mutations holding the draft's values. */
export function rootDraftMutations(source: RootEntries, draft: PersistentRoot): RootMutation[] {
    const values = draft as unknown as Record<string, unknown>
    const mutations: RootMutation[] = []
    for (const key of [...new Set([...source.keys(), ...Object.keys(values)])].sort()) {
        const present = Object.hasOwn(values, key) && values[key] !== undefined
        if (present ? source.get(key) === values[key] : !source.has(key)) continue
        mutations.push(present ? { type: 'set', key, value: values[key] } : { type: 'delete', key })
    }
    return mutations
}

export function withRootMutations(entries: RootEntries, mutations: readonly RootMutation[]): RootEntries {
    const next = new Map(entries)
    for (const mutation of mutations) {
        const value = mutation.type === 'set' ? captureEntryValue(mutation.key, mutation.value) : undefined
        if (value === undefined) next.delete(mutation.key)
        else next.set(mutation.key, value)
    }
    return reuseRootEntries(next, entries)
}

/**
 * The baseline with only the given fields advanced to their observed values, so a field that
 * changed meanwhile, in the baseline or live, keeps its own state.
 */
export function acknowledgeRootEntries(baseline: RootEntries, observed: RootEntries, keys: Iterable<string>): RootEntries {
    const next = new Map(baseline)
    for (const key of keys) {
        if (observed.has(key)) next.set(key, observed.get(key))
        else next.delete(key)
    }
    return reuseRootEntries(next, baseline)
}

/**
 * The stored `mutations` whose fields live still holds as observed before sending. A field edited
 * since keeps its live value and stays dirty against the advanced baseline.
 */
export function liveHeldRootMutations(observed: RootEntries, live: RootEntries, mutations: readonly RootMutation[]): RootMutation[] {
    return mutations.filter((mutation) => sameEntryValue(live.get(mutation.key), observed.get(mutation.key)))
}

/**
 * The baseline value of a root field that a derive changed from `before` to `after`. Records take the
 * derived fields one by one, so a record edited, added or removed since the baseline stays unsaved.
 */
export function derivedBaselineValue(key: string, baseline: unknown, before: unknown, after: unknown): unknown {
    if (!isMemberRootField(key) || !Array.isArray(baseline) || !Array.isArray(before) || !Array.isArray(after)) return after
    const identity = recordCollections.get(key) ?? 'id'
    const find = (members: Record<string, unknown>[], id: unknown) => members.find((member) => member[identity] === id)
    return (baseline as Record<string, unknown>[]).map((member) => {
        const previous = find(before, member[identity]), derived = find(after, member[identity])
        if (!previous || !derived) return member
        const next = { ...member }
        for (const field of new Set([...Object.keys(previous), ...Object.keys(derived)])) {
            if (sameEntryValue(previous[field], derived[field]) || !sameEntryValue(member[field], previous[field])) continue
            if (Object.hasOwn(derived, field)) defineOwnEnumerableProperty(next, field, derived[field])
            else delete next[field]
        }
        return next
    })
}

/** The fields whose captured values differ, in key order. */
export function changedRootKeys(before: RootEntries, after: RootEntries): string[] {
    if (before === after) return []
    return [...new Set([...before.keys(), ...after.keys()])].sort()
        .filter((key) => !sameEntryValue(before.get(key), after.get(key)))
}

export interface RootEntryChanges {
    /** The fields that differ, which a commit of these mutations acknowledges. */
    keys: string[]
    rootMutations: RootMutation[]
    unitMutations: PersistentUnitMutation[]
}

/**
 * The root and unit mutations that store `live` over the acknowledged `baseline`, or null when no
 * field differs. Both lists are empty when only an empty collection stored by member differs.
 */
export function rootEntryChanges(baseline: RootEntries, live: RootEntries): RootEntryChanges | null {
    const changed = changedRootKeys(baseline, live)
    if (changed.length === 0) return null
    const unitMutations: PersistentUnitMutation[] = []
    const units = () => unitMutations
    for (const key of changed) {
        if (!recordCollections.has(key)) continue
        const records = diffRecordCollection(key, (baseline.get(key) ?? []) as unknown[], (live.has(key) ? live.get(key) : []) as unknown[])
        units().push(...records.map((mutation) => mutation.type === 'set' ? { ...mutation, value: canonicalClone(mutation.value) } : mutation))
    }
    for (const key of changed) {
        if (key !== 'personas' && key !== 'appearancePresets' && !memberMapFields.has(key)) continue
        const isRecordByField = key === 'personas' || key === 'appearancePresets'
        const after = live.has(key) ? live.get(key) : isRecordByField ? [] : {}
        if (isRecordByField) {
            const unitKind = key === 'personas' ? 'persona' : 'appearance-preset'
            const previous = new Map(((baseline.get(key) ?? []) as { id: string }[]).map((value) => [value.id, value]))
            for (const value of after as { id: string }[]) {
                if (!previous.has(value.id)) units().push({ key: JSON.stringify(['exists', unitKind, value.id]), type: 'set', value: true })
                units().push(...diffFields([unitKind, value.id], previous.get(value.id) as object ?? {}, value, new Set(['id'])))
            }
            const next = new Set((after as { id: string }[]).map((value) => value.id))
            for (const id of previous.keys()) if (!next.has(id)) units().push({ key: JSON.stringify(['exists', unitKind, id]), type: 'delete' })
            if (!canonicalValuesEqual([...previous.keys()], [...next])) units().push({ key: JSON.stringify(['order', key]), type: 'set', value: [...next] })
        } else {
            const fields = diffFields(key === 'protectedPresetValues' ? ['preset-protected'] : [], (baseline.get(key) ?? {}) as object, after as object)
            if (key === 'explicitGlobalChatVariables') for (const value of fields) {
                const name = JSON.parse(value.key)[0]
                value.key = JSON.stringify([name.startsWith('toggle_') ? 'toggle' : 'variable', name])
            }
            units().push(...fields)
        }
    }
    const rootMutations: RootMutation[] = []
    for (const key of changed) {
        if (isMemberRootField(key)) continue
        const value = live.get(key)
        rootMutations.push(value === undefined ? { type: 'delete', key } : { type: 'set', key, value: canonicalClone(value) })
    }
    return { keys: changed, rootMutations, unitMutations }
}
