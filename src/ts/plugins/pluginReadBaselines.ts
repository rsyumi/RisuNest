export type PluginReadKind = 'database' | 'character' | 'conversation' | 'preset'

export interface PluginReadProvenance {
    path: Array<string | number>
    token: string
}

export type PluginSnapshotChunk =
    | { type: 'provenance'; entries: PluginReadProvenance[] }
    | { type: 'set'; key: string; value: unknown }
    | { type: 'arrayStart'; key: string }
    | { type: 'arrayPush'; key: string; value: unknown }
    | { type: 'recordStart'; key: string }
    | { type: 'recordSet'; key: string; entryKey: string; value: unknown }
    | { type: 'characterStart'; key: 'characters'; value: unknown }
    | { type: 'conversationStart'; key: 'characters'; value: unknown }
    | { type: 'message'; key: 'characters'; value: unknown }

interface DigestCost { bytes: number }

function accountValue(value: unknown, cost?: DigestCost): void {
    if (cost) cost.bytes += typeof value === 'string' ? 16 + value.length * 2 : 16
}

const provenance = new WeakMap<object, string>()

/** The token of the read or save that this object came from. */
export const getPluginReadToken = (value: unknown): string | undefined =>
    value && typeof value === 'object' ? provenance.get(value) : undefined

export function attachPluginReadProvenance(value: unknown, entries: readonly PluginReadProvenance[]): void {
    for (const entry of entries) {
        let object: any = value
        for (const key of entry.path) object = object?.[key]
        if (object && typeof object === 'object') provenance.set(object, entry.token)
    }
}

export function collectPluginReadProvenance(value: unknown): PluginReadProvenance[] {
    const entries: PluginReadProvenance[] = []
    const seen = new WeakSet<object>()
    const visit = (object: unknown, path: Array<string | number>) => {
        if (!object || typeof object !== 'object' || seen.has(object)) return
        seen.add(object)
        const token = provenance.get(object)
        if (token) entries.push({ path, token })
        // Typed array elements are never objects, so enumerating them only costs time and memory.
        if (ArrayBuffer.isView(object)) return
        for (const [key, child] of Object.entries(object)) {
            visit(child, [...path, Array.isArray(object) ? Number(key) : key])
        }
    }
    visit(value, [])
    return entries
}

function canonical(value: unknown): string {
    if (value === undefined) return 'undefined'
    if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
    if (value && typeof value === 'object') {
        return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as any)[key])).join(',') + '}'
    }
    return JSON.stringify(value)
}

export interface PluginFieldIntent {
    path: Array<string | number>
    type: 'set' | 'delete'
    value?: unknown
}

// Record arrays merge by identity; other arrays remain a single field intent.
function recordIdentityOf(field: string | number | undefined): string | undefined {
    if (field === 'characters') return 'chaId'
    if (field === 'plugins') return 'name'
    if (['chats', 'botPresets', 'personas', 'modules', 'loadouts', 'customModels'].includes(String(field))) return 'id'
    return undefined
}

function recordIdentity(path: readonly (string | number)[]): string | undefined {
    return recordIdentityOf(path.at(-1))
}

const wholeRecordFields = ['plugins', 'modules', 'loadouts', 'customModels']
const databaseRootObjects = ['pluginCustomStorage', 'globalChatVariables']

// Baselines keep a 53-bit digest in place of content. Two values share a digest
// exactly when `canonical` renders them alike, barring a hash collision.
let lane1 = 0
let lane2 = 0

function begin(tag: number): void {
    lane1 = 0xdeadbeef ^ tag
    lane2 = 0x41c6ce57 ^ tag
}

function mix(word: number): void {
    lane1 = Math.imul(lane1 ^ word, 2654435761)
    lane2 = Math.imul(lane2 ^ word, 1597334677)
}

function mixText(text: string): void {
    mix(text.length)
    for (let index = 0; index < text.length; index++) mix(text.charCodeAt(index))
}

function mixDigest(digest: number): void {
    mix(digest >>> 0)
    mix(Math.floor(digest / 4294967296))
}

function end(): number {
    let first = Math.imul(lane1 ^ (lane1 >>> 16), 2246822507)
    first ^= Math.imul(lane2 ^ (lane2 >>> 13), 3266489909)
    let second = Math.imul(lane2 ^ (lane2 >>> 16), 2246822507)
    second ^= Math.imul(first ^ (first >>> 13), 3266489909)
    return 4294967296 * (2097151 & second) + (first >>> 0)
}

const STRING = 1
const PRIMITIVE = 2
const OBJECT = 3
const ARRAY = 4

// Children are digested before their parent begins, so the shared lanes never interleave.
function objectDigest(keys: readonly string[], digests: ArrayLike<number>): number {
    const order = keys.map((_, index) => index).sort((a, b) => keys[a] < keys[b] ? -1 : keys[a] > keys[b] ? 1 : 0)
    begin(OBJECT)
    mix(keys.length)
    for (const index of order) {
        mixText(keys[index])
        mixDigest(digests[index])
    }
    return end()
}

function arrayDigest(digests: ArrayLike<number>): number {
    begin(ARRAY)
    mix(digests.length)
    for (let index = 0; index < digests.length; index++) mixDigest(digests[index])
    return end()
}

