import { safeStructuredClone } from '../safeStructuredClone'
import type { Chat } from './database.svelte'
import type { ConversationEdits } from './persistentDataStore'
import { defineOwnEnumerableProperty } from './ownEnumerableProperty'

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
const tracked = new WeakMap<Variables, () => Variables>()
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

export function captureVariables(chat: { scriptstate?: unknown }): unknown {
    const state = chat.scriptstate
    if (state === undefined) return undefined
    if (!variableMap(state)) return safeStructuredClone(state)
    if (versions.has(state)) return state
    const draft = drafts.get(state)
    if (draft) return draftVariables(state)
    const capture = tracked.get(state)
    if (capture) return capture()
    let current: VariableCapture | undefined
    const captures = new Set<WeakRef<VariableCapture>>()
    const snapshot = () => {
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
    const nested = new WeakMap<object, object>()
    const watch = (source: object, parent?: string): object => {
        const existing = nested.get(source)
        if (existing) return existing
        const proxy = new Proxy(source, {
            get(target, key) {
                const value = Reflect.get(target, key)
                return typeof key === 'string' && value && typeof value === 'object' && Object.hasOwn(target, key)
                    ? watch(value, parent ?? key) : value
            },
            set(target, key, value) {
                remember(parent ?? key)
                return Reflect.set(target, key, value)
            },
            defineProperty(target, key, descriptor) {
                remember(parent ?? key)
                return Reflect.defineProperty(target, key, descriptor)
            },
            deleteProperty(target, key) {
                remember(parent ?? key)
                return Reflect.deleteProperty(target, key)
            },
        })
        nested.set(source, proxy)
        return proxy
    }
    chat.scriptstate = watch(state)
    tracked.set(chat.scriptstate as Variables, snapshot)
    return snapshot()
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
        if (old === next || (old && next && typeof next === 'object' && JSON.stringify(old) === JSON.stringify(next))) continue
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
    draft = false,
): Omit<Chat, 'message'> {
    const metadata = {} as Omit<Chat, 'message'>
    for (const key of Object.keys(conversation) as Array<keyof Chat>) {
        if (key === 'message') continue
        Object.defineProperty(metadata, key, {
            configurable: true,
            enumerable: true,
            value: draft && key === 'scriptstate' && variableMap(conversation.scriptstate)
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
    const shell = {} as MetadataOnlySelectedConversation
    const metadata = cloneConversationMetadata(conversation)
    for (const key of Object.keys(metadata) as Array<
        keyof Omit<Chat, 'message'>
    >) {
        Object.defineProperty(shell, key, {
            configurable: true,
            enumerable: true,
            value: metadata[key],
            writable: true,
        })
    }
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
