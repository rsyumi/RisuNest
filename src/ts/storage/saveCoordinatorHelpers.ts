import { isTauri } from '../platform'
import type { Database, botPreset, character } from './database.svelte'
import type { PersistentRoot, PluginStorageMutation } from './persistentDataStore'
import { defineOwnEnumerableProperty } from './ownEnumerableProperty'
import { UNOWNED_PLUGIN_OWNER } from '../plugins/pluginOwner'

interface CanonicalTracking {
    /** A leaf or container whose JSON only the serializer can produce, such as a hook or a BigInt. */
    serialize: boolean
    /** A leaf JSON encodes differently: negative zero, a nonfinite number, a symbol, undefined or a hole. */
    normalize: boolean
}

let tracking: CanonicalTracking | null = null

function trackLeaf(state: CanonicalTracking, value: unknown): void {
    switch (typeof value) {
        case 'string':
        case 'boolean':
        case 'object':
            return
        case 'number':
            if (!Number.isFinite(value) || Object.is(value, -0)) state.normalize = true
            return
        case 'symbol':
            state.normalize = true
            return
        case 'undefined':
            if (value === undefined) state.normalize = true
            else state.serialize = true
            return
        default:
            state.serialize = true
    }
}

function canonicalize(value: unknown): unknown {
    if (Array.isArray(value)) {
        let visited = 0
        const result = value.map((entry) => {
            visited++
            return canonicalize(entry)
        })
        if (tracking) {
            if (!Array.isArray(result) || Object.getPrototypeOf(result) !== Array.prototype) {
                tracking.serialize = true
            } else if (visited !== result.length) tracking.normalize = true
        }
        return result
    }
    if (value && typeof value === 'object') {
        const result: Record<string, unknown> = {}
        for (const key of Object.keys(value).sort()) {
            const entry = (value as Record<string, unknown>)[key]
            if (entry !== undefined) {
                defineOwnEnumerableProperty(result, key, canonicalize(entry))
            }
        }
        return result
    }
    if (tracking) trackLeaf(tracking, value)
    return value
}

/**
 * Runs `canonicalize`, the only reader of the input, once and reports whether
 * its result can stand for the JSON round trip without the serializer.
 */
function trackCanonical(read: () => unknown): CanonicalTracking & { tree: unknown } {
    const outer = tracking
    // An inherited hook would run on every copied container.
    const state: CanonicalTracking = { serialize: 'toJSON' in Array.prototype, normalize: false }
    tracking = state
    try {
        const tree = read()
        return { tree, serialize: state.serialize, normalize: state.normalize }
    } finally {
        tracking = outer
    }
}

/** Rewrites a canonical tree in place to what parsing its JSON returns. */
function normalizeCanonical(value: unknown): unknown {
    if (typeof value === 'number') return Number.isFinite(value) ? value || 0 : null
    if (value === null || typeof value !== 'object') return value
    if (Array.isArray(value)) {
        for (let index = 0; index < value.length; index++) {
            const entry = value[index]
            const next = entry === undefined || typeof entry === 'symbol' ? null : normalizeCanonical(entry)
            if (!Object.is(next, entry)) value[index] = next
        }
        return value
    }
    const record = value as Record<string, unknown>
    for (const key of Object.keys(record)) {
        const entry = record[key]
        if (typeof entry === 'symbol') {
            delete record[key]
            continue
        }
        const next = normalizeCanonical(entry)
        if (!Object.is(next, entry)) record[key] = next
    }
    return record
}

function serializeCanonical(canonical: unknown): string {
    const serialized = JSON.stringify(canonical)
    if (serialized === undefined) {
        throw new TypeError('Canonical JSON value is not serializable')
    }
    return serialized
}

export function canonicalJson(value: unknown): string {
    return serializeCanonical(canonicalize(value))
}

/** Equals parsing `canonicalJson(value)`, sharing strings with the input and copying every container. */
export function canonicalClone<T>(value: T): T {
    const { tree, serialize, normalize } = trackCanonical(() => canonicalize(value))
    if (serialize || tree === undefined || typeof tree === 'symbol') {
        return JSON.parse(serializeCanonical(tree)) as T
    }
    return (normalize ? normalizeCanonical(tree) : tree) as T
}