function digestValue(value: unknown, memo?: WeakMap<object, number>, cost?: DigestCost): number {
    accountValue(value, cost)
    if (typeof value === 'string') {
        begin(STRING)
        mixText(value)
        return end()
    }
    if (!value || typeof value !== 'object') {
        begin(PRIMITIVE)
        mixText((value === undefined ? undefined : JSON.stringify(value)) ?? 'undefined')
        return end()
    }
    const known = memo?.get(value)
    if (known !== undefined) return known
    let digest: number
    if (Array.isArray(value)) {
        const digests = new Float64Array(value.length)
        for (let index = 0; index < value.length; index++) digests[index] = digestValue(value[index], memo, cost)
        digest = arrayDigest(digests)
    } else {
        const keys = Object.keys(value)
        const digests = new Float64Array(keys.length)
        for (let index = 0; index < keys.length; index++) {
            accountValue(keys[index], cost)
            digests[index] = digestValue((value as Record<string, unknown>)[keys[index]], memo, cost)
        }
        digest = objectDigest(keys, digests)
    }
    memo?.set(value, digest)
    return digest
}

// A node keeps what the diff walks: field names, record identities, and the
// nodes of the fields it descends into. Everything else is a digest.
class ValueNode {
    constructor(readonly digest: number, readonly identity?: unknown) {}
}

export const pluginMessageDigest = (value: unknown): number => digestValue(value)
export const pluginMessageIdDigest = (id?: string): number => typeof id === 'string' && id.length > 0 ? digestValue(id) : -1

export interface PluginMessageFingerprints {
    positionKeys?: Map<number, number>
    /** IDs the store gave to rows that the plugin holds without one, or with a repeated one. */
    storedIds?: Map<number, number>
    /** Rows that the plugin still holds although they were not in the store at the save. */
    gone?: Set<number>
    /** IDs that this save proves for the rows of an earlier list, which then need no other proof. */
    given?: { rows: PluginMessageFingerprints; ids: Map<number, number> }
    ids: Float64Array
    digests: Float64Array
}

export interface PluginMessageBaseline {
    known: PluginMessageFingerprints
    /** What the plugin stored since `known` was read. */
    saved?: PluginMessageFingerprints
    /** The list is of unknown origin, so it can be a copy of `saved`. */
    copy?: boolean
}

class MessageListNode extends ValueNode {
    constructor(readonly rows: PluginMessageFingerprints, readonly saved?: PluginMessageFingerprints) {
        super(arrayDigest(rows.digests))
    }
}

const admissionPositions = new WeakMap<object, (index: number) => string | undefined>()
export function bindPluginAdmissionMessages(messages: object, keyAt: (index: number) => string | undefined): void {
    admissionPositions.set(messages, keyAt)
}

export function copyPluginAdmissionPositions(from: object, to: object): void {
    const keyAt = admissionPositions.get(from)
    if (keyAt) admissionPositions.set(to, keyAt)
}

const messageBaselines = new WeakMap<object, PluginMessageBaseline>()
export const getPluginMessageBaseline = (messages: object) => messageBaselines.get(messages)

export type PluginReadPositionProof = (conversation: string, index: number) => string | undefined

function bindReadPosition(node: BaselineNode, target: string, proof?: PluginReadPositionProof) {
    const list = node instanceof ObjectNode && node.children.get('message')
    if (!(list instanceof MessageListNode)) return
    bindFingerprintPositions(list.rows, proof && (index => proof(target, index)))
}

function bindFingerprintPositions(rows: PluginMessageFingerprints, keyAt?: (index: number) => string | undefined) {
    if (!keyAt) return
    const seen = new Set<number>(), duplicates = new Set<number>()
    for (const id of rows.ids) {
        if (seen.has(id)) duplicates.add(id)
        seen.add(id)
    }
    rows.ids.forEach((id, index) => {
        if (id >= 0 && !duplicates.has(id)) return
        const key = keyAt(index)
        if (key !== undefined) (rows.positionKeys ??= new Map()).set(index, digestValue(key))
    })
}

class ObjectNode {
    constructor(
        readonly digest: number,
        readonly keys: readonly string[],
        readonly digests: Float64Array,
        readonly children: ReadonlyMap<string, BaselineNode>,
        readonly identity?: unknown,
    ) {}
}

class RecordsNode {
    constructor(readonly digest: number, readonly items: readonly BaselineNode[], readonly identity?: unknown) {}
}

type BaselineNode = ValueNode | ObjectNode | RecordsNode

// An object identity never matches a submitted record, whose identity is a clone.
const identityValue = (value: unknown) => value !== null && (typeof value === 'object' || typeof value === 'function') ? {} : value

const descendsInto = (key: string, databaseRoot: boolean) => recordIdentityOf(key) !== undefined || (databaseRoot && databaseRootObjects.includes(key))

function objectNode(keys: readonly string[], nodes: readonly BaselineNode[], databaseRoot: boolean, identity?: unknown): ObjectNode {
    const digests = new Float64Array(keys.length)
    const children = new Map<string, BaselineNode>()
    keys.forEach((key, index) => {
        digests[index] = nodes[index].digest
        if (nodes[index] instanceof MessageListNode || descendsInto(key, databaseRoot)) children.set(key, nodes[index])
    })
    return new ObjectNode(objectDigest(keys, digests), keys, digests, children, identity)
}

function recordsNode(items: readonly BaselineNode[], identity?: unknown): RecordsNode {
    return new RecordsNode(arrayDigest(items.map(item => item.digest)), items, identity)
}

function fieldNode(value: unknown, field: string, databaseRoot: boolean, cost?: DigestCost): BaselineNode {
    if (field === 'message' && Array.isArray(value)) {
        accountValue(value, cost)
        const ids = new Float64Array(value.length), digests = new Float64Array(value.length)
        value.forEach((message, index) => {
            ids[index] = pluginMessageIdDigest(message?.chatId)
            digests[index] = digestValue(message, undefined, cost)
        })
        const rows = { ids, digests }
        const admission = admissionPositions.get(value)
        if (admission) bindFingerprintPositions(rows, admission)
        return new MessageListNode(rows)
    }
    return descendsInto(field, databaseRoot) ? buildNode(value, field, false, undefined, cost) : new ValueNode(digestValue(value, undefined, cost))
}

