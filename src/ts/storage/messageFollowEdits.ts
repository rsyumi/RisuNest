import isEqual from 'lodash/isEqual'

import { safeStructuredClone } from '../safeStructuredClone'
import type { Message } from './database.svelte'

type Fields = Record<string, unknown>

function usableId(id: unknown): id is string {
    return typeof id === 'string' && id.length > 0
}

/** The fields `draft` holds differently from `base`, including the ones it removed. */
export function changedMessageFields(base: Readonly<Message>, draft: Readonly<Message>): string[] {
    const before = base as unknown as Fields
    const after = draft as unknown as Fields
    const keys: string[] = []
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        if (!isEqual(before[key], after[key])) keys.push(key)
    }
    return keys
}

/** A copy of `current` that holds the fields named in `keys` as `draft` holds them. */
export function withMessageFields(
    current: Readonly<Message>,
    draft: Readonly<Message>,
    keys: Iterable<string>,
): Message {
    const message = safeStructuredClone(current) as unknown as Fields
    const source = draft as unknown as Fields
    for (const key of keys) {
        if (Object.hasOwn(source, key)) message[key] = safeStructuredClone(source[key])
        else delete message[key]
    }
    return message as unknown as Message
}

/**
 * Whether `result` keeps every message of `started` with its ID and in its order, with new
 * messages only at the end. Such a result can be applied to a conversation that changed
 * meanwhile, message by message.
 */
export function hasFollowShape(started: readonly Message[], result: readonly Message[]): boolean {
    if (result.length < started.length) return false
    for (let index = 0; index < started.length; index++) {
        if (started[index].chatId !== result[index].chatId) return false
    }
    return true
}

/**
 * Finds where the messages of `started` are in `current`. A message whose ID names one message
 * in both lists is found by that ID. Any other message is found only at its own position, while
 * both lists hold the same IDs in the same order and that message is unchanged. When `started`
 * is a window of the conversation, `offset` is where it began and `current` from there on is
 * the list its positions are compared with.
 */
export function createFollowLocator(
    started: readonly Message[],
    current: readonly Message[],
    offset = 0,
): (index: number) => number | null {
    const positions = (messages: readonly Message[]) => {
        const result = new Map<string, number>()
        messages.forEach((message, position) => {
            const id = message.chatId
            if (usableId(id)) result.set(id, result.has(id) ? -1 : position)
        })
        return result
    }
    let ids: { started: Map<string, number>, current: Map<string, number> } | undefined
    let aligned: boolean | undefined
    return (index) => {
        const message = started[index]
        if (!message) return null
        ids ??= { started: positions(started), current: positions(current) }
        const id = message.chatId
        if (usableId(id) && ids.started.get(id)! >= 0) {
            const found = ids.current.get(id)
            if (found === undefined) return null
            if (found >= 0) return found
        }
        aligned ??= started.length === current.length - offset &&
            started.every((entry, position) => entry.chatId === current[offset + position].chatId)
        const candidate = current[offset + index]
        return aligned && (candidate === message || isEqual(candidate, message)) ? offset + index : null
    }
}

export interface FollowEdit {
    /** The message's position in the list the edits started from. */
    index: number
    draft: Message
    keys: readonly string[]
}

export interface FollowEdits {
    edits: FollowEdit[]
    appended: Message[]
}

/** The field edits and added messages that turn `started` into the follow-shaped `result`. */
export function collectFollowEdits(started: readonly Message[], result: readonly Message[]): FollowEdits {
    const edits: FollowEdit[] = []
    for (let index = 0; index < started.length; index++) {
        const keys = changedMessageFields(started[index], result[index])
        if (keys.length > 0) edits.push({ index, draft: result[index], keys })
    }
    return { edits, appended: result.slice(started.length) }
}

export interface FollowReplacement {
    index: number
    message: Message
}

/**
 * The messages of `current` that `edits` change, by position in `current` and in its order.
 * An edit whose message is no longer found is left out.
 */
export function resolveFollowEdits(
    started: readonly Message[],
    current: readonly Message[],
    edits: readonly FollowEdit[],
    offset = 0,
): FollowReplacement[] {
    const locate = createFollowLocator(started, current, offset)
    const replacements: FollowReplacement[] = []
    for (const edit of edits) {
        const index = locate(edit.index)
        if (index === null) continue
        const message = withMessageFields(current[index], edit.draft, edit.keys)
        if (!isEqual(message, current[index])) replacements.push({ index, message })
    }
    return replacements.sort((left, right) => left.index - right.index)
}

export interface FollowRange<Position> {
    position: Position
    deleteCount: number
    messages: Message[]
}

/**
 * Ranges that replace the given messages of `current` and add `appended` after its last message.
 * Ranges that keep the message count stay separate; with added messages, one range runs from the
 * first replacement to the end.
 */
export function followRanges<Position>(
    current: readonly Message[],
    replacements: readonly FollowReplacement[],
    appended: readonly Message[],
    positionAt: (index: number) => Position,
): FollowRange<Position>[] {
    if (appended.length > 0) {
        const start = replacements[0]?.index ?? current.length
        const messages = current.slice(start)
        for (const replacement of replacements) messages[replacement.index - start] = replacement.message
        for (const message of appended) messages.push(message)
        return [{ position: positionAt(start), deleteCount: current.length - start, messages }]
    }
    const ranges: FollowRange<Position>[] = []
    for (let first = 0; first < replacements.length;) {
        let end = first + 1
        while (end < replacements.length && replacements[end].index === replacements[end - 1].index + 1) end += 1
        ranges.push({
            position: positionAt(replacements[first].index),
            deleteCount: end - first,
            messages: replacements.slice(first, end).map((replacement) => replacement.message),
        })
        first = end
    }
    return ranges
}