/** Text of the `{ value }` wrapper, for an input the serializer must encode. */
class CanonicalMemberText {
    constructor(readonly json: string) {}
}

const omittedMember = Symbol('omitted member')

function canonicalMemberJson(tree: unknown): string {
    const wrapper: Record<string, unknown> = {}
    if (tree !== undefined) defineOwnEnumerableProperty(wrapper, 'value', tree)
    return serializeCanonical(wrapper)
}

function canonicalMember(value: unknown): unknown {
    const { tree, serialize, normalize } = trackCanonical(() => canonicalize(value))
    // Encode now so the hooks of this side run before the other side is read.
    if (serialize) return new CanonicalMemberText(canonicalMemberJson(tree))
    if (tree === undefined || typeof tree === 'symbol') return omittedMember
    return normalize ? normalizeCanonical(tree) : tree
}

function canonicalMemberText(member: unknown): string {
    if (member instanceof CanonicalMemberText) return member.json
    return canonicalMemberJson(member === omittedMember ? undefined : member)
}

function equalCanonicalCopies(left: unknown, right: unknown): boolean {
    if (left === right) return true
    if (!left || !right || typeof left !== 'object' || typeof right !== 'object') return false
    if (Array.isArray(left)) {
        if (!Array.isArray(right) || left.length !== right.length) return false
        for (let index = 0; index < left.length; index++) {
            if (!equalCanonicalCopies(left[index], right[index])) return false
        }
        return true
    }
    if (Array.isArray(right)) return false
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    for (let index = 0; index < leftKeys.length; index++) {
        const key = leftKeys[index]
        if (key !== rightKeys[index] || !equalCanonicalCopies(
            (left as Record<string, unknown>)[key],
            (right as Record<string, unknown>)[key],
        )) return false
    }
    return true
}

function sameCanonicalMembers(left: unknown, right: unknown): boolean {
    if (left instanceof CanonicalMemberText || right instanceof CanonicalMemberText) {
        return canonicalMemberText(left) === canonicalMemberText(right)
    }
    return equalCanonicalCopies(left, right)
}

/** `canonicalJson({ value: left }) === canonicalJson({ value: right })` without building either text. */
export function canonicalValuesEqual(left: unknown, right: unknown): boolean {
    return sameCanonicalMembers(canonicalMember(left), canonicalMember(right))
}

export function requiresWholeObjectCapture(value: object, omit: ReadonlySet<string> = new Set()): boolean {
    return Object.keys(value).some((key) => {
        if (omit.has(key)) return false
        const descriptor = Object.getOwnPropertyDescriptor(value, key)
        return Boolean(descriptor?.get) || (key === 'toJSON' && typeof descriptor?.value === 'function')
    })
}

/** Keeps the top-level key order and canonicalizes each value. */
function canonicalPluginStorage(storage: Database['pluginCustomStorage']): Database['pluginCustomStorage'] {
    const normalized: Database['pluginCustomStorage'] = {}
    for (const key of Object.keys(storage)) {
        const value = storage[key]
        if (value !== undefined) {
            defineOwnEnumerableProperty(normalized, key, canonicalize(value))
        }
    }
    return normalized
}

export function pluginStorageJson(storage: Database['pluginCustomStorage']): string {
    return JSON.stringify(canonicalPluginStorage(storage))
}

export interface PluginStorageCapture {
    /** Owned encoded entries, or null when callable hooks require whole-object JSON. */
    readonly entries: readonly (readonly [key: string, json: string])[] | null
    readonly encodedStrings?: readonly (readonly [key: string, value: string, json: string])[]
    readonly json: string
}

interface PluginStorageEncodedEntry {
    readonly key: string
    readonly primitive: unknown
    readonly reusable: boolean
    readonly keyJson: string
    readonly json: string | undefined
}

function containsCallable(value: unknown): boolean {
    if (typeof value === 'function') return true
    if (!value || typeof value !== 'object') return false
    return Object.keys(value).some((key) =>
        containsCallable((value as Record<string, unknown>)[key]),
    )
}

/**
 * Reuse encoded immutable entries without assuming that plugin objects are
 * reactive. Mutable values and getters are inspected on every capture.
 */
export class PluginStorageCaptureCache {
    private entries = new Map<string, PluginStorageEncodedEntry>()
    private encoded: readonly PluginStorageEncodedEntry[] | undefined
    private latest: PluginStorageCapture | undefined