// `field` is the last path element, which selects the record identity of an array.
function buildNode(value: unknown, field: string | undefined, databaseRoot: boolean, identity?: unknown, cost?: DigestCost): BaselineNode {
    if (Array.isArray(value)) {
        const id = recordIdentityOf(field)
        if (!id) return new ValueNode(digestValue(value, undefined, cost), identity)
        accountValue(value, cost)
        const whole = wholeRecordFields.includes(field!)
        const items: BaselineNode[] = []
        for (let index = 0; index < value.length; index++) {
            const item = value[index]
            const itemIdentity = identityValue(item?.[id])
            items.push(whole
                ? new ValueNode(digestValue(item, undefined, cost), itemIdentity)
                : buildNode(item, typeof itemIdentity === 'string' ? itemIdentity : undefined, false, itemIdentity, cost))
        }
        return recordsNode(items, identity)
    }
    if (value && typeof value === 'object') {
        const keys = Object.keys(value)
        accountValue(value, cost)
        return objectNode(keys, keys.map(key => {
            accountValue(key, cost)
            return fieldNode((value as Record<string, unknown>)[key], key, databaseRoot, cost)
        }), databaseRoot, identity)
    }
    return new ValueNode(digestValue(value, undefined, cost), identity)
}

function withRecordField(node: ObjectNode, field: string, value: BaselineNode): ObjectNode {
    const position = node.keys.indexOf(field)
    const keys = position < 0 ? [...node.keys, field] : node.keys
    const digests = new Float64Array(keys.length)
    digests.set(node.digests)
    digests[position < 0 ? keys.length - 1 : position] = value.digest
    return new ObjectNode(objectDigest(keys, digests), keys, digests, new Map(node.children).set(field, value), node.identity)
}

function hasStringIdentities(records: readonly unknown[], id: string): boolean {
    for (let index = 0; index < records.length; index++) {
        if (typeof (records[index] as any)?.[id] !== 'string') return false
    }
    return true
}

const emptyRecords = recordsNode([])
const emptyObject = objectNode([], [], false)

const sortIntents = (intents: PluginFieldIntent[]) => intents.sort((a, b) => canonical(a.path) < canonical(b.path) ? -1 : canonical(a.path) > canonical(b.path) ? 1 : 0)

function diffBaselineNode(baseline: BaselineNode, submitted: unknown, kind: PluginReadKind, memo = new WeakMap<object, number>()): PluginFieldIntent[] {
    const intents: PluginFieldIntent[] = []
    const digestOf = (value: unknown) => digestValue(value, memo)
    const visit = (before: BaselineNode, after: any, path: Array<string | number>, partial = false) => {
        if (before.digest === digestOf(after)) return
        const field = path.at(-1)
        const id = recordIdentityOf(field)
        if (id && before instanceof RecordsNode && Array.isArray(after)
            && before.items.every(record => typeof record.identity === 'string') && hasStringIdentities(after, id)) {
            const oldRecords = new Map<string, BaselineNode>()
            for (const record of before.items) oldRecords.set(record.identity as string, record)
            const newRecords = new Map<string, unknown>(after.map(record => [record[id], record]))
            for (const key of new Set([...oldRecords.keys(), ...newRecords.keys()])) {
                const recordPath = [...path, key]
                if (!newRecords.has(key)) intents.push({ path: recordPath, type: 'delete' })
                else if (!oldRecords.has(key)) intents.push({ path: recordPath, type: 'set', value: structuredClone(newRecords.get(key)) })
                else if (wholeRecordFields.includes(String(field))) {
                    if (oldRecords.get(key)!.digest !== digestOf(newRecords.get(key))) intents.push({ path: recordPath, type: 'set', value: structuredClone(newRecords.get(key)) })
                } else visit(oldRecords.get(key)!, newRecords.get(key), recordPath)
            }
            const order: string[] = after.map(record => record[id])
            if (order.length !== before.items.length || order.some((key, index) => key !== before.items[index].identity)) {
                intents.push({ path: [...path, '$order'], type: 'set', value: order })
            }
            return
        }
        if (before instanceof ObjectNode && after && typeof after === 'object' && !Array.isArray(after)) {
            const databaseRoot = kind === 'database' && path.length === 0
            const positions = new Map(before.keys.map((key, index) => [key, index]))
            for (const key of new Set([...before.keys, ...Object.keys(after)])) {
                const position = positions.get(key)
                if (!Object.hasOwn(after, key)) {
                    if (!partial) {
                        const child = before.children.get(key)
                        if (recordIdentityOf(key) && child instanceof RecordsNode) visit(child, [], [...path, key])
                        else intents.push({ path: [...path, key], type: 'delete' })
                    }
                } else if (position === undefined) {
                    if (recordIdentityOf(key) && Array.isArray(after[key])) visit(emptyRecords, after[key], [...path, key])
                    else if (databaseRoot && databaseRootObjects.includes(key)) visit(emptyObject, after[key], [...path, key])
                    else intents.push({ path: [...path, key], type: 'set', value: structuredClone(after[key]) })
                } else {
                    // Fields, metadata values and message lists are atomic units.
                    const child = before.children.get(key)
                    if (child) visit(child, after[key], [...path, key])
                    else if (before.digests[position] !== digestOf(after[key])) intents.push({ path: [...path, key], type: 'set', value: structuredClone(after[key]) })
                }
            }
            return
        }
        const value = structuredClone(after)
        if (before instanceof MessageListNode && Array.isArray(value)) messageBaselines.set(value, { known: before.rows, saved: before.saved })
        intents.push({ path, type: 'set', value })
    }
    visit(baseline, submitted, [], kind === 'database')
    return sortIntents(intents)
}

