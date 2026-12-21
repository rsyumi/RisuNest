import { untrack } from 'svelte'
import { createSubscriber } from 'svelte/reactivity'
import { safeStructuredClone } from '../safeStructuredClone'
import type { Chat } from './database.svelte'
import type { ConversationEdits } from './persistentDataStore'
import { defineOwnEnumerableProperty } from './ownEnumerableProperty'
import { canonicalValuesEqual } from './saveCoordinatorHelpers'

type Variables = Record<string, unknown>
export function variableMap(value: unknown): value is Variables {
    return !!value && typeof value === 'object' && !Array.isArray(value)
}

// An outstanding capture keeps the first old value of each edited key. A long
// operation need not retain all intermediate saves or superseded values.
interface VariableCapture {
    view: Variables
    before: Map<string, unknown>
    source: Variables
}
const absent = Symbol('absent')
const versions = new WeakMap<Variables, VariableCapture>()
const tracked = new WeakMap<Variables, { capture: () => Variables; subscribe: () => void }>()
const drafts = new WeakMap<Variables, { base: Variables; changes: Map<string, unknown> }>()

function variableView(read: (key: string) => unknown, names: () => string[], changes?: Map<string, unknown>): Variables {
    const write = (key: PropertyKey, value: unknown) => {
        if (!changes || typeof key !== 'string') return false
        changes.set(key, value)
        return true
    }
    return new Proxy({}, {
        ownKeys: names,
        has: (target, key) => key in target || typeof key === 'string' && read(key) !== absent,
        getOwnPropertyDescriptor(_, key) {
            const value = typeof key === 'string' ? read(key) : absent
            if (value !== absent) return { value, configurable: true, enumerable: true, writable: !!changes }
        },
        get(target, key) {
            const value = typeof key === 'string' ? read(key) : absent
            return value === absent ? Reflect.get(target, key) : value
        },
        set: (_, key, value) => write(key, value),
        defineProperty: (_, key, descriptor) => write(key, descriptor.value),
        deleteProperty: (_, key) => write(key, absent),
    })
}

function valueAt(source: Variables, key: string) {
    return Object.hasOwn(source, key) ? source[key] : absent
}

function changedNames(source: Variables, changes: Map<string, unknown>): string[] {
    const keys = new Set(Object.keys(source))
    for (const [key, value] of changes) {
        if (value === absent) keys.delete(key)
        else keys.add(key)
    }
    return [...keys]
}

/** Isolated script or generation edits over a stable capture. */
export function draftVariables(base: Variables): Variables {
    const prior = drafts.get(base)
    const changes = new Map<string, unknown>()
    if (prior) {
        base = prior.base
        for (const [key, value] of prior.changes) changes.set(key, value === absent ? absent : safeStructuredClone(value))
    }
    const result = variableView(key => {
        if (changes.has(key)) return changes.get(key)
        const value = valueAt(base, key)
        if (!value || typeof value !== 'object') return value
        const owned = safeStructuredClone(value)
        changes.set(key, owned)
        return owned
    }, () => changedNames(base, changes), changes)
    drafts.set(result, { base, changes })
    return result
}

/** Observe the installed write tracker without reading any variable values. */
export function subscribeVariableWrites(value: unknown): boolean {
    const tracker = variableMap(value) && tracked.get(value)
    if (!tracker) return false
    tracker.subscribe()
    return true
}

export function captureVariables(chat: { scriptstate?: unknown }): unknown {
    const state = chat.scriptstate
    if (state === undefined) return undefined
    if (!variableMap(state)) return safeStructuredClone(state)
    if (versions.has(state)) return state
    const draft = drafts.get(state)
    if (draft) return draftVariables(state)
    const tracker = tracked.get(state)
    if (tracker) return tracker.capture()
    let notify: (() => void) | undefined
    const subscribe = createSubscriber(update => {
        notify = update
        return () => { notify = undefined }
    })
    let current: VariableCapture | undefined
    const captures = new Set<WeakRef<VariableCapture>>()
    const capture = () => {
        subscribe()
        if (current && !current.before.size) return current.view
        const before = new Map<string, unknown>()
        const view = variableView(key => {
            const value = before.has(key) ? before.get(key) : valueAt(state, key)
            return value && typeof value === 'object' ? safeStructuredClone(value) : value
        }, () => changedNames(state, before))
        current = { source: state, before, view }
        versions.set(view, current)
        captures.add(new WeakRef(current))
        return view
    }
    const remember = (key: PropertyKey) => {
        if (typeof key !== 'string' || !current || current.before.has(key)) return
        const value = valueAt(state, key)
        const old = value === absent ? absent : safeStructuredClone(value)
        for (const ref of captures) {
            const capture = ref.deref()
            if (!capture) captures.delete(ref)
            else if (!capture.before.has(key)) capture.before.set(key, old)
        }
    }
    const nested = new WeakMap<object, { proxy: object; owners: Set<string> }>()
    const watch = (source: object, owners = new Set<string>()): object => {
        const existing = nested.get(source)
        if (existing) {
            for (const key of owners) existing.owners.add(key)
            return existing.proxy
        }
        const changedKey = (key: PropertyKey) => {
            if (source === state) remember(key)
            else owners.forEach(remember)
        }
        const proxy = new Proxy(source, {
            get(target, key) {
                const value = Reflect.get(target, key)
                return typeof key === 'string' && value && typeof value === 'object' && Object.hasOwn(target, key)
                    ? watch(value, source === state ? new Set([key]) : owners) : value
            },
            set(target, key, value) {
                const old = Reflect.get(target, key)
                if (Object.hasOwn(target, key) && (Object.is(old, value) ||
                    (old && typeof old === 'object' && nested.get(old)?.proxy === value && value !== undefined))) return true
                changedKey(key)
                if (value && typeof value === 'object' && nested.has(value) && typeof key === 'string') {
                    watch(value, source === state ? new Set([key]) : owners)
                }
                const changed = Reflect.set(target, key, value)
                if (changed) notify?.()
                return changed
            },
            defineProperty(target, key, descriptor) {
                changedKey(key)
                const changed = Reflect.defineProperty(target, key, descriptor)
                if (changed) notify?.()
                return changed
            },
            deleteProperty(target, key) {
                changedKey(key)
                const changed = Reflect.deleteProperty(target, key)
                if (changed) notify?.()
                return changed
            },
        })
        const entry = { proxy, owners }
        nested.set(source, entry)
        nested.set(proxy, entry)
        return proxy
    }
    // Subscribe to subsequent edits without subscribing to the tracker installation.
    untrack(() => { chat.scriptstate = watch(state) })
    tracked.set(chat.scriptstate as Variables, { capture, subscribe })
    return capture()
}