    clear(): void {
        this.entries = new Map()
        this.encoded = undefined
        this.latest = undefined
    }

    capture(storage: Database['pluginCustomStorage']): PluginStorageCapture {
        const normalized: Record<string, unknown> = {}
        const primitives = new Map<string, unknown>()
        let hasCallable = false
        // Match pluginStorageJson's read/normalization order before serialization.
        for (const key of Object.keys(storage)) {
            const value = storage[key]
            if (value === undefined) continue
            const reusable =
                value === null || (typeof value !== 'object' && typeof value !== 'function')
            if (reusable) primitives.set(key, value)
            const canonical = reusable ? value : canonicalize(value)
            if (!reusable && containsCallable(canonical)) hasCallable = true
            defineOwnEnumerableProperty(normalized, key, canonical)
        }

        // Callable toJSON hooks can depend on their key, parent or sibling state.
        // Preserve full-object JSON semantics for these non-data values.
        if (hasCallable) {
            const json = JSON.stringify(normalized)
            this.entries = new Map()
            this.encoded = undefined
            if (this.latest?.entries === null && this.latest.json === json) return this.latest
            this.latest = this.snapshot(() => json, null)
            return this.latest
        }

        const nextEntries = new Map<string, PluginStorageEncodedEntry>()
        const encoded: PluginStorageEncodedEntry[] = []
        for (const key of Object.keys(normalized)) {
            const previous = this.entries.get(key)
            const reusable = primitives.has(key)
            const primitive = primitives.get(key)
            const entry =
                reusable && previous?.reusable && Object.is(previous.primitive, primitive)
                    ? previous
                    : {
                          key,
                          primitive,
                          reusable,
                          keyJson: previous?.keyJson ?? JSON.stringify(key),
                          json: JSON.stringify(normalized[key]),
                      }
            nextEntries.set(key, entry)
            if (entry.json !== undefined) encoded.push(entry)
        }
        const unchanged =
            this.latest !== undefined &&
            encoded.length === this.encoded?.length &&
            encoded.every(
                (entry, index) =>
                    entry.keyJson === this.encoded![index].keyJson &&
                    entry.json === this.encoded![index].json,
            )
        this.entries = nextEntries
        this.encoded = encoded
        if (unchanged) return this.latest!

        const bytes = encoded.map(({ keyJson, json }) => [keyJson, json] as const)
        const entries = Object.freeze(
            encoded.map(({ key, json }) => Object.freeze([key, json!] as const)),
        )
        this.latest = this.snapshot(
            () => `{${bytes.map(([keyJson, json]) => `${keyJson}:${json}`).join(',')}}`,
            entries,
            Object.freeze(
                encoded.flatMap(({ key, primitive, reusable, json }) =>
                    reusable && typeof primitive === 'string' && json !== undefined
                        ? [Object.freeze([key, primitive, json] as const)]
                        : [],
                ),
            ),
        )
        return this.latest
    }

    private snapshot(
        encode: () => string,
        entries: PluginStorageCapture['entries'],
        encodedStrings?: PluginStorageCapture['encodedStrings'],
    ): PluginStorageCapture {
        let json: string | undefined
        const read = () => (json ??= encode())
        return Object.freeze({
            entries,
            encodedStrings,
            get json() {
                return read()
            },
        })
    }
}

/** Equals parsing `pluginStorageJson(storage)`, sharing strings with the input. */
function pluginStorageClone(
    storage: Database['pluginCustomStorage'],
): Database['pluginCustomStorage'] {
    const { tree, serialize, normalize } = trackCanonical(() => canonicalPluginStorage(storage))
    if (serialize) return JSON.parse(JSON.stringify(tree)) as Database['pluginCustomStorage']
    return (normalize ? normalizeCanonical(tree) : tree) as Database['pluginCustomStorage']
}

export function canonicalDatabaseClone(database: Database): Database {
    const includesPluginStorage = Object.prototype.hasOwnProperty.call(
        database,
        'pluginCustomStorage',
    )
    const orderedPluginStorage = includesPluginStorage
        ? pluginStorageClone(database.pluginCustomStorage ?? {})
        : null
    const cloned = canonicalClone(database)
    if (orderedPluginStorage !== null) cloned.pluginCustomStorage = orderedPluginStorage
    return cloned
}

