import { invoke } from '@tauri-apps/api/core'
import { consoleLog, isConsoleLogLevel, type ConsoleLogEntry, type ConsoleLogLevel } from '../consoleLog'
import type { NativeLogEntry } from '../nativeLog'
import { isTauri } from '../platform'
import { joinAbortSignals, untilAborted } from '../abortSignals'
import { isPlainJsonObject, throwIfAborted } from './risunestHostContext'
import type { RisunestScreenContext } from './risunestScreenContext'

// risunestReadAppLog: the error log and the console log of Settings, merged in time order.

export const APP_LOG_DEFAULT_LIMIT = 100
export const APP_LOG_MAX_LIMIT = 1_000
export const APP_LOG_DEFAULT_MAX_BYTES = 16 * 1024
export const APP_LOG_MIN_MAX_BYTES = 1024
export const APP_LOG_MAX_MAX_BYTES = 64 * 1024
// The native ring's capacity, so a read sees all of it. It stays under 1 / NATIVE_TIME_STEP, so the
// entries of one millisecond keep times inside it.
const NATIVE_LOG_RING_ENTRIES = 1_000
const NATIVE_TIME_STEP = 1 / 1024
const QUERY_KEYS = new Set(['after', 'levels', 'sources', 'limit', 'maxBytes', 'signal'])

export interface AppLogEntry {
    tsMs: number
    log: 'error' | 'console'
    level: string
    source: string
    message: string
    /** The message was cut to keep the answer within `maxBytes`. */
    partial?: true
}

export interface AppLogAnswer {
    entries: AppLogEntry[]
    truncated: boolean
}

interface AppLogQuery {
    after: number | null
    levels: ReadonlySet<ConsoleLogLevel> | null
    sources: ReadonlySet<string> | null
    limit: number
    maxBytes: number
    signal: AbortSignal | null
}

const defaultNativeLog = async (): Promise<NativeLogEntry[]> => isTauri
    ? (await invoke('native_log_tail', { limit: NATIVE_LOG_RING_ENTRIES })) as NativeLogEntry[]
    : []

export function createRisunestAppLogReader(context: RisunestScreenContext & {
    readNativeLog?: () => Promise<NativeLogEntry[]>
    consoleEntries?: () => ConsoleLogEntry[]
}) {
    const readNativeLog = context.readNativeLog ?? defaultNativeLog
    const consoleEntries = context.consoleEntries ?? (() => consoleLog.snapshot())
    return {
        async readAppLog(options?: unknown): Promise<AppLogAnswer | null> {
            const query = normalizeQuery(options)
            const { signal, dispose } = joinAbortSignals([context.lifetimeSignal, query.signal])
            try {
                throwIfAborted(signal)
                if (query.limit === 0) return { entries: [], truncated: false }
                const granted = await untilAborted(context.hasFetchLogsPermission(), signal)
                if (!granted) return null
                // The current millisecond can still gain entries, so they wait for the next call, as do
                // the entries written during the read. Entries more than a second past the read were
                // written before the clock was set back.
                const horizon = Date.now()
                const native = await untilAborted(readNativeLog(), signal)
                const merged = mergeAppLogs(native, consoleEntries())
                const ahead = Date.now() + 1_000
                const held = (entry: AppLogEntry) => entry.tsMs >= horizon && entry.tsMs < ahead
                return selectAppLogEntries(merged.filter((entry) => !held(entry) && matches(entry, query)), query)
            } finally {
                dispose()
            }
        },
    }
}

function normalizeQuery(options: unknown): AppLogQuery {
    if (options === undefined || options === null) options = {}
    if (!isPlainJsonObject(options)) {
        throw new TypeError('risunestReadAppLog options must be an object')
    }
    const input = options as Record<string, unknown>
    for (const key of Object.keys(input)) {
        if (!QUERY_KEYS.has(key)) throw new TypeError(`Unknown option: ${key}`)
    }
    const after = input.after
    if (after !== undefined && (typeof after !== 'number' || !Number.isFinite(after))) {
        throw new TypeError('after must be a finite number')
    }
    return {
        after: typeof after === 'number' ? after : null,
        levels: normalizeList(input.levels, 'levels', isConsoleLogLevel),
        sources: normalizeList(input.sources, 'sources', (value): value is string => typeof value === 'string'),
        limit: normalizeInteger(input.limit, 'limit', 0, APP_LOG_MAX_LIMIT, APP_LOG_DEFAULT_LIMIT),
        maxBytes: normalizeInteger(input.maxBytes, 'maxBytes', APP_LOG_MIN_MAX_BYTES, APP_LOG_MAX_MAX_BYTES, APP_LOG_DEFAULT_MAX_BYTES),
        signal: normalizeSignal(input.signal),
    }
}

function normalizeSignal(value: unknown): AbortSignal | null {
    if (value === undefined) return null
    if (!(value instanceof AbortSignal)) throw new TypeError('signal must be an AbortSignal')
    return value
}

function normalizeList<T>(value: unknown, name: string, accepts: (item: unknown) => item is T): ReadonlySet<T> | null {
    if (value === undefined) return null
    if (!Array.isArray(value) || value.length === 0 || !value.every(accepts)) {
        throw new TypeError(`${name} must be a non-empty array of ${name === 'levels' ? "'log', 'info', 'debug', 'warn' or 'error'" : 'strings'}`)
    }
    return new Set(value)
}