/**
 * Changes of a value that may come from the newest read or from a later save: what differs from
 * both. What equals either one is not the plugin's change, so an old copy does not undo a save.
 */
function changesFromBoth(read: readonly PluginFieldIntent[], saved: readonly PluginFieldIntent[]): PluginFieldIntent[] {
    const byPath = (intents: readonly PluginFieldIntent[]) => new Map(intents.map(intent => [JSON.stringify(intent.path), intent]))
    const covering = (intents: Map<string, PluginFieldIntent>, path: PluginFieldIntent['path']) => {
        for (let length = path.length; length >= 0; length--) {
            const found = intents.get(JSON.stringify(path.slice(0, length)))
            if (found) return found
        }
        return undefined
    }
    const readPaths = byPath(read), savedPaths = byPath(saved)
    const changes = read.filter(intent => {
        const other = covering(savedPaths, intent.path)
        if (!other) return false
        const list = intent.value && messageBaselines.get(intent.value as object)
        const stored = other.value && messageBaselines.get(other.value as object)
        if (list && !list.saved && stored && other.path.length === intent.path.length) Object.assign(list, { saved: stored.known, copy: true })
        return true
    })
    for (const intent of saved) {
        if (!readPaths.has(JSON.stringify(intent.path)) && covering(readPaths, intent.path)) changes.push(intent)
    }
    return sortIntents(changes)
}

export function diffPluginReadBaseline(baseline: any, submitted: any, kind: PluginReadKind): PluginFieldIntent[] {
    return capturePluginReadDiff(baseline, kind)(submitted)
}

/** Remembers a value as it is now, so that the returned function finds even changes made inside it. */
export function capturePluginReadDiff(baseline: unknown, kind: PluginReadKind): (submitted: unknown) => PluginFieldIntent[] {
    const node = buildNode(baseline, undefined, kind === 'database')
    return submitted => diffBaselineNode(node, submitted, kind)
}

// Parents keep only child targets; a child's digests live once, in its own newest read.
type StoredValue =
    | { kind: 'conversation' | 'preset'; node: BaselineNode }
    | { kind: 'character'; detail: BaselineNode; chats?: string[] }
    | { kind: 'database'; fields: Map<string, { childKind: PluginReadKind; targets: unknown[] } | BaselineNode> }

function characterValue(value: any, target: string): StoredValue & { kind: 'character' } {
    if (!value || typeof value !== 'object' || !Array.isArray(value.chats)) {
        return { kind: 'character', detail: buildNode(value, undefined, false, identityValue(value?.chaId)) }
    }
    const { chats, ...detail } = value
    return { kind: 'character', detail: buildNode(detail, undefined, false, identityValue(value.chaId)),
        chats: chats.map((chat: any) => conversationTarget(target, chat?.id)) }
}

function databaseFields(record: any, names: Iterable<string>): StoredValue & { kind: 'database' } {
    return { kind: 'database', fields: new Map([...names].map(field => {
        const nested = nestedRecords.find(([name]) => name === field)
        return [field, nested && Array.isArray(record[field])
            ? { childKind: nested[1], targets: record[field].map((child: any) => child?.[nested[2]]) }
            : fieldNode(record[field], field, true)]
    })) }
}

interface PreparedRead {
    kind: PluginReadKind
    target: string
    path: Array<string | number>
    stored: StoredValue
}

/** Provisional digest-only state. No baseline is changed until finish succeeds. */
export class PluginSnapshotBaseline {
    private reads: PreparedRead[] = []
    private readonly fields = new Map<string, { childKind: PluginReadKind; targets: unknown[] } | BaselineNode>()
    private readonly records = new Map<string, Map<string, BaselineNode>>()
    private readonly arrays = new Map<string, BaselineNode[]>()
    private character?: { target: string; index: number; chats: string[] }
    private conversation?: { read: PreparedRead; metadata: ObjectNode; ids: number[]; digests: number[] }
    private characterIndex = -1
    private readonly ignored = new Set<string>()
    private finished = false

    constructor(
        private readonly kind: 'database' | 'character' | 'conversation',
        private readonly target: string,
        private readonly publish: (reads: PreparedRead[]) => PluginReadProvenance[],
    ) {
        if (kind === 'database') this.reads.push({ kind, target, path: [], stored: { kind, fields: this.fields } })
    }

    private finishConversation(): void {
        if (!this.conversation) return
        const { read, metadata, ids, digests } = this.conversation
        read.stored = { kind: 'conversation', node: withRecordField(metadata, 'message', new MessageListNode({ ids: Float64Array.from(ids), digests: Float64Array.from(digests) })) }
        this.conversation = undefined
    }

    /** Leaves a key out of the baseline, with what was already added of it: the plugin did not get all of it. */
    ignore(key: string): void {
        this.finishConversation()
        this.ignored.add(key)
        this.fields.delete(key)
        this.records.delete(key)
        this.arrays.delete(key)
        this.reads = this.reads.filter(read => read.path[0] !== key)
    }

