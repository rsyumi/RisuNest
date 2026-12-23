import isEqual from 'lodash/isEqual'
import { v4 } from 'uuid'
import type { Chat, Message } from './storage/database.svelte'
import { safeStructuredClone } from './safeStructuredClone'
import { toAbsoluteIndex, toWindowIndex } from './process/historyWindowIndex'

export type MessageSnapshot = Omit<Message, 'responseVariants'>
export interface ResponseVariantSet {
    groupId: string
    selectedId: string
    candidates: { id: string; messages: MessageSnapshot[] }[]
}

export function snapshotResponse(messages: readonly Message[]): MessageSnapshot[] {
    return messages.map((message) => {
        const { responseVariants: _variants, ...snapshot } = message
        return safeStructuredClone(snapshot)
    })
}

// A user can delete individual rows of a response. Only the contiguous surviving
// members before its carrier belong to it. The carrier itself uses the group ID.
function responseProjection(
    messages: readonly Message[], carrier: number, selected: readonly MessageSnapshot[], from = 0,
) {
    let start = carrier
    let member = selected.length - 1
    for (let i = member - 1; i >= 0 && start > from; i--) {
        const row = messages[start - 1]
        if (row.responseVariants) break
        const expected = selected[i]
        // Older imports can lack an ID, or gain one only on the live row.
        const matches = row.chatId && expected.chatId
            ? row.chatId === expected.chatId && row.role === expected.role
            : isEqual({ ...row, chatId: undefined }, { ...expected, chatId: undefined })
        if (!matches) continue
        start--
        member = i
    }
    return { start, member }
}

export function responseRange(messages: readonly Message[]): { start: number; end: number } | null {
    let end = messages.length
    while (end && (messages[end - 1].isComment || messages[end - 1].disabled)) end--
    if (!end || messages[end - 1].role !== 'char') return null
    const carrier = messages[end - 1]
    const selected = carrier.responseVariants?.candidates.find(
        (candidate) => candidate.id === carrier.responseVariants?.selectedId,
    )
    const start = selected ? responseProjection(messages, end - 1, selected.messages).start : end - 1
    return { start, end }
}

export function captureResponseVariants(
    messages: readonly Message[],
    createId: () => string,
): ResponseVariantSet {
    const carrier = messages.at(-1)!
    const current = snapshotResponse(messages)
    if (carrier.responseVariants) {
        const variants = safeStructuredClone(carrier.responseVariants)
        const selected = variants.candidates.find((candidate) => candidate.id === variants.selectedId)
        if (!selected) throw new Error('Response candidate selection is invalid')
        selected.messages = current
        return variants
    }
    const id = createId()
    return { groupId: carrier.chatId || createId(), selectedId: id, candidates: [{ id, messages: current }] }
}

export function projectResponseVariant(variants: ResponseVariantSet, selectedId: string): Message[] {
    const candidate = variants.candidates.find((candidate) => candidate.id === selectedId)
    if (!candidate?.messages.length) throw new Error('Response candidate is empty or unavailable')
    const messages: Message[] = snapshotResponse(candidate.messages)
    messages[messages.length - 1].chatId = variants.groupId
    messages[messages.length - 1].responseVariants = { ...variants, selectedId }
    return messages
}

/** Whether a message is one the response arrows can act on. */
export function isShownReply(message: Message): boolean {
    return message.role === 'char' && !message.isComment && !message.disabled
}

/** A row of the former response that stays as another message gets an ID and candidates of its own. */
export function apartFrom(former: readonly Message[], row: Message, createId: () => string): Message {
    if (!row.chatId || !former.some(message => message.chatId === row.chatId)) return row
    const copy = { ...safeStructuredClone(row), chatId: createId() }
    if (copy.responseVariants) copy.responseVariants.groupId = copy.chatId
    return copy
}