function normalizeInteger(value: unknown, name: string, min: number, max: number, fallback: number): number {
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
        throw new TypeError(`${name} must be an integer from ${min} to ${max}`)
    }
    return value
}

/**
 * Both logs as answer entries, oldest first; at the same time the error log comes first. Error log
 * entries of one millisecond get distinct times in log order, so a later call can resume between them.
 */
export function mergeAppLogs(native: readonly NativeLogEntry[], console: readonly ConsoleLogEntry[]): AppLogEntry[] {
    const entries: AppLogEntry[] = []
    let previous = Number.NaN
    let step = 0
    for (const entry of native) {
        const tsMs = Number(entry.tsMs)
        step = tsMs === previous ? step + 1 : 0
        previous = tsMs
        entries.push({ tsMs: tsMs + step * NATIVE_TIME_STEP, log: 'error', level: entry.level, source: entry.target, message: entry.message })
    }
    for (const entry of console) {
        entries.push({ tsMs: entry.tsMs, log: 'console', level: entry.level, source: entry.source, message: entry.message })
    }
    // Array.prototype.sort is stable, so each log keeps its own order within a millisecond.
    return entries.sort((left, right) => left.tsMs - right.tsMs)
}

function matches(entry: AppLogEntry, query: AppLogQuery): boolean {
    if (query.after !== null && !(entry.tsMs > query.after)) return false
    if (query.sources && !query.sources.has(entry.source)) return false
    if (query.levels) {
        const level = entry.level === 'panic' ? 'error' : entry.level
        if (!isConsoleLogLevel(level) || !query.levels.has(level)) return false
    }
    return true
}

const encoder = new TextEncoder()
const byteLength = (value: unknown) => encoder.encode(JSON.stringify(value)).length

/**
 * Without `after`, the newest entries that fit; with it, the oldest, never splitting a millisecond
 * so a later call with the last `tsMs` misses nothing. When nothing fits whole, the newest entry, or
 * the first millisecond after `after`, comes back with its messages cut, so a call always moves on.
 */
function selectAppLogEntries(entries: AppLogEntry[], query: AppLogQuery): AppLogAnswer {
    // The answer's own JSON around the entries, with `truncated` at its longer spelling.
    const frame = byteLength({ entries: [], truncated: false })
    let used = frame
    let count = 0
    const sizeOf = (group: AppLogEntry[]) =>
        group.reduce((total, entry, index) => total + byteLength(entry) + (count + index > 0 ? 1 : 0), 0)
    const take = (group: AppLogEntry[]) => {
        const size = sizeOf(group)
        if (count + group.length > query.limit || used + size > query.maxBytes) return false
        used += size
        count += group.length
        return true
    }
    if (query.after === null) {
        let start = entries.length
        while (start > 0 && take([entries[start - 1]])) start--
        if (start === entries.length && start > 0) {
            return { entries: cutMessages([entries[start - 1]], query.maxBytes - frame), truncated: start > 1 }
        }
        return { entries: entries.slice(start), truncated: start > 0 }
    }
    let end = 0
    while (end < entries.length) {
        let groupEnd = end + 1
        while (groupEnd < entries.length && entries[groupEnd].tsMs === entries[end].tsMs) groupEnd++
        if (!take(entries.slice(end, groupEnd))) {
            if (end > 0) break
            // The first millisecond comes back whole, past `limit` if it must, with its messages cut to fit.
            return { entries: cutMessages(entries.slice(0, groupEnd), query.maxBytes - frame), truncated: groupEnd < entries.length }
        }
        end = groupEnd
    }
    return { entries: entries.slice(0, end), truncated: end < entries.length }
}

/** The entries with their messages cut to share `budget` bytes of JSON, separators included. */
function cutMessages(group: AppLogEntry[], budget: number): AppLogEntry[] {
    const emptyQuotes = 2
    let spare = budget - group.reduce(
        (total, entry, index) => total + byteLength({ ...entry, message: '', partial: true }) + (index > 0 ? 1 : 0), 0)
    return group.map((entry, index) => {
        const share = Math.max(0, Math.floor(spare / (group.length - index)))
        const whole = byteLength(entry.message) - emptyQuotes
        if (whole <= share) {
            spare -= whole
            return entry
        }
        const message = cutToBytes(entry.message, share)
        spare -= byteLength(message) - emptyQuotes
        return { ...entry, message, partial: true }
    })
}

/** The longest start of `text` whose JSON string, quotes left out, takes at most `bytes` bytes. */
function cutToBytes(text: string, bytes: number): string {
    let low = 0
    let high = text.length
    while (low < high) {
        const middle = Math.ceil((low + high) / 2)
        if (byteLength(text.slice(0, middle)) - 2 <= bytes) low = middle
        else high = middle - 1
    }
    // Never end on half of a surrogate pair.
    const last = text.charCodeAt(low - 1)
    if (low > 0 && last >= 0xd800 && last <= 0xdbff) low--
    return text.slice(0, low)
}