    add(chunk: PluginSnapshotChunk): number {
        if (this.finished) throw new Error('Plugin snapshot baseline is closed')
        const cost = { bytes: 64 }
        if (chunk.type === 'provenance') return cost.bytes
        accountValue(chunk.key, cost)
        if (chunk.type !== 'message') this.finishConversation()
        if (this.ignored.has(chunk.key)) {
            if ('value' in chunk) digestValue(chunk.value, undefined, cost)
            return cost.bytes
        }
        if (chunk.type === 'set') {
            this.fields.set(chunk.key, fieldNode(chunk.value, chunk.key, true, cost))
        } else if (chunk.type === 'arrayStart') {
            const nested = nestedRecords.find(([key]) => key === chunk.key)
            if (nested) this.fields.set(chunk.key, { childKind: nested[1], targets: [] })
            else this.arrays.set(chunk.key, [])
        } else if (chunk.type === 'arrayPush') {
            const field = this.fields.get(chunk.key)
            if (field && 'targets' in field) {
                // Characters stream through characterStart; only presets arrive whole.
                if (field.childKind !== 'preset') throw new Error('Invalid plugin snapshot record chunk')
                const value = chunk.value as any
                const target = value?.id
                this.reads.push({ kind: 'preset', target, path: [chunk.key, field.targets.length],
                    stored: { kind: 'preset', node: buildNode(value, undefined, false, identityValue(target), cost) } })
                field.targets.push(target)
            } else {
                const value = chunk.value as any
                const id = recordIdentityOf(chunk.key)
                const identity = identityValue(id ? value?.[id] : undefined)
                this.arrays.get(chunk.key)!.push(id && !wholeRecordFields.includes(chunk.key)
                    ? buildNode(value, typeof identity === 'string' ? identity : undefined, false, identity, cost)
                    : new ValueNode(digestValue(value, undefined, cost), identity))
            }
        } else if (chunk.type === 'recordStart') {
            this.records.set(chunk.key, new Map())
        } else if (chunk.type === 'recordSet') {
            accountValue(chunk.entryKey, cost)
            this.records.get(chunk.key)!.set(chunk.entryKey, fieldNode(chunk.value, chunk.entryKey, false, cost))
        } else if (chunk.type === 'characterStart') {
            const { chats, ...detail } = chunk.value as any
            const target = this.kind === 'character' ? this.target : detail.chaId
            this.character = { target, index: ++this.characterIndex, chats: [] }
            const node = buildNode(detail, undefined, false, identityValue(detail.chaId), cost)
            // The guest replaces the source's chats field; it still occupies transfer bytes.
            if (chats !== undefined) digestValue(chats, undefined, cost)
            if (this.kind !== 'conversation') {
                this.reads.push({ kind: 'character', target, path: ['characters', this.characterIndex],
                    stored: { kind: 'character', detail: node, chats: this.character.chats } })
                const field = this.fields.get('characters')
                if (field && 'targets' in field) field.targets.push(target)
            }
        } else if (chunk.type === 'conversationStart') {
            const value = chunk.value as any
            const character = this.character!
            const target = this.kind === 'conversation' ? this.target : JSON.stringify([character.target, value?.id])
            const read: PreparedRead = { kind: 'conversation', target,
                path: ['characters', character.index, 'chats', character.chats.length],
                stored: { kind: 'conversation', node: new ValueNode(0) } }
            character.chats.push(target)
            this.reads.push(read)
            const metadata = buildNode({ ...value, message: undefined }, undefined, false, identityValue(value?.id), cost) as ObjectNode
            if (value?.message !== undefined) digestValue(value.message, undefined, cost)
            this.conversation = { read, metadata, ids: [], digests: [] }
        } else if (chunk.type === 'message') {
            const id = (chunk.value as { chatId?: unknown })?.chatId
            this.conversation!.ids.push(pluginMessageIdDigest(typeof id === 'string' ? id : undefined))
            this.conversation!.digests.push(digestValue(chunk.value, undefined, cost))
        }
        return cost.bytes
    }

    finish(): PluginReadProvenance[] {
        if (this.finished) throw new Error('Plugin snapshot baseline is closed')
        this.finished = true
        this.finishConversation()
        for (const [key, fields] of this.records) {
            this.fields.set(key, objectNode([...fields.keys()], [...fields.values()], false))
        }
        for (const [key, items] of this.arrays) this.fields.set(key, recordIdentityOf(key)
            ? recordsNode(items) : new ValueNode(arrayDigest(items.map(item => item.digest))))
        return this.publish(this.reads)
    }
}

interface Baseline {
    /** Names the target; every read and save of it adds a number, so each object has its own token. */
    token: string
    issued: number
    authority: number
    /** The newest read. Undefined for a target that was only saved. */
    read?: StoredValue
    /** What the plugin stored since the newest read. */
    saved?: StoredValue
    /** What the objects that were saved held then, by token, the latest save last. */
    objects: Map<string, StoredValue>
    /** The numbers of the saved objects that `objects` holds no longer. */
    dropped: Set<number>
}

// A plugin keeps few objects of one target that it saves again. Older ones fall back to the target's baselines.
const SAVED_OBJECTS_PER_TARGET = 4

const nestedRecords = [['characters', 'character', 'chaId'], ['botPresets', 'preset', 'id']] as const

export class PluginReadBaselineError extends Error {
    constructor(reason: 'stale' | 'target' | 'closed') {
        super(`Plugin whole-object write rejected: ${reason} read baseline`)
        this.name = 'PluginReadBaselineError'
    }
}

const withFields = (base: StoredValue | undefined, over: StoredValue | undefined): StoredValue | undefined =>
    base?.kind === 'database' && over?.kind === 'database'
        ? { kind: 'database', fields: new Map([...base.fields, ...over.fields]) } : over ?? base