function isPluginStorageArrayIndex(key: string): boolean {
    if (!/^(0|[1-9]\d*)$/.test(key)) return false
    const value = Number(key)
    return Number.isSafeInteger(value) && value >= 0 && value < 4_294_967_295
}

export function rebaseRootMutation(
    base: PersistentRoot,
    mutated: PersistentRoot,
    live: PersistentRoot,
): PersistentRoot {
    const rebased = canonicalClone(live) as PersistentRoot & Record<string, unknown>
    const baseRecord = base as PersistentRoot & Record<string, unknown>
    const mutatedRecord = mutated as PersistentRoot & Record<string, unknown>
    for (const key of new Set([...Object.keys(baseRecord), ...Object.keys(mutatedRecord)])) {
        if (canonicalValuesEqual(baseRecord[key], mutatedRecord[key])) continue
        if (!Object.hasOwn(mutatedRecord, key) || mutatedRecord[key] === undefined) {
            delete rebased[key]
        } else {
            rebased[key] = canonicalClone(mutatedRecord[key])
        }
    }
    return rebased
}

/** Captures keep unchanged messages as the same object, so identity settles most comparisons. */
function messagesEqual(left: unknown, right: unknown): boolean {
    return left === right || canonicalValuesEqual(left, right)
}

export function messageReplaceRange<T>(
    baseline: readonly T[],
    current: readonly T[],
): { start: number; deleteCount: number; messages: T[] } {
    let start = 0
    const sharedLength = Math.min(baseline.length, current.length)
    while (start < sharedLength && messagesEqual(baseline[start], current[start])) {
        start++
    }

    let baselineEnd = baseline.length
    let currentEnd = current.length
    while (
        baselineEnd > start &&
        currentEnd > start &&
        messagesEqual(baseline[baselineEnd - 1], current[currentEnd - 1])
    ) {
        baselineEnd--
        currentEnd--
    }

    return {
        start,
        deleteCount: baselineEnd - start,
        messages: current.slice(start, currentEnd),
    }
}

function stableArrayEntryId(value: unknown): string | null {
    if (!value || typeof value !== 'object') return null
    const record = value as Record<string, unknown>
    if (typeof record.id === 'string' && record.id) return `id:${record.id}`
    if (typeof record.chaId === 'string' && record.chaId) return `chaId:${record.chaId}`
    return null
}

function stableArrayEntries(values: readonly unknown[]): Map<string, unknown> | null {
    const entries = new Map<string, unknown>()
    for (const value of values) {
        const id = stableArrayEntryId(value)
        if (!id || entries.has(id)) return null
        entries.set(id, value)
    }
    return entries
}

function namedArrayEntries(values: readonly unknown[]): Map<string, unknown> | null {
    const entries = new Map<string, unknown>()
    for (const value of values) {
        if (!value || typeof value !== 'object') return null
        const name = (value as Record<string, unknown>).name
        if (typeof name !== 'string' || !name || entries.has(name)) return null
        entries.set(name, value)
    }
    return entries
}

function sameIdSet(left: readonly string[], right: readonly string[]): boolean {
    return left.length === right.length && left.every((id) => right.includes(id))
}

function alignNamedEntriesByBasePosition(
    baseIds: readonly string[],
    values: readonly unknown[],
    entries: Map<string, unknown>,
): Map<string, unknown> | null {
    if (baseIds.length !== values.length) return null
    const valueIds = [...entries.keys()]
    const aligned = new Map<string, unknown>()
    let renamedCount = 0
    for (let index = 0; index < baseIds.length; index++) {
        const valueId = valueIds[index]
        if (valueId !== baseIds[index]) {
            if (baseIds.includes(valueId) || ++renamedCount > 1) return null
        }
        aligned.set(baseIds[index], values[index])
    }
    return aligned
}