/** Adds a generated response to the candidates of the one it replaces and selects it. Null when it shows no text. */
export function addResponseCandidate(
    variants: ResponseVariantSet, generated: readonly Message[], createId: () => string,
): Message[] | null {
    if (!generated.some(message => isShownReply(message) && message.data.length > 0)) return null
    generated = generated.map((row, index) => {
        // The last message of a candidate shows the group ID, so a copy before it needs one of its own.
        if (index < generated.length - 1 && row.chatId === variants.groupId) row = { ...row, chatId: createId() }
        const { responseVariants: copy, ...message } = row
        if (copy?.groupId !== variants.groupId) return row
        // Someone put a copy of the former response back. Only candidates that changed in it are new.
        for (const candidate of copy.candidates) {
            if (candidate.id !== copy.selectedId && !holdsCandidate(variants, candidate.messages)) {
                variants.candidates.push({ id: createId(), messages: snapshotResponse(candidate.messages) })
            }
        }
        return message
    })
    if (!responseRange(generated)) return null
    // A script can add messages after a reply with several choices. Each choice stays, followed by those messages.
    const choices = generated.findLastIndex(row => row.responseVariants && isShownReply(row))
    const range = responseRange(choices < 0 ? generated : generated.slice(0, choices + 1))!
    const added = captureResponseVariants(generated.slice(range.start, range.end), createId)
    for (const candidate of added.candidates) {
        variants.candidates.push({
            id: createId(),
            messages: snapshotResponse([
                ...generated.slice(0, range.start),
                ...candidate.messages,
                ...generated.slice(range.end),
            ]),
        })
    }
    variants.selectedId = variants.candidates[variants.candidates.length - added.candidates.length].id
    return projectResponseVariant(variants, variants.selectedId)
}

export function precomputedResponseVariants(message: Message, values: readonly string[]): Message {
    if (values.length < 2) return message
    const groupId = message.chatId ?? message.generationInfo?.generationId ?? 'response'
    const candidates = values.map((data, index) => ({
        id: `${groupId}:${index}`,
        messages: snapshotResponse([{ ...message, data }]),
    }))
    return { ...message, responseVariants: { groupId, selectedId: candidates[0].id, candidates } }
}

export interface RerollRecovery {
    attemptId: string
    phase: 'prepared' | 'generating'
    startIndex: number
    anchorId?: string
    original: Message[]
    responseCount: number
    // Latest owned writes let recovery retain independently edited plugin output.
    outputs: Record<string, Message>
    firstOutput?: { id: string; offset: number }
    /** Independent rows that a plugin inserted after the response began. */
    followingIds?: string[]
}

export function trackRerollOutput(chat: Chat, message: Message, index?: number, previousId?: string): void {
    const recovery = chat.rerollRecovery
    if (recovery?.phase === 'generating' && message.chatId) {
        if (!recovery.firstOutput && Object.keys(recovery.outputs).length === 0) {
            // Rows that came or went before the anchor since the reroll began have moved the start.
            const anchor = uniqueMessageIndex(chat.message, recovery.anchorId)
            if (anchor >= 0) recovery.startIndex = toAbsoluteIndex(chat, anchor + 1)
            const position = index ?? toAbsoluteIndex(chat, chat.message.length)
            recovery.firstOutput = { id: message.chatId, offset: Math.max(0, position - recovery.startIndex) }
        } else if (previousId && previousId !== message.chatId && recovery.firstOutput?.id === previousId) {
            // A non-streaming continuation gives the same reply a new generation ID.
            recovery.firstOutput.id = message.chatId
        }
        if (index !== undefined && recovery.firstOutput?.id === message.chatId) {
            recovery.startIndex = Math.max(0, index - recovery.firstOutput.offset)
        }
        // A continuation of a row that someone edited holds their text. The record keeps the text from before the edit,
        // so a recovery does not take the row for its own.
        const row = index === undefined ? undefined : chat.message[toWindowIndex(chat, index)]
        const written = previousId && row?.chatId === previousId ? row
            : chat.message[uniqueMessageIndex(chat.message, previousId)]
        const recorded = previousId ? recovery.outputs[previousId] : undefined
        if (!written || isOwnedOutput(recovery, written)) recovery.outputs[message.chatId] = safeStructuredClone(message)
        else if (recorded) recovery.outputs[message.chatId] = recorded
    }
}