/** Takes the listed fields from the saved value and the others from what was known before. */
function withStored(before: StoredValue, saved: StoredValue, fields: ReadonlySet<string>): StoredValue {
    const merge = (old: BaselineNode, next: BaselineNode) => {
        if (!(old instanceof ObjectNode) || !(next instanceof ObjectNode)) return next
        const keys = [...old.keys.filter(key => !fields.has(key)), ...next.keys.filter(key => fields.has(key))]
        const source = (key: string) => fields.has(key) ? next : old
        const digests = Float64Array.from(keys, key => source(key).digests[source(key).keys.indexOf(key)])
        const children = new Map(keys.flatMap(key => {
            const child = source(key).children.get(key)
            return child ? [[key, child] as const] : []
        }))
        return new ObjectNode(objectDigest(keys, digests), keys, digests, children, old.identity)
    }
    if (before.kind === 'character' && saved.kind === 'character') {
        return { kind: 'character', detail: merge(before.detail, saved.detail), chats: fields.has('chats') ? saved.chats : before.chats }
    }
    if ('node' in before && 'node' in saved) return { kind: saved.kind, node: merge(before.node, saved.node) }
    return withFields(before, saved)!
}

const messageList = (stored: StoredValue | undefined) => {
    const list = stored && 'node' in stored && stored.node instanceof ObjectNode && stored.node.children.get('message')
    return list instanceof MessageListNode ? list : undefined
}

/** The baseline of a conversation with the rows that the plugin stored since, from another object. */
function withSavedRows(read: BaselineNode, saved: StoredValue | undefined): BaselineNode {
    const rows = messageList(saved)?.rows
    const list = read instanceof ObjectNode && read.children.get('message')
    return rows && list instanceof MessageListNode ? withRecordField(read as ObjectNode, 'message', new MessageListNode(list.rows, rows)) : read
}

const tokenNumber = (token: string) => Number(token.slice(token.lastIndexOf('.') + 1))

const conversationTarget = (characterId: string, conversationId: unknown) => JSON.stringify([characterId, conversationId])

/** The conversation that a field intent of a character or database write belongs to. */
export function intentConversation(intent: PluginFieldIntent, kind: PluginReadKind, characterId?: string): string | undefined {
    const path = kind === 'database' ? intent.path : ['characters', characterId!, ...intent.path]
    return path[0] === 'characters' && path[2] === 'chats' && path.length > 4 ? conversationTarget(String(path[1]), path[3]) : undefined
}

/**
 * Keeps the newest completed read of each target as digests. Database reads keep
 * each top-level key separately, so a read of fewer keys replaces only those keys.
 * An object that the plugin saved is compared with what it held at its last save.
 */
export class PluginReadBaselines {
    private readonly baselines = new Map<string, Baseline>()
    private readonly tokens = new Map<string, { kind: PluginReadKind; target: string }>()
    private readonly history = new Set<string>()
    private closed = false

    constructor(private readonly owner: string, private readonly authority: () => number) {}

    get retainedBaselineCount(): number { return this.baselines.size }

    expire(): void { this.baselines.clear(); this.tokens.clear() }
    close(): void { this.closed = true; this.expire() }

    assertOpen(): void {
        if (this.closed) throw new PluginReadBaselineError('closed')
    }

    hasRead(kind: PluginReadKind, target: string): boolean {
        return this.history.has(JSON.stringify([this.owner, kind, target]))
    }

    /** The digest of a message as the newest read of its conversation returned it. */
    readMessageDigest(characterId: string, conversationId: string, messageId: string | undefined): number | undefined {
        const rows = messageList(this.current('conversation', conversationTarget(characterId, conversationId))?.read)?.rows
        return messageId ? rows?.digests[rows.ids.indexOf(pluginMessageIdDigest(messageId))] : undefined
    }

    track<T>(value: T, kind: PluginReadKind, target: string, _revision: number, expectedAuthority = this.authority(), proof?: PluginReadPositionProof): T {
        if (this.closed) throw new PluginReadBaselineError('closed')
        if (expectedAuthority !== this.authority()) throw new PluginReadBaselineError('stale')
        this.store(value, kind, target, expectedAuthority, proof)
        return value
    }

    beginSnapshot(kind: 'database' | 'character' | 'conversation', target: string, expectedAuthority = this.authority(), proof?: PluginReadPositionProof): PluginSnapshotBaseline {
        return new PluginSnapshotBaseline(kind, target, reads => {
            this.assertOpen()
            if (expectedAuthority !== this.authority()) throw new PluginReadBaselineError('stale')
            return reads.map(read => {
                if (read.stored.kind === 'conversation') bindReadPosition(read.stored.node, read.target, proof)
                const baseline = this.ensure(read.kind, read.target, expectedAuthority)
                this.completeRead(baseline, read.stored)
                return { path: read.path, token: this.issueToken(baseline) }
            })
        })
    }

    private ensure(kind: PluginReadKind, target: string, authority: number): Baseline {
        const key = JSON.stringify([kind, target])
        let baseline = this.baselines.get(key)
        if (!baseline || baseline.authority !== authority) {
            if (baseline) this.tokens.delete(baseline.token)
            baseline = { token: crypto.randomUUID(), issued: 0, authority, objects: new Map(), dropped: new Set() }
            this.baselines.set(key, baseline)
            this.tokens.set(baseline.token, { kind, target })
        }
        return baseline
    }

    private issueToken(baseline: Baseline): string {
        return `${baseline.token}.${++baseline.issued}`
    }

    private completeRead(baseline: Baseline, read: StoredValue): void {
        const { kind, target } = this.tokens.get(baseline.token)!
        this.history.add(JSON.stringify([this.owner, kind, target]))
        baseline.read = withFields(baseline.read, read)
        if (read.kind === 'database' && baseline.saved?.kind === 'database') {
            for (const key of read.fields.keys()) baseline.saved.fields.delete(key)
        } else baseline.saved = undefined
    }