function rebaseIdentifiedArray(
    baseEntries: Map<string, unknown>,
    liveEntries: Map<string, unknown>,
    candidateEntries: Map<string, unknown>,
): unknown[] {
    const baseIds = [...baseEntries.keys()]
    const liveIds = [...liveEntries.keys()]
    const candidateIds = [...candidateEntries.keys()]
    const liveStructureChanged = !canonicalValuesEqual(baseIds, liveIds)
    const resultIds = liveStructureChanged
        ? [
            ...liveIds.filter((id) =>
                candidateEntries.has(id) || !baseEntries.has(id)),
            ...candidateIds.filter((id) =>
                !baseEntries.has(id) && !liveEntries.has(id)),
        ]
        : candidateIds
    return resultIds.map((id) => {
        const candidateValue = candidateEntries.get(id)
        const liveValue = liveEntries.get(id)
        const baseValue = baseEntries.get(id)
        if (candidateValue === undefined) return canonicalClone(liveValue)
        if (liveValue === undefined || baseValue === undefined) {
            return canonicalClone(candidateValue)
        }
        return rebaseConcurrentLiveDelta(baseValue, liveValue, candidateValue)
    })
}

/** An array entry as `canonicalJson` reads it, which refuses an entry it cannot encode on its own. */
function canonicalArrayEntry(value: unknown): unknown {
    const member = canonicalMember(value)
    if (member === omittedMember || (member instanceof CanonicalMemberText && member.json === '{}')) {
        throw new TypeError('Canonical JSON value is not serializable')
    }
    return member
}

/** Groups equal canonical entries: a primitive by itself, a container by a hash that full comparison confirms. */
function canonicalEntryBucket(entry: unknown): unknown {
    if (entry === null || typeof entry !== 'object') return entry
    let hash = 2166136261
    const mix = (text: string) => {
        for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
    }
    const visit = (value: unknown): void => {
        if (value instanceof CanonicalMemberText) mix(value.json)
        else if (Array.isArray(value)) {
            mix('[')
            for (const item of value) visit(item)
            mix(']')
        } else if (value !== null && typeof value === 'object') {
            mix('{')
            for (const key of Object.keys(value)) {
                mix(key)
                visit((value as Record<string, unknown>)[key])
            }
            mix('}')
        } else {
            mix(typeof value)
            mix(String(value))
        }
    }
    visit(entry)
    return hash
}

function exactArrayPermutation(
    base: readonly unknown[],
    values: readonly unknown[],
): number[] | null {
    if (base.length !== values.length) return null
    const baseEntries = base.map(canonicalArrayEntry)
    const buckets = new Map<unknown, number[]>()
    for (let index = 0; index < baseEntries.length; index++) {
        const entry = baseEntries[index]
        const key = canonicalEntryBucket(entry)
        const bucket = buckets.get(key)
        if (!bucket) buckets.set(key, [index])
        else if (bucket.some((other) => sameCanonicalMembers(baseEntries[other], entry))) return null
        else bucket.push(index)
    }
    const used = new Set<number>()
    const permutation: number[] = []
    for (const value of values) {
        const entry = canonicalArrayEntry(value)
        const index = buckets.get(canonicalEntryBucket(entry))?.find((candidate) => sameCanonicalMembers(baseEntries[candidate], entry))
        if (index === undefined || used.has(index)) return null
        used.add(index)
        permutation.push(index)
    }
    return permutation
}

function permutationChanged(permutation: readonly number[] | null): permutation is number[] {
    return permutation !== null && permutation.some((value, index) => value !== index)
}