/**
 * Conversation metadata whose record of a running reroll takes over the changes that the reroll itself made to its
 * rows, as its output scripts do. A row that someone edited before keeps its record, so it still counts as edited.
 */
export function withOwnRerollWrites<T extends { rerollRecovery?: unknown }>(
    metadata: T, before: readonly Message[], after: readonly Message[],
): T {
    const recovery = metadata.rerollRecovery as RerollRecovery | undefined
    if (recovery?.phase !== 'generating') return metadata
    const changed: Record<string, Message> = {}
    for (const id of Object.keys(recovery.outputs)) {
        const written = before[uniqueMessageIndex(before, id)]
        const next = after[uniqueMessageIndex(after, id)]
        if (written && next && isOwnedOutput(recovery, written) && !sameStoredMessage(written, next)) {
            changed[id] = safeStructuredClone(next)
        }
    }
    if (!Object.keys(changed).length) return metadata
    return { ...metadata, rerollRecovery: { ...recovery, outputs: { ...recovery.outputs, ...changed } } }
}

function isOwnedOutput(recovery: RerollRecovery, message: Message): boolean {
    const owned = message.chatId ? recovery.outputs[message.chatId] : undefined
    return !!owned && sameStoredMessage(message, owned)
}

function uniqueMessageIndex(messages: readonly Message[], id: string | undefined): number {
    if (!id) return -1
    const first = messages.findIndex(message => message.chatId === id)
    return first >= 0 && messages.findLastIndex(message => message.chatId === id) === first ? first : -1
}

/** Whether the loaded part of the conversation holds the row that marks where the reroll started. */
export function holdsRerollStart(chat: Chat, recovery: RerollRecovery): boolean {
    const first = recovery.firstOutput
    if (!first && !recovery.anchorId) return toWindowIndex(chat, recovery.startIndex) >= 0
    return uniqueMessageIndex(chat.message, first ? first.id : recovery.anchorId) >= (first?.offset ?? 0)
}

export function rerollStart(chat: Chat, recovery: RerollRecovery): number {
    const first = recovery.firstOutput
    if (first) {
        const position = uniqueMessageIndex(chat.message, first.id)
        if (position >= 0) return Math.max(0, position - first.offset)
        return -1
    }
    const anchor = uniqueMessageIndex(chat.message, recovery.anchorId)
    if (anchor >= 0) return anchor + 1
    return Math.min(Math.max(toWindowIndex(chat, recovery.startIndex), 0), chat.message.length)
}

/**
 * The IDs of the rows from the start of the running reroll on, without the independent rows of a plugin.
 * Undefined without a running reroll, and null when no single row marks its start.
 */
export function rerollRows(chat: Chat): (string | undefined)[] | null | undefined {
    const recovery = chat.rerollRecovery
    if (recovery?.phase !== 'generating') return undefined
    if (!recovery.firstOutput && recovery.anchorId && uniqueMessageIndex(chat.message, recovery.anchorId) < 0) return null
    const start = rerollStart(chat, recovery)
    if (start < 0) return null
    const following = new Set(recovery.followingIds)
    return chat.message.slice(start).map(message => message.chatId).filter(id => !following.has(id))
}

/** The recovery with its start where the complete conversation has it now. Rows that came or went before it moved it. */
export function alignRerollStart(messages: readonly Message[], recovery: RerollRecovery): RerollRecovery {
    const first = uniqueMessageIndex(messages, recovery.firstOutput?.id)
    const anchor = first < 0 ? uniqueMessageIndex(messages, recovery.anchorId) : -1
    const startIndex = first >= 0 ? Math.max(0, first - recovery.firstOutput!.offset)
        : anchor >= 0 ? anchor + 1 : recovery.startIndex
    return startIndex === recovery.startIndex ? recovery : { ...recovery, startIndex }
}

