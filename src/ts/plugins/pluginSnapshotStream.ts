import type { PluginSnapshotBaseline, PluginSnapshotChunk } from './pluginReadBaselines'

/**
 * One piece of a chunk value too large for one frame. A `valueStart` names the chunk, the value
 * follows depth first, and the chunk is complete when its value closes. Nothing else arrives
 * between the pieces of one value.
 */
type ValuePart =
    | { type: 'valueOpen'; kind: 'object' | 'array' | 'string'; key?: string }
    | { type: 'valuePut'; key?: string; value: unknown }
    | { type: 'valueText'; text: string }
    | { type: 'valueClose' }

type PluginSnapshotPart =
    | { type: 'valueStart'; chunk: Record<string, unknown> }
    | (ValuePart & { index: number })

export type PluginSnapshotFrame =
    | PluginSnapshotChunk
    | PluginSnapshotPart
    | { type: 'batch'; chunks: (PluginSnapshotChunk | PluginSnapshotPart)[] }

type Piece = [PluginSnapshotChunk | PluginSnapshotPart, number]

const PART_COST = 64
// The units of the baseline's transfer estimate.
const textCost = (text: string) => 16 + text.length * 2

function isPlainContainer(value: unknown): value is Record<string, unknown> | unknown[] {
    if (!value || typeof value !== 'object') return false
    const prototype = Object.getPrototypeOf(value)
    return Array.isArray(value) ? prototype === Array.prototype : prototype === Object.prototype || prototype === null
}

/** The estimated transfer cost of a value, counted only until it passes `limit`. */
function measure(value: unknown, limit: number): number {
    let total = 0
    const visit = (item: unknown): boolean => {
        total += typeof item === 'string' ? textCost(item) : 16
        if (total > limit) return false
        if (Array.isArray(item) && isPlainContainer(item)) {
            for (let index = 0; index < item.length; index++) if (!visit(item[index])) return false
        } else if (isPlainContainer(item)) {
            for (const key of Object.keys(item)) {
                total += textCost(key)
                if (!visit((item as Record<string, unknown>)[key])) return false
            }
        }
        return true
    }
    visit(value)
    return total
}

function* valueParts(value: unknown, key: string | undefined, maxBytes: number, path: Set<object>): Generator<[ValuePart, number]> {
    const keyCost = key === undefined ? 0 : textCost(key)
    const named = key === undefined ? {} : { key }
    const cost = PART_COST + keyCost + measure(value, maxBytes)
    if (cost <= maxBytes || !(typeof value === 'string' || isPlainContainer(value))) {
        yield [{ type: 'valuePut', ...named, value }, cost]
        return
    }
    if (typeof value === 'string') {
        yield [{ type: 'valueOpen', kind: 'string', ...named }, PART_COST + keyCost]
        const step = Math.max(1, Math.floor((maxBytes - PART_COST - 16) / 2))
        for (let start = 0; start < value.length; start += step) {
            const text = value.slice(start, start + step)
            yield [{ type: 'valueText', text }, PART_COST + textCost(text)]
        }
        yield [{ type: 'valueClose' }, PART_COST]
        return
    }
    if (path.has(value)) throw new TypeError('A plugin snapshot value contains itself')
    path.add(value)
    if (Array.isArray(value)) {
        yield [{ type: 'valueOpen', kind: 'array', ...named }, PART_COST + keyCost]
        for (let index = 0; index < value.length; index++) yield* valueParts(value[index], undefined, maxBytes, path)
    } else {
        yield [{ type: 'valueOpen', kind: 'object', ...named }, PART_COST + keyCost]
        for (const entry of Object.keys(value)) yield* valueParts(value[entry], entry, maxBytes, path)
    }
    path.delete(value)
    yield [{ type: 'valueClose' }, PART_COST]
}

/** The pieces that carry one logical chunk: the chunk itself, or its value in parts when it is too large. */
function* chunkPieces(chunk: PluginSnapshotChunk, cost: number, maxBytes: number): Generator<Piece> {
    if (cost <= maxBytes || !('value' in chunk) || !(typeof chunk.value === 'string' || isPlainContainer(chunk.value))) {
        yield [chunk, cost]
        return
    }
    const { value, ...header } = chunk
    yield [{ type: 'valueStart', chunk: header }, PART_COST + textCost(JSON.stringify(header))]
    let index = 0
    for (const [part, size] of valueParts(value, undefined, maxBytes, new Set())) {
        yield [{ ...part, index: index++ }, size]
    }
}

/**
 * Rebuilds chunks sent in parts. `accept` takes each chunk or part of a frame in order and returns
 * the chunk to apply: an ordinary chunk as it is, or a rebuilt one at its last part. It throws on a
 * part out of order, and `open` is true while a value is incomplete. The iframe bridge runs this
 * function's source, so it uses nothing outside its body.
 */