    private store(value: unknown, kind: PluginReadKind, target: string, authority: number, proof?: PluginReadPositionProof): void {
        const baseline = this.ensure(kind, target, authority)
        if (value && typeof value === 'object') provenance.set(value, this.issueToken(baseline))
        const record = value as any
        if (kind === 'database') {
            for (const [field, childKind, id] of nestedRecords) {
                if (Array.isArray(record?.[field])) for (const child of record[field]) this.store(child, childKind, child?.[id], authority, proof)
            }
            this.completeRead(baseline, databaseFields(record, record && typeof record === 'object' ? Object.keys(record) : []))
        } else if (kind === 'character' && record && typeof record === 'object' && Array.isArray(record.chats)) {
            const stored = characterValue(record, target)
            record.chats.forEach((chat: unknown, index: number) => this.store(chat, 'conversation', stored.chats![index], authority, proof))
            this.completeRead(baseline, stored)
        } else if (kind === 'character') this.completeRead(baseline, characterValue(value, target))
        else {
            const node = buildNode(value, undefined, false, identityValue(record?.id))
            if (kind === 'conversation') bindReadPosition(node, target, proof)
            this.completeRead(baseline, { kind: kind as 'conversation' | 'preset', node })
        }
    }

    private current(kind: PluginReadKind, target: string): Baseline | undefined {
        const baseline = this.baselines.get(JSON.stringify([kind, target]))
        return baseline?.authority === this.authority() ? baseline : undefined
    }

    // Composes a baseline from the newest reads of its parts.
    private compose(kind: PluginReadKind, target: string, stored = this.current(kind, target)?.read): BaselineNode | undefined {
        if (!stored) return undefined
        const present = (node: BaselineNode | undefined): node is BaselineNode => node !== undefined
        if (stored.kind === 'character') {
            if (!stored.chats) return stored.detail
            return withRecordField(stored.detail as ObjectNode, 'chats', recordsNode(stored.chats.map(chat => this.compose('conversation', chat)).filter(present)))
        }
        if (stored.kind !== 'database') return stored.node
        const nodes = [...stored.fields.values()].map(entry => 'targets' in entry
            ? recordsNode(entry.targets.map(child => this.compose(entry.childKind, child as string)).filter(present))
            : entry)
        return objectNode([...stored.fields.keys()], nodes, true)
    }

    /**
     * Resolves the baseline of a submitted value: what the object held at its last save, or the
     * newest read of the target. `newest` asks for what the plugin stored since that read instead.
     */
    private resolve(value: unknown, kind: PluginReadKind, target: string, fallback: () => BaselineNode | undefined, staleWithoutRead: boolean, newest: { saved: boolean; differs: boolean }): BaselineNode | undefined {
        const token = getPluginReadToken(value)
        const baseline = this.current(kind, target)
        if (token) {
            const owner = token.slice(0, token.lastIndexOf('.'))
            const read = this.tokens.get(owner)
            if (!read || this.current(read.kind, read.target)?.token !== owner) throw new PluginReadBaselineError('stale')
            if (read.kind !== kind || read.target !== target) throw new PluginReadBaselineError('target')
            const held = baseline!.objects.get(token)
            if (held) return this.compose(kind, target, withFields(baseline!.read, held))
            // An object that was never saved holds nothing of the saves since the read.
            if (baseline!.read && !baseline!.dropped.has(tokenNumber(token))) return withSavedRows(this.compose(kind, target)!, baseline!.saved)
        }
        if (baseline?.read) {
            if (baseline.saved) newest.differs = true
            return this.compose(kind, target, newest.saved ? withFields(baseline.read, baseline.saved) : baseline.read)
        }
        if (staleWithoutRead && this.hasRead(kind, target)) throw new PluginReadBaselineError('stale')
        return fallback()
    }

    private withNestedBaselines(baseline: BaselineNode | undefined, submitted: any, kind: PluginReadKind, target: string, newest: { saved: boolean; differs: boolean }): BaselineNode | undefined {
        if (!(baseline instanceof ObjectNode) || !submitted || typeof submitted !== 'object') return baseline
        const overlay = (records: BaselineNode | undefined, children: unknown, childKind: PluginReadKind, id: string, childTarget: (child: any) => string) => {
            if (!Array.isArray(children)) return records
            const original = records instanceof RecordsNode ? records.items : undefined
            let items = original
            const positions = new Map<unknown, number>()
            items?.forEach((record, index) => { if (!positions.has(record.identity)) positions.set(record.identity, index) })
            for (const child of children) {
                const index = positions.get(child?.[id]) ?? -1
                const previous = index >= 0 ? items![index] : undefined
                const target = childTarget(child)
                const next = this.withNestedBaselines(this.resolve(child, childKind, target, () => previous, true, newest), child, childKind, target, newest)
                if (next === undefined || next === previous) continue
                if (items === original) items = [...(items ?? [])]
                if (index >= 0) (items as BaselineNode[])[index] = next
                else positions.set(child?.[id], (items as BaselineNode[]).push(next) - 1)
            }
            return items === original ? records : recordsNode(items!, records?.identity)
        }
        let result = baseline
        const replace = (field: string, value: BaselineNode | undefined) => {
            if (value === undefined || value === result.children.get(field)) return
            result = withRecordField(result, field, value)
        }
        if (kind === 'database') {
            for (const [field, childKind, id] of nestedRecords) {
                replace(field, overlay(result.children.get(field), submitted[field], childKind, id, child => child?.[id]))
            }
        } else if (kind === 'character') {
            replace('chats', overlay(result.children.get('chats'), submitted.chats, 'conversation', 'id', chat => JSON.stringify([target, chat?.id])))
        }
        return result
    }