export function rerollProtectedIndexes(messages: readonly Message[], recovery: RerollRecovery, replyIndex: number): number[] {
    const first = recovery.firstOutput
    const firstIndex = uniqueMessageIndex(messages, first?.id)
    const start = firstIndex >= 0 ? firstIndex - first.offset
        : replyIndex >= 0 ? Math.min(recovery.startIndex, replyIndex) : recovery.startIndex
    const following = new Set(recovery.followingIds)
    const indexes: number[] = []
    for (let index = Math.max(0, start); index < messages.length; index++) {
        if (!following.has(messages[index].chatId)) indexes.push(index)
    }
    return indexes
}

/** Setter ranges are in application order. The protected response stays contiguous across each edit. */
export function rerollAfterPluginRanges(
    recovery: RerollRecovery,
    ranges: readonly { start: number; before: readonly Message[]; messages: readonly Message[] }[],
): RerollRecovery {
    if (!ranges.length) return recovery
    let start = recovery.startIndex
    const following = new Set(recovery.followingIds)
    for (const range of ranges) {
        if (range.before.length === range.messages.length &&
            range.before.every((row, index) => row.chatId === range.messages[index].chatId)) continue
        const previous = new Set<string>()
        for (const row of range.before) {
            if (row.chatId && following.delete(row.chatId)) previous.add(row.chatId)
        }
        if (range.start + range.before.length <= start) {
            start += range.messages.length - range.before.length
        } else if (range.start >= start) {
            const existing = new Set(range.before.map(row => row.chatId))
            for (const row of range.messages) {
                if (row.chatId && (!existing.has(row.chatId) || previous.has(row.chatId))) following.add(row.chatId)
            }
        }
    }
    if (start === recovery.startIndex && following.size === (recovery.followingIds?.length ?? 0)
        && (recovery.followingIds ?? []).every(id => following.has(id))) return recovery
    return { ...recovery, startIndex: start, followingIds: [...following] }
}

/** A message and its record can come from the store with their fields in another order. */
function sameStoredMessage(left: Message, right: Message): boolean {
    return isEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)))
}

/** Whether two rows differ at most in their ID and their candidates. */
function sameContent(left: Message, right: Message): boolean {
    const content = (message: Message) => ({ ...message, chatId: undefined, responseVariants: undefined })
    return left.data === right.data && sameStoredMessage(content(left), content(right))
}

function holdsCandidate(variants: ResponseVariantSet | undefined, messages: readonly Message[]): boolean {
    return !!variants?.candidates.some(candidate => candidate.messages.length === messages.length
        && candidate.messages.every((row, index) => sameContent(row, messages[index])))
}

/** Whether a shown row is a row from before the reroll that someone put back, also under another ID or without its candidates. */
function isPutBack(shown: Message, original: Message): boolean {
    return sameContent(shown, original)
        && (shown.responseVariants?.candidates ?? []).every(({ messages }) => holdsCandidate(original.responseVariants, messages))
}

/** Whether the messages already hold the finished reroll as a further candidate of the former response. */
function holdsFinishedReroll(messages: readonly Message[], recovery: RerollRecovery): boolean {
    const former = recovery.original[recovery.responseCount - 1]?.responseVariants
    return !!former && messages.some(({ responseVariants: shown }) =>
        shown?.groupId === former.groupId && shown.candidates.length > former.candidates.length)
}

/**
 * The messages after an interrupted reroll. An unchanged partial reply gives way to the former response.
 * One that someone edited stays the current response beside the former one, and a finished reroll stays as it is.
 * When the first row of the reply is gone, its other rows count as edited, and the former response returns after the
 * row before the reply, or at its recorded position when that row is gone too.
 */