export function createPluginSnapshotPartDecoder(): {
    readonly open: boolean
    accept(frame: unknown): PluginSnapshotChunk | undefined
} {
    let header: Record<string, unknown> | null = null
    let root: { value: unknown } | null = null
    let index = 0
    const stack: Array<{ kind: string; key: unknown; value: any }> = []
    const valued = ['set', 'arrayPush', 'recordSet', 'characterStart', 'conversationStart', 'message']
    function fail(): never {
        throw new Error('Invalid iframe object stream value part')
    }
    const place = (key: unknown, value: unknown) => {
        const parent = stack[stack.length - 1]
        if (!parent) {
            if (key !== undefined) fail()
            root = { value }
        } else if (parent.kind === 'array' && key === undefined) {
            parent.value.push(value)
        } else if (parent.kind === 'object' && typeof key === 'string') {
            Object.defineProperty(parent.value, key, { value, enumerable: true, configurable: true, writable: true })
        } else {
            fail()
        }
    }
    return {
        get open() { return header !== null },
        accept(frame: any) {
            const type = frame?.type
            if (type !== 'valueStart' && type !== 'valueOpen' && type !== 'valuePut' && type !== 'valueText' && type !== 'valueClose') {
                if (header) fail()
                if (!frame) throw new Error('Invalid iframe object stream chunk')
                return frame
            }
            if (type === 'valueStart') {
                const chunk = frame.chunk
                if (header || !chunk || typeof chunk !== 'object' || !valued.includes(chunk.type) || Object.prototype.hasOwnProperty.call(chunk, 'value')) fail()
                index = 0
                header = chunk
                return undefined
            }
            if (!header || frame.index !== index++) fail()
            if (type === 'valueOpen') {
                if (frame.kind !== 'object' && frame.kind !== 'array' && frame.kind !== 'string') fail()
                stack.push({ kind: frame.kind, key: frame.key, value: frame.kind === 'object' ? {} : frame.kind === 'array' ? [] : '' })
            } else if (type === 'valueText') {
                const top = stack[stack.length - 1]
                if (top?.kind !== 'string' || typeof frame.text !== 'string') fail()
                top.value += frame.text
            } else if (type === 'valuePut') {
                place(frame.key, frame.value)
            } else {
                const top = stack.pop() ?? fail()
                place(top.key, top.value)
            }
            // The value is complete when its outermost part closes.
            if (!root) return undefined
            const chunk = { ...header, value: root.value } as PluginSnapshotChunk
            header = null
            root = null
            return chunk
        },
    }
}

export function createPluginSnapshotStream(
    source: AsyncGenerator<PluginSnapshotChunk>,
    baseline: PluginSnapshotBaseline,
    release: () => Promise<unknown>,
    options: { signal?: AbortSignal; maxChunks?: number; maxBytes?: number } = {},
): ReadableStream<PluginSnapshotFrame> {
    const maxChunks = options.maxChunks ?? 128
    const maxBytes = options.maxBytes ?? 256 * 1024
    let cancelled = false
    let cleanup: Promise<unknown> | undefined
    const check = () => {
        if (cancelled || options.signal?.aborted) throw new DOMException('Plugin snapshot cancelled', 'AbortError')
    }
    const cleanupOnce = () => cleanup ??= Promise.resolve().then(release)
    const frames = (async function* (): AsyncGenerator<PluginSnapshotFrame> {
        let failed = false
        try {
            let chunks: (PluginSnapshotChunk | PluginSnapshotPart)[] = []
            let bytes = 0
            for await (const chunk of source) {
                check()
                // The baseline takes the logical chunk; only the transfer is split.
                for (const [piece, cost] of chunkPieces(chunk, baseline.add(chunk), maxBytes)) {
                    if (chunks.length && (chunks.length >= maxChunks || bytes + cost > maxBytes)) {
                        yield { type: 'batch', chunks }
                        check()
                        chunks = []
                        bytes = 0
                    }
                    if (cost > maxBytes) yield piece
                    else {
                        chunks.push(piece)
                        bytes += cost
                    }
                }
            }
            if (chunks.length) yield { type: 'batch', chunks }
            await cleanupOnce()
            check()
            yield { type: 'provenance', entries: [] }
        } catch (error) {
            failed = true
            throw error
        } finally {
            try { await cleanupOnce() }
            catch (error) { if (!failed) throw error }
        }
    })()
    let closing: Promise<void> | undefined
    const close = () => closing ??= (async () => {
        cancelled = true
        options.signal?.removeEventListener('abort', abort)
        try { await frames.return(undefined) }
        finally { await cleanupOnce() }
    })()
    const abort = () => { void close().catch(() => undefined) }
    options.signal?.addEventListener('abort', abort, { once: true })
    return new ReadableStream<PluginSnapshotFrame>({
        async pull(controller) {
            try {
                check()
                const next = await frames.next()
                check()
                if (next.done) {
                    options.signal?.removeEventListener('abort', abort)
                    controller.close()
                } else {
                    if (next.value.type === 'provenance') next.value.entries = baseline.finish()
                    controller.enqueue(next.value)
                }
            } catch (error) {
                await close().catch(() => undefined)
                controller.error(error)
            }
        },
        cancel: close,
    }, { highWaterMark: 0 })
}