/** Only an explicit replacement has no shared capture and needs a full key pass. */
export function variableEdits(before: Variables, after: Variables): ConversationEdits {
    const edits: ConversationEdits = { set: [], delete: [] }
    if (before === after) return edits
    const names = new Set<string>()
    const draft = drafts.get(after)
    const previousDraft = drafts.get(before)
    const start = previousDraft?.base ?? before
    const end = draft?.base ?? after
    if (start !== end) {
        const initial = versions.get(start)
        const final = versions.get(end)
        if (initial && initial.source === final?.source) {
            for (const key of initial.before.keys()) names.add(key)
            for (const key of final.before.keys()) names.add(key)
        } else {
            for (const key of Object.keys(after)) names.add(key)
            for (const key of Object.keys(before)) names.add(key)
        }
    }
    for (const key of draft?.changes.keys() ?? []) names.add(key)
    for (const key of previousDraft?.changes.keys() ?? []) names.add(key)
    const added: ConversationEdits['set'] = []
    for (const key of names) {
        const old = Object.hasOwn(before, key) ? before[key] : undefined
        const next = Object.hasOwn(after, key) ? after[key] : undefined
        if (Object.is(old, next) || (old !== undefined && next !== undefined && canonicalValuesEqual(old, next))) continue
        if (next === undefined) edits.delete.push(key)
        else (old === undefined ? added : edits.set).push([key, safeStructuredClone(next)])
    }
    for (const entry of added) edits.set.push(entry)
    return edits
}

export function writeVariables(state: Variables, edits: ConversationEdits) {
    for (const key of edits.delete) delete state[key]
    for (const [key, value] of edits.set) {
        if (key === '__proto__') defineOwnEnumerableProperty(state, key, safeStructuredClone(value))
        else state[key] = safeStructuredClone(value)
    }
}

const metadataOnlySelectedConversation = Symbol('metadataOnlySelectedConversation')

export type MetadataOnlySelectedConversation = Chat & {
    readonly [metadataOnlySelectedConversation]: true
}

export function cloneConversationMetadata(
    conversation: Chat | Omit<Chat, 'message'>,
): Omit<Chat, 'message'> {
    const metadata = {} as Omit<Chat, 'message'>
    for (const key of Object.keys(conversation) as Array<keyof Chat>) {
        if (key === 'message') continue
        Object.defineProperty(metadata, key, {
            configurable: true,
            enumerable: true,
            value: key === 'scriptstate' && variableMap(conversation.scriptstate)
                ? draftVariables(captureVariables(conversation) as Variables)
                : safeStructuredClone(conversation[key]),
            writable: true,
        })
    }
    return metadata
}

export function createMetadataOnlySelectedConversation(
    conversation: Chat | Omit<Chat, 'message'>,
): MetadataOnlySelectedConversation {
    const shell = cloneConversationMetadata(conversation) as MetadataOnlySelectedConversation
    Object.defineProperty(shell, 'message', {
        configurable: false,
        enumerable: false,
        get(): never {
            throw new Error('Selected conversation is metadata-only')
        },
    })
    Object.defineProperty(shell, metadataOnlySelectedConversation, {
        configurable: false,
        enumerable: false,
        value: true,
        writable: false,
    })
    return shell
}

export function isMetadataOnlySelectedConversation(
    conversation: Chat,
): conversation is MetadataOnlySelectedConversation {
    return metadataOnlySelectedConversation in conversation
}