export function recoverRerollMessages(chat: Chat): Message[] {
    const recovery = chat.rerollRecovery
    if (!recovery || recovery.phase === 'prepared' || holdsFinishedReroll(chat.message, recovery)) return chat.message
    let start = rerollStart(chat, recovery)
    let cut = start < 0
    if (start < 0 && recovery.firstOutput) {
        // Older checkpoints kept the ID from before a continuation. Recover only
        // when another recorded output uniquely occupies its saved position.
        const first = recovery.firstOutput
        const savedStart = toWindowIndex(chat, recovery.startIndex)
        const position = savedStart + first.offset
        const id = chat.message[position]?.chatId
        if (id && recovery.outputs[id]?.chatId === id && uniqueMessageIndex(chat.message, id) === position &&
            !chat.message.some(message => message.chatId === first.id)) {
            start = savedStart
            // A continuation holds the text it continued. Another row only moved up when the first one was removed.
            cut = !recovery.outputs[id].data.startsWith(recovery.outputs[first.id]?.data ?? '')
        }
    }
    if (start < 0) start = rerollStart(chat, { ...recovery, firstOutput: undefined })
    const original = safeStructuredClone(recovery.original)
    const former = original.slice(0, recovery.responseCount)
    const formerIds = new Set(former.flatMap(row => row.chatId || []))
    // The former response left the chat when the reroll began, so its rows before the reply are a copy too.
    while (start > 0 && formerIds.has(chat.message[start - 1].chatId) && chat.message[start - 1].chatId !== recovery.anchorId) start--
    // While the first row of the reply is there, an equal row under an ID of its own is another message.
    const withoutPutBack = (shown: readonly Message[], copies: readonly Message[]) => {
        const rest = [...shown]
        for (const copy of copies) {
            const index = rest.findIndex(row => (cut || !copy.chatId || row.chatId === copy.chatId) && isPutBack(row, copy))
            if (index >= 0) rest.splice(index, 1)
        }
        return rest
    }
    let rows = withoutPutBack(chat.message.slice(start), original.slice(recovery.responseCount))
    // A copy of the former response that someone edited stays whole.
    const rest = withoutPutBack(rows, former)
    if (!rest.some(row => row.chatId && formerIds.has(row.chatId))) rows = rest
    // A row after the response that someone changed meanwhile stays as it is now.
    const trailing = original.slice(recovery.responseCount)
        .filter(row => !row.chatId || !rows.some(shown => shown.chatId === row.chatId))
    const following = new Set(recovery.followingIds?.filter(id => !formerIds.has(id)))
    const isOutput = (message: Message) => !!message.chatId && !following.has(message.chatId)
        && (message.chatId === recovery.firstOutput?.id || !!recovery.outputs[message.chatId] || formerIds.has(message.chatId))
    if (former.at(-1)?.role === 'char' && rows.some(row => isOutput(row) && (cut || !isOwnedOutput(recovery, row)))) {
        const end = rows.findLastIndex(row => isOutput(row) && isShownReply(row)) + 1
        const reply = rows.slice(0, end).filter(row => !row.chatId || !following.has(row.chatId))
        const kept = addResponseCandidate(captureResponseVariants(former, v4), reply, v4)
        if (kept) return [
            ...chat.message.slice(0, start), ...kept, ...trailing,
            ...rows.filter((row, index) => index >= end || !reply.includes(row)).map(row => apartFrom(former, row, v4)),
        ]
    }
    return [...chat.message.slice(0, start), ...former, ...trailing, ...rows.filter(row => !isOwnedOutput(recovery, row))
        .map(row => apartFrom(former, row, v4))]
}

/** Synchronize the selected response when an earlier message is edited. */
export function responseEditReplacement(
    messages: readonly Message[],
    index: number,
    updated: Message,
): Message[] {
    for (let end = index; end < messages.length; end++) {
        if (end > index && messages[end].role === 'user' && !messages[end].isComment) break
        const source = end === index ? updated : messages[end]
        const variants = source.responseVariants
        if (!variants) continue
        const selected = variants.candidates.find((candidate) => candidate.id === variants.selectedId)
        if (!selected?.messages.length || index < end - selected.messages.length + 1) continue
        const { start, member } = responseProjection(messages, end, selected.messages, index)
        if (start !== index) continue
        const replacement = safeStructuredClone(messages.slice(index, end + 1))
        replacement[0] = safeStructuredClone(updated)
        const carrier = replacement.at(-1)!
        carrier.responseVariants = safeStructuredClone(variants)
        const snapshot = carrier.responseVariants.candidates.find(
            (candidate) => candidate.id === variants.selectedId,
        )!
        snapshot.messages[member] = snapshotResponse([updated])[0]
        return replacement
    }
    return [updated]
}