    intent(value: unknown, kind: PluginReadKind, target: string, admission: unknown): PluginFieldIntent[] {
        if (this.closed) throw new PluginReadBaselineError('closed')
        const memo = new WeakMap<object, number>()
        const changesSince = (newest: { saved: boolean; differs: boolean }) => {
            const baseline = this.resolve(value, kind, target, () => buildNode(admission, undefined, kind === 'database'), true, newest)
            return diffBaselineNode(this.withNestedBaselines(baseline, value, kind, target, newest) ?? buildNode(undefined, undefined, false), value, kind, memo)
        }
        const newest = { saved: false, differs: false }
        const changes = changesSince(newest)
        return newest.differs && changes.length ? changesFromBoth(changes, changesSince({ saved: true, differs: false })) : changes
    }

    /**
     * Makes the stored `intents` of a submitted value the baseline of the object they came from.
     * `rows` is what the store holds of a message list that was not stored as a whole.
     */
    acceptSaved(value: unknown, kind: PluginReadKind, target: string, intents: readonly PluginFieldIntent[], authority: number, rows?: PluginMessageFingerprints): void {
        if (this.closed || authority !== this.authority()) return
        const parts = new Map<object, { kind: PluginReadKind; target: string; fields: Set<string> }>()
        const accept = (part: any, kind: PluginReadKind, target: string, path: PluginFieldIntent['path']): void => {
            if (!part || typeof part !== 'object') return
            const [field, id, ...rest] = path
            const nested = kind === 'database' ? nestedRecords.find(([name]) => name === field)
                : kind === 'character' && field === 'chats' ? ['chats', 'conversation', 'id'] as const : undefined
            if (nested && id !== '$order' && rest.length) {
                const child = part[nested[0]]?.find((record: any) => record?.[nested[2]] === id)
                accept(child, nested[1], nested[1] === 'conversation' ? conversationTarget(target, id) : String(id), rest)
                return
            }
            if (!parts.has(part)) parts.set(part, { kind, target, fields: new Set() })
            parts.get(part)!.fields.add(String(field))
        }
        for (const { path } of intents) accept(value, kind, target, path)
        for (const [part, { kind, target, fields }] of parts) {
            this.keepSaved(part, kind, target, fields, kind === 'database' ? databaseFields(part, fields)
                : kind === 'character' ? characterValue(part, target) : { kind, node: this.savedNode(part, kind, target, rows) })
        }
    }

    /** A message list that did not change keeps the IDs and positions its baseline knows. */
    private savedNode(value: any, kind: 'conversation' | 'preset', target: string, rows?: PluginMessageFingerprints): BaselineNode {
        const node = buildNode(value, undefined, false, identityValue(value.id))
        const list = node instanceof ObjectNode && node.children.get('message')
        if (!(list instanceof MessageListNode)) return node
        if (rows) {
            const { given, ...stored } = rows
            given?.ids.forEach((id, row) => (given.rows.storedIds ??= new Map()).set(row, id))
            return withRecordField(node as ObjectNode, 'message', new MessageListNode(stored))
        }
        const baseline = this.current(kind, target)
        for (const known of [baseline?.objects.get(getPluginReadToken(value) ?? ''), baseline?.saved, baseline?.read]) {
            const before = messageList(known)
            if (before && before.digest === list.digest) return withRecordField(node as ObjectNode, 'message', before)
        }
        return node
    }

    private keepSaved(value: object, kind: PluginReadKind, target: string, fields: ReadonlySet<string>, saved: StoredValue): void {
        // Keys that a database object leaves out are unknown until the plugin reads them.
        if (kind === 'database' && !this.current(kind, target)?.read) return
        const baseline = this.ensure(kind, target, this.authority())
        let token = getPluginReadToken(value)
        if (!token?.startsWith(`${baseline.token}.`)) provenance.set(value, token = this.issueToken(baseline))
        const held = withFields(baseline.objects.get(token), saved)!
        baseline.objects.delete(token)
        baseline.objects.set(token, held)
        for (const oldest of baseline.objects.keys()) {
            if (baseline.objects.size <= SAVED_OBJECTS_PER_TARGET) break
            baseline.objects.delete(oldest)
            baseline.dropped.add(tokenNumber(oldest))
        }
        // Another object may hold older values in its other fields, and those were not stored.
        if (baseline.read) baseline.saved = withStored(baseline.saved ?? baseline.read, saved, fields)
    }
}

export function rebasePluginFieldIntents<T>(latest: T, intents: readonly PluginFieldIntent[]): T {
    const result: any = structuredClone(latest)
    for (const intent of intents) {
        let parent = result
        for (let index = 0; index < intent.path.length - 1; index++) {
            const key = intent.path[index]
            if (Array.isArray(parent)) {
                const identity = recordIdentity(intent.path.slice(0, index))
                parent = parent.find(record => record?.[identity!] === key)
            } else parent = parent?.[key]
            if (!parent) throw new PluginReadBaselineError('target')
        }
        const key = intent.path.at(-1)!
        if (Array.isArray(parent)) {
            const identity = recordIdentity(intent.path.slice(0, -1))!
            if (key === '$order') {
                const order = intent.value as string[]
                const ordered = order.map(id => parent.find(record => record[identity] === id)).filter(Boolean)
                parent.splice(0, parent.length, ...ordered, ...parent.filter(record => !order.includes(record[identity])))
            } else {
                const index = parent.findIndex(record => record[identity] === key)
                if (intent.type === 'delete') { if (index >= 0) parent.splice(index, 1) }
                else if (index >= 0) parent[index] = structuredClone(intent.value)
                else parent.push(structuredClone(intent.value))
            }
        } else if (intent.type === 'delete') delete parent[key]
        else Object.defineProperty(parent, key, { value: structuredClone(intent.value), enumerable: true, configurable: true, writable: true })
    }
    return result
}