export function rebaseConcurrentLiveDelta<T>(base: T, live: T, candidate: T): T {
    if (canonicalValuesEqual(live, base)) return canonicalClone(candidate)
    if (canonicalValuesEqual(candidate, base)) return canonicalClone(live)
    if (Array.isArray(base) && Array.isArray(live) && Array.isArray(candidate)) {
        const baseEntries = stableArrayEntries(base)
        const liveEntries = stableArrayEntries(live)
        const candidateEntries = stableArrayEntries(candidate)
        if (baseEntries && liveEntries && candidateEntries) {
            return rebaseIdentifiedArray(
                baseEntries,
                liveEntries,
                candidateEntries,
            ) as T
        }
        const baseNamedEntries = namedArrayEntries(base)
        const liveNamedEntries = namedArrayEntries(live)
        const candidateNamedEntries = namedArrayEntries(candidate)
        if (baseNamedEntries && liveNamedEntries && candidateNamedEntries) {
            const baseIds = [...baseNamedEntries.keys()]
            let alignedLiveEntries = liveNamedEntries
            let alignedCandidateEntries = candidateNamedEntries
            let liveMembershipChanged = !sameIdSet(baseIds, [...liveNamedEntries.keys()])
            let candidateMembershipChanged = !sameIdSet(
                baseIds,
                [...candidateNamedEntries.keys()],
            )
            if (liveMembershipChanged && live.length === base.length) {
                const aligned = alignNamedEntriesByBasePosition(
                    baseIds,
                    live,
                    liveNamedEntries,
                )
                if (!aligned) throw new Error('Cannot safely identify renamed live array entries')
                alignedLiveEntries = aligned
                liveMembershipChanged = false
            }
            if (candidateMembershipChanged && candidate.length === base.length) {
                const aligned = alignNamedEntriesByBasePosition(
                    baseIds,
                    candidate,
                    candidateNamedEntries,
                )
                if (!aligned) {
                    throw new Error('Cannot safely identify renamed candidate array entries')
                }
                alignedCandidateEntries = aligned
                candidateMembershipChanged = false
            }
            if (
                (liveMembershipChanged && candidateMembershipChanged)
            ) {
                throw new Error('Cannot safely rebase concurrent named array changes')
            }
            return rebaseIdentifiedArray(
                baseNamedEntries,
                alignedLiveEntries,
                alignedCandidateEntries,
            ) as T
        }
        if (base.length === live.length && base.length === candidate.length) {
            const livePermutation = exactArrayPermutation(base, live)
            const candidatePermutation = exactArrayPermutation(base, candidate)
            const liveReordered = permutationChanged(livePermutation)
            const candidateReordered = permutationChanged(candidatePermutation)
            if (liveReordered || candidateReordered) {
                const resultOrder = liveReordered ? livePermutation : candidatePermutation!
                return resultOrder.map((baseIndex) => {
                    const liveIndex = liveReordered
                        ? livePermutation.indexOf(baseIndex)
                        : baseIndex
                    const candidateIndex = candidateReordered
                        ? candidatePermutation.indexOf(baseIndex)
                        : baseIndex
                    return rebaseConcurrentLiveDelta(
                        base[baseIndex],
                        live[liveIndex],
                        candidate[candidateIndex],
                    )
                }) as T
            }
            if (base.every((entry, index) =>
                canonicalValuesEqual(entry, live[index]) ||
                canonicalValuesEqual(entry, candidate[index]))) {
                return base.map((entry, index) => rebaseConcurrentLiveDelta(
                    entry,
                    live[index],
                    candidate[index],
                )) as T
            }
            throw new Error('Cannot safely rebase ambiguous positional array changes')
        }
        throw new Error('Cannot safely rebase concurrent structural array changes')
    }
    if (
        base && typeof base === 'object' &&
        live && typeof live === 'object' &&
        candidate && typeof candidate === 'object'
    ) {
        const baseRecord = base as Record<string, unknown>
        const liveRecord = live as Record<string, unknown>
        const candidateRecord = canonicalClone(candidate) as Record<string, unknown>
        for (const key of new Set([...Object.keys(baseRecord), ...Object.keys(liveRecord)])) {
            const baseHasKey = Object.hasOwn(baseRecord, key)
            const liveHasKey = Object.hasOwn(liveRecord, key)
            if (baseHasKey && !liveHasKey) {
                delete candidateRecord[key]
                continue
            }
            if (!liveHasKey) continue
            if (!baseHasKey) {
                defineOwnEnumerableProperty(
                    candidateRecord,
                    key,
                    canonicalClone(liveRecord[key]),
                )
                continue
            }
            if (!canonicalValuesEqual(baseRecord[key], liveRecord[key])) {
                defineOwnEnumerableProperty(
                    candidateRecord,
                    key,
                    Object.hasOwn(candidateRecord, key)
                        ? rebaseConcurrentLiveDelta(
                              baseRecord[key],
                              liveRecord[key],
                              candidateRecord[key],
                          )
                        : canonicalClone(liveRecord[key]),
                )
            }
        }
        return candidateRecord as T
    }
    return canonicalClone(live)
}

export function splitDatabase(database: Database): {
    root: PersistentRoot
    characters: Array<character>
    presets: botPreset[]
    pluginStorage: Database['pluginCustomStorage']
} {
    const {
        characters,
        botPresets,
        pluginCustomStorage,
        pluginStorageMeta: _pluginStorageMeta,
        ...root
    } = database
    if (isTauri) delete root.account
    return {
        root,
        characters,
        presets: botPresets ?? [],
        pluginStorage: pluginCustomStorage ?? {},
    }
}

