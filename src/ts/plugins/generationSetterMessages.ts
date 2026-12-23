import type { Message } from '../storage/database.svelte'
import { PluginReadBaselineError, pluginMessageDigest, pluginMessageIdDigest, type PluginMessageBaseline, type PluginMessageFingerprints } from './pluginReadBaselines'

export interface GenerationSetterRange {
    start: number
    before: Message[]
    messages: Message[]
    anchor?: Message
    head?: boolean
    anchorBefore?: boolean
    compound?: boolean
}

export interface GenerationSetterPlan {
    ranges: GenerationSetterRange[]
    /** The submitted rows as the plugin holds them, with the IDs under which they are stored. */
    rows: PluginMessageFingerprints
}

type Digests = ArrayLike<number>

/** The row is no longer in the conversation. */
const GONE = -1
/** Whether the row is still in the conversation cannot be told. */
const UNPROVEN = -2
/** An earlier save of the plugin removed the row. */
const REMOVED = -3

function indexes(ids: Digests) {
    const result = new Map<number, number>()
    for (let index = 0; index < ids.length; index++) if (ids[index] >= 0) result.set(ids[index], result.has(ids[index]) ? -1 : index)
    return result
}

/** The matched rows that enclose each row, as positions in the other list. */
function enclosing(matched: Int32Array, end: number) {
    const following = new Int32Array(matched.length)
    let next = end
    for (let index = matched.length - 1; index >= 0; index--) {
        following[index] = next
        if (matched[index] >= 0) next = matched[index]
    }
    return (index: number, previous: number) => following[index] > previous ? following[index] : end
}

/**
 * Finds each row in another list: by its ID, and without a usable ID by its content between the
 * rows around it. Elsewhere, content identifies a row only when no other row has it.
 */
function matchRows(ids: Digests, contents: Digests, otherIds: Digests, otherContents: (index: number) => readonly number[]) {
    const own = indexes(ids), others = indexes(otherIds)
    const matched = new Int32Array(ids.length).fill(GONE)
    const taken = new Set<number>()
    const open: number[] = []
    for (let index = 0; index < ids.length; index++) {
        const other = own.get(ids[index]) === index ? others.get(ids[index]) : -1
        if (other === undefined) continue
        if (other >= 0) {
            matched[index] = other
            taken.add(other)
        } else open.push(index)
    }
    if (!open.length) return { matched, taken, open }
    const places = new Map<number, { rows: number[]; start: number }>()
    for (let other = 0; other < otherIds.length; other++) {
        if (taken.has(other)) continue
        for (const content of otherContents(other)) {
            const place = places.get(content)
            if (place) place.rows.push(other)
            else places.set(content, { rows: [other], start: 0 })
        }
    }
    const end = enclosing(matched, otherIds.length)
    let cursor = 0, previous = -1
    const missing: number[] = []
    for (const index of open) {
        for (; cursor < index; cursor++) if (matched[cursor] >= 0) previous = matched[cursor]
        const place = places.get(contents[index])
        if (place) {
            while (taken.has(place.rows[place.start])) place.start++
            const before = end(index, previous)
            let other = -1
            for (let at = place.start; at < place.rows.length && other < 0; at++) {
                const row = place.rows[at]
                if (row > previous && row < before && !taken.has(row)) other = row
            }
            if (other < 0) {
                const rest = place.rows.slice(place.start).filter(row => !taken.has(row))
                if (rest.length === 1) other = rest[0]
            }
            if (other >= 0) {
                matched[index] = other
                taken.add(other)
                continue
            }
        }
        missing.push(index)
    }
    return { matched, taken, open: missing }
}

/** An edited row without a usable ID is the row that stood between the same rows. */
function matchEdited({ matched, taken, open }: ReturnType<typeof matchRows>, ids: Digests, otherIds: Digests) {
    const end = enclosing(matched, otherIds.length)
    let cursor = 0, previous = -1
    for (const index of open) {
        for (; cursor < index; cursor++) if (matched[cursor] >= 0) previous = matched[cursor]
        for (let other = previous + 1, before = end(index, previous); other < before; other++) {
            if (taken.has(other) || otherIds[other] !== ids[index]) continue
            matched[index] = other
            taken.add(other)
            break
        }
    }
    return matched
}

/** Resolve submitted changes against the current owner, preserving untouched rows and intervening writes. */
export function planGenerationSetterRanges(
    baseline: PluginMessageBaseline | undefined,
    submitted: readonly Message[],
    current: readonly Message[],
    protectedIndexes: ReadonlySet<number>,
    positionalProof: (index: number) => boolean = () => false,
): GenerationSetterPlan {
    const digests: (number | undefined)[] = []
    const currentDigest = (index: number) => digests[index] ??= pluginMessageDigest(current[index])
    // A plugin that read a row without an ID still holds it without one after the store gave it an ID.
    const currentContents = (index: number) => {
        const { chatId, ...content } = current[index]
        return chatId ? [currentDigest(index), pluginMessageDigest(content), pluginMessageDigest({ ...content, chatId: undefined })]
            : [currentDigest(index)]
    }
    const nextIds = Float64Array.from(submitted, row => pluginMessageIdDigest(row.chatId))
    const nextDigests = Float64Array.from(submitted, row => pluginMessageDigest(row))
    const liveIds = Float64Array.from(current, row => pluginMessageIdDigest(row.chatId))
    const next = indexes(nextIds), live = indexes(liveIds)

    const locate = (rows: PluginMessageFingerprints): Int32Array => {
        const { storedIds, ids, gone } = rows
        const known = storedIds ? ids.map((id, index) => storedIds.get(index) ?? id) : ids
        if (gone) {
            const held = [...ids.keys()].filter(index => !gone.has(index))
            const places = locate({ ids: Float64Array.from(held, index => known[index]), digests: Float64Array.from(held, index => rows.digests[index]) })
            const all = new Int32Array(ids.length).fill(GONE)
            held.forEach((row, index) => { all[row] = places[index] })
            return all
        }
        const found = matchRows(known, rows.digests, liveIds, currentContents)
        const { matched, taken } = found
        const end = enclosing(matched, current.length)
        let cursor = 0, previous = -1
        const free = (from: number, to: number) => {
            const result: number[] = []
            for (let index = from; index < to; index++) if (!taken.has(index) && !protectedIndexes.has(index)) result.push(index)
            return result
        }
        for (let at = 0; at < found.open.length;) {
            const index = found.open[at]
            if (index < current.length && !taken.has(index) && (known[index] < 0 || known[index] === liveIds[index]) && positionalProof(index)) {
                matched[index] = index
                taken.add(index)
                at++
                continue
            }
            for (; cursor < index; cursor++) if (matched[cursor] >= 0) previous = matched[cursor]
            // Rows that both changed and got an ID keep their place when the rows around them did.
            let last = index
            while (found.open[at + last - index + 1] === last + 1) last++
            const before = end(last, previous)
            const candidates = free(previous + 1, before)
            const enclosed = (index === 0 || matched[index - 1] >= 0) && last + 1 < known.length && matched[last + 1] === before
            for (let row = index; row <= last; row++) {
                if (enclosed && candidates.length === last - index + 1) {
                    matched[row] = candidates[row - index]
                    taken.add(matched[row])
                } else if (candidates.length) matched[row] = UNPROVEN
            }
            at += last - index + 1
        }
        return matched
    }
    const align = (ids: Digests, contents: Digests, rows: PluginMessageFingerprints) => {
        const found = matchRows(ids, contents, rows.ids, index => [rows.digests[index]])
        return { matched: matchEdited(found, ids, rows.ids), edited: new Set(found.open) }
    }
    const compare = (rows: PluginMessageFingerprints) => ({ rows, ...align(nextIds, nextDigests, rows), places: locate(rows) })
    // A list without a baseline is the whole conversation as the plugin wants it.
    const read = compare(baseline?.known ?? { ids: liveIds, digests: Float64Array.from(current, (_, index) => currentDigest(index)) })
    const saved = baseline?.saved && compare(baseline.saved)
    // A row that only the last save had proves that the list is not an older copy of the read.
    const fromSave = !!saved && baseline.copy && submitted.some((_, index) => {
        if (saved.matched[index] < 0 || saved.edited.has(index)) return false
        const row = read.matched[index]
        return row < 0 || read.edited.has(index)
            || saved.rows.digests[saved.matched[index]] === nextDigests[index] && read.rows.digests[row] !== nextDigests[index]
    })
    if (saved && !fromSave) saved.edited.forEach(index => {
        // The row can as well be a new one of an older copy, unless it continues the text of the saved row.
        const row = current[saved.places[saved.matched[index]]], message = submitted[index]
        if (row?.role !== message.role || !String(message.data).startsWith(row.data)) saved.matched[index] = GONE
    })
    const lists = fromSave ? [saved!] : saved && baseline.copy ? [saved, read] : [read]
    if (saved && !fromSave && read.places.some(place => place < 0)) {
        // The plugin's own save since that read knows what became of the row.
        const later = align(read.rows.ids, read.rows.digests, saved.rows).matched
        read.places.forEach((place, row) => {
            if (place < 0) read.places[row] = later[row] < 0 ? REMOVED : saved.places[later[row]]
        })
    }

    const changes = new Map<number, Message>()
    const inserts = new Map<number, Message[]>()
    const kept = new Set<number>()
    const rows: PluginMessageFingerprints = { ids: nextIds, digests: nextDigests }
    const storedAs = (index: number, id: number) => {
        if (id >= 0 && (id !== nextIds[index] || next.get(id) !== index)) (rows.storedIds ??= new Map()).set(index, id)
    }
    // Two submitted rows never stand for one stored row; the better proof decides, then the later list.
    const chosen: (typeof read | undefined)[] = []
    const claimed = new Set<number>()
    for (const edited of [false, true]) for (const list of lists) {
        list.matched.forEach((row, index) => {
            const place = list.places[row]
            if (row < 0 || chosen[index] || list.edited.has(index) !== edited || place === UNPROVEN || claimed.has(place)) return
            chosen[index] = list
            if (place >= 0) claimed.add(place)
        })
    }
    const placed = new Int32Array(submitted.length).fill(GONE)
    const added: number[] = []
    submitted.forEach((message, index) => {
        const unique = next.get(nextIds[index]) === index
        const list = chosen[index] ?? lists.find(({ matched, places }) => places[matched[index]] === UNPROVEN)
        if (list) {
            const row = list.matched[index], place = list.places[row]
            const unchanged = lists.some(({ matched, places, rows }) =>
                places[matched[index]] === place && rows.digests[matched[index]] === nextDigests[index])
            if (place >= 0) {
                placed[index] = place
                kept.add(place)
                const chatId = unique ? message.chatId : current[place].chatId
                if (!unchanged) changes.set(place, unique ? message : { ...message, chatId: chatId || crypto.randomUUID() })
                storedAs(index, pluginMessageIdDigest((changes.get(place) ?? current[place]).chatId))
                return
            }
            if (!unchanged && place === UNPROVEN) throw new PluginReadBaselineError('stale')
            if (unchanged || place === GONE) {
                // An edit of a row that another writer removed has no place.
                if (!unchanged) nextDigests[index] = list.rows.digests[row]
                if (place !== UNPROVEN) (rows.gone ??= new Set()).add(index)
                storedAs(index, list.rows.storedIds?.get(row) ?? -1)
                return
            }
        }
        const present = unique ? live.get(nextIds[index]) : undefined
        if (present !== undefined && present >= 0) {
            // The plugin has the row from elsewhere, for example from a query.
            if (!protectedIndexes.has(present) && currentDigest(present) !== nextDigests[index]) changes.set(present, message)
            placed[index] = present
            kept.add(present)
            return
        }
        added.push(index)
    })

    let cursor = 0, anchor = -1
    for (const [order, index] of added.entries()) {
        for (; cursor < index; cursor++) if (placed[cursor] >= 0) anchor = placed[cursor]
        let after = anchor
        if (after < 0 && index > order) {
            // Every row before it is gone. It stays before the next row that is left, or goes to the end.
            const following = placed.findIndex((place, row) => row > index && place >= 0)
            after = following < 0 ? current.length - 1 : placed[following] - 1
            if (following < 0) while (protectedIndexes.has(after)) after--
        }
        // The rows of a response stay together, so a row between them goes behind them.
        if (protectedIndexes.has(after)) while (protectedIndexes.has(after + 1)) after++
        const message = submitted[index]
        const isNew = next.get(nextIds[index]) === index && !live.has(nextIds[index])
        const row = isNew ? message : { ...message, chatId: crypto.randomUUID() }
        const group = inserts.get(after)
        if (group) group.push(row)
        else inserts.set(after, [row])
        storedAs(index, pluginMessageIdDigest(row.chatId))
    }

    const removed = new Set<number>()
    const known = fromSave ? saved! : read
    const present = new Set(known.matched)
    known.places.forEach((place, index) => {
        if (place === UNPROVEN && !present.has(index)) throw new PluginReadBaselineError('stale')
        if (place >= 0 && !kept.has(place) && !protectedIndexes.has(place)) removed.add(place)
    })

    // The rows that the plugin reordered take each other's places; other rows keep theirs.
    const reordered = (list: typeof read) => {
        const order = Array.from(placed, (place, index) => ({ place, row: list.matched[index] }))
            .filter(({ place, row }) => place >= 0 && list.places[row] === place && !protectedIndexes.has(place))
        const sorted = [...order].sort((a, b) => a.row - b.row)
        const first = order.findIndex((entry, index) => entry !== sorted[index])
        if (first < 0) return undefined
        let last = order.length - 1
        while (order[last] === sorted[last]) last--
        return order.slice(first, last + 1).map(entry => entry.place)
    }
    const moved = lists.length > 1 ? reordered(read) && reordered(saved!) : reordered(known)
    const source = new Map<number, number>()
    if (moved) [...moved].sort((a, b) => a - b).forEach((place, index) => source.set(place, moved[index]))
    const moveStart = moved ? Math.min(...source.keys()) : current.length
    const moveEnd = moved ? Math.max(...source.keys()) + 1 : 0

    const ranges: GenerationSetterRange[] = []
    let offset = 0
    const emit = (start: number, end: number, messages: Message[], compound = false, anchorBefore = false) => {
        ranges.push({ start: start + offset, before: current.slice(start, end), messages,
            anchor: current[anchorBefore ? start - 1 : start], head: start === 0 && end === 0, anchorBefore, compound })
        offset += messages.length - (end - start)
    }
    if (inserts.has(-1)) emit(0, 0, inserts.get(-1)!)
    for (let i = 0; i < current.length; i++) {
        if (i >= moveStart && i < moveEnd && !protectedIndexes.has(i)) {
            const messages: Message[] = []
            const start = i
            for (; i < moveEnd && !protectedIndexes.has(i); i++) {
                const from = source.get(i) ?? i
                if (!removed.has(from)) messages.push(changes.get(from) ?? current[from])
                messages.push(...inserts.get(from) ?? [])
            }
            emit(start, i, messages, true)
            i--
            continue
        }
        if (removed.has(i)) emit(i, i + 1, [])
        else if (changes.has(i)) emit(i, i + 1, [changes.get(i)!])
        if (inserts.has(i)) emit(i + 1, i + 1, inserts.get(i)!, false, true)
    }
    return { ranges, rows }
}