/**
 * The flat compatibility projection cannot express ownership, so a change that
 * reaches the store through it is attributed by the resolver. A key the resolver
 * cannot place lands on the sentinel owner, where the plugin data screen shows
 * it rather than handing it to a plugin that did not write it.
 */
export type PluginStorageOwnerResolver = (key: string) => string

const resolveUnowned: PluginStorageOwnerResolver = () => UNOWNED_PLUGIN_OWNER

export function diffPluginStorage(
    previous: Database['pluginCustomStorage'] | null,
    current: Database['pluginCustomStorage'],
    ownerOf: PluginStorageOwnerResolver = resolveUnowned,
): PluginStorageMutation[] {
    const before = previous ? pluginStorageClone(previous) : {}
    return diffPluginStorageKeys(
        Object.keys(before),
        Object.keys(current),
        (key) => canonicalValuesEqual(before[key], current[key]),
        (key) => current[key],
        ownerOf,
    )
}

function diffPluginStorageKeys(
    previousKeys: readonly string[],
    currentKeys: readonly string[],
    unchanged: (key: string) => boolean,
    valueOf: (key: string) => unknown,
    ownerOf: PluginStorageOwnerResolver,
): PluginStorageMutation[] {
    const previous = new Set(previousKeys)
    const current = new Set(currentKeys)
    const mutations: PluginStorageMutation[] = []
    for (const key of previousKeys) {
        if (!current.has(key))
            mutations.push({ type: 'delete', owner: ownerOf(key), key })
    }
    const previousStringKeys = previousKeys.filter((key) =>
        !isPluginStorageArrayIndex(key) && current.has(key),
    )
    const currentStringKeys = currentKeys.filter((key) => !isPluginStorageArrayIndex(key))
    let previousPosition = 0
    let stablePrefixLength = 0
    for (const key of currentStringKeys) {
        if (!previous.has(key)) break
        const position = previousStringKeys.indexOf(key, previousPosition)
        if (position < 0) break
        previousPosition = position + 1
        stablePrefixLength++
    }
    const movedKeys = new Set(
        currentStringKeys
            .slice(stablePrefixLength)
            .filter((key) => previous.has(key)),
    )
    for (const key of previousKeys) {
        if (movedKeys.has(key)) mutations.push({ type: 'delete', owner: ownerOf(key), key })
    }
    for (const key of currentKeys) {
        if (movedKeys.has(key) || !previous.has(key) || !unchanged(key)) {
            mutations.push({ type: 'set', owner: ownerOf(key), key, value: valueOf(key) })
        }
    }
    return mutations
}

/** The captured entries, splitting the whole-object JSON that callable hooks require. */
function pluginStorageEntries(capture: PluginStorageCapture): NonNullable<PluginStorageCapture['entries']> {
    if (capture.entries !== null) return capture.entries
    const storage = JSON.parse(capture.json) as Record<string, unknown>
    return Object.keys(storage).map((key) => [key, JSON.stringify(storage[key])] as const)
}

/** Whether two captures hold the same keys in the same order with the same values. */
export function samePluginStorageCapture(
    left: PluginStorageCapture | null,
    right: PluginStorageCapture | null,
): boolean {
    if (left === right) return true
    if (left === null || right === null) return false
    const leftEntries = pluginStorageEntries(left)
    const rightEntries = pluginStorageEntries(right)
    return leftEntries.length === rightEntries.length && leftEntries.every(([key, json], index) =>
        key === rightEntries[index][0] && json === rightEntries[index][1])
}

export function applyPluginStorageMutations(
    storage: Database['pluginCustomStorage'],
    mutations: readonly PluginStorageMutation[],
    ownerOf?: PluginStorageOwnerResolver,
): Database['pluginCustomStorage'] {
    const next = pluginStorageClone(storage)
    applyPluginStorageMutationsInPlace(next, mutations, ownerOf)
    return next
}

/** Canonical JSON per key, updated by key without rebuilding a large baseline. */
export class PluginStorageBaseline {
    private readonly entries = new Map<string, string>()

    constructor(source?: PluginStorageCapture) {
        if (source) for (const [key, json] of pluginStorageEntries(source)) this.entries.set(key, json)
    }

    apply(
        mutations: readonly PluginStorageMutation[],
        ownerOf?: PluginStorageOwnerResolver,
    ): void {
        for (const mutation of mutations) {
            if (mutation.type === 'clear') {
                if (!ownerOf) this.entries.clear()
                else {
                    for (const key of [...this.entries.keys()]) {
                        if (ownerOf(key) === mutation.owner) this.entries.delete(key)
                    }
                }
            }
            else if (mutation.type === 'delete') this.entries.delete(mutation.key)
            else if (mutation.value === undefined) this.entries.delete(mutation.key)
            else this.entries.set(mutation.key, canonicalJson(mutation.value))
        }
    }

    matches(capture: PluginStorageCapture): boolean {
        const entries = pluginStorageEntries(capture)
        const keys = this.keys()
        if (keys.length !== entries.length) return false
        for (let index = 0; index < keys.length; index++) {
            const [key, json] = entries[index]
            if (keys[index] !== key || this.entries.get(key) !== json) return false
        }
        // Share the owned strings after equality is established. Future captures
        // of large immutable entries then compare the same string references.
        for (const [key, json] of entries) this.entries.set(key, json)
        return true
    }

    /** The mutations from this baseline to the capture, decoding only the values they set. */
    diff(capture: PluginStorageCapture): PluginStorageMutation[] {
        const current = new Map(pluginStorageEntries(capture))
        return diffPluginStorageKeys(
            this.keys(),
            [...current.keys()],
            (key) => this.entries.get(key) === current.get(key),
            (key) => JSON.parse(current.get(key)!),
            resolveUnowned,
        )
    }

    private keys(): string[] {
        // Object.keys supplies JavaScript's integer-key ordering after insertions.
        return Object.keys(Object.fromEntries(this.entries))
    }
}

/** Svelte's original property order cannot be changed by delete/reinsert. */
export function orderPluginStorageKeys<T extends Record<string, unknown>>(
    storage: T,
    keys: readonly string[],
): T {
    const current = Object.keys(storage)
    if (
        current.length === keys.length &&
        current.every((key, index) => key === keys[index])
    )
        return storage
    const ordered = {} as T
    for (const key of keys) {
        if (Object.hasOwn(storage, key))
            defineOwnEnumerableProperty(ordered, key, storage[key])
    }
    return ordered
}

/** Applies detached values without cloning unrelated keys in a resident store. */
export function applyPluginStorageMutationsInPlace(
    next: Database['pluginCustomStorage'],
    mutations: readonly PluginStorageMutation[],
    ownerOf?: PluginStorageOwnerResolver,
): void {
    for (const mutation of mutations) {
        if (mutation.type === 'clear') {
            for (const key of Object.keys(next)) {
                if (ownerOf && ownerOf(key) !== mutation.owner) continue
                delete next[key]
            }
        } else if (mutation.type === 'delete') {
            delete next[mutation.key]
        } else if (mutation.value === undefined) {
            delete next[mutation.key]
        } else {
            const value = canonicalClone(mutation.value)
            // Assignment subscribes new keys and wraps nested values in Svelte.
            // Shadow inherited names first to avoid the __proto__ setter.
            if (!Object.hasOwn(next, mutation.key) && mutation.key in next) {
                defineOwnEnumerableProperty(next, mutation.key, value)
            }
            next[mutation.key] = value
        }
    }
}

export function rebaseConcurrentPluginStorage(
    base: Database['pluginCustomStorage'],
    live: Database['pluginCustomStorage'],
    candidate: Database['pluginCustomStorage'],
): Database['pluginCustomStorage'] {
    const rebased = rebaseConcurrentLiveDelta(base, live, candidate)
    const ordered = applyPluginStorageMutations(
        candidate,
        diffPluginStorage(base, live),
    )
    const result: Database['pluginCustomStorage'] = {}
    for (const key of Object.keys(ordered)) {
        if (Object.hasOwn(rebased, key)) {
            defineOwnEnumerableProperty(result, key, rebased[key])
        }
    }
    for (const key of Object.keys(rebased)) {
        if (!Object.hasOwn(result, key)) {
            defineOwnEnumerableProperty(result, key, rebased[key])
        }
    }
    return result
}
