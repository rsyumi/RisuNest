import { invoke } from '@tauri-apps/api/core'
import { consoleLog, isConsoleLogLevel, type ConsoleLogEntry, type ConsoleLogLevel } from '../consoleLog'
import type { NativeLogEntry } from '../nativeLog'
import { isTauri } from '../platform'
import { isPlainJsonObject, throwIfAborted } from './risunestHostContext'
import type { RisunestScreenContext } from './risunestScreenContext'

// risunestReadAppLog: the error log and the console log of Settings, merged in time order.

export const APP_LOG_DEFAULT_LIMIT = 100
export const APP_LOG_MAX_LIMIT = 1_000
export const APP_LOG_DEFAULT_MAX_BYTES = 16 * 1024
export const APP_LOG_MIN_MAX_BYTES = 1024
export const APP_LOG_MAX_MAX_BYTES = 64 * 1024
// The native ring's capacity, so a read sees all of it.
const NATIVE_LOG_RING_ENTRIES = 1_000

export interface AppLogEntry {
    tsMs: number
    log: 'error' | 'console'
    level: string
    source: string
    message: string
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
            const checkAborted = () => {
                throwIfAborted(context.lifetimeSignal)
                if (query.signal) throwIfAborted(query.signal)
            }
            checkAborted()
            if (query.limit === 0) return { entries: [], truncated: false }
            const granted = await context.hasFetchLogsPermission()
            checkAborted()
            if (!granted) return null
            const native = await readNativeLog()
            checkAborted()
            const merged = mergeAppLogs(native, consoleEntries())
            return selectAppLogEntries(merged.filter((entry) => matches(entry, query)), query)
        },
    }
}

function normalizeQuery(options: unknown): AppLogQuery {
    if (options === undefined || options === null) options = {}
    if (!isPlainJsonObject(options)) {
        throw new TypeError('risunestReadAppLog options must be an object')
    }
    const input = options as Record<string, unknown>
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

/** Both logs as answer entries, oldest first; at the same millisecond the error log comes first. */
export function mergeAppLogs(native: readonly NativeLogEntry[], console: readonly ConsoleLogEntry[]): AppLogEntry[] {
    const entries: AppLogEntry[] = []
    for (const entry of native) {
        entries.push({ tsMs: Number(entry.tsMs), log: 'error', level: entry.level, source: entry.target, message: entry.message })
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
 * so a later call with the last `tsMs` misses nothing. Only a millisecond holding more entries than
 * fit at once is split.
 */
function selectAppLogEntries(entries: AppLogEntry[], query: AppLogQuery): AppLogAnswer {
    // The answer's own JSON around the entries, with `truncated` at its longer spelling.
    let used = byteLength({ entries: [], truncated: false })
    let count = 0
    const fits = (entry: AppLogEntry) => {
        const size = byteLength(entry) + (count > 0 ? 1 : 0)
        if (count >= query.limit || used + size > query.maxBytes) return false
        used += size
        count++
        return true
    }
    if (query.after === null) {
        let start = entries.length
        while (start > 0 && fits(entries[start - 1])) start--
        return { entries: entries.slice(start), truncated: start > 0 }
    }
    let end = 0
    while (end < entries.length) {
        let groupEnd = end + 1
        while (groupEnd < entries.length && entries[groupEnd].tsMs === entries[end].tsMs) groupEnd++
        let index = end
        while (index < groupEnd && fits(entries[index])) index++
        if (index < groupEnd) {
            // A later millisecond waits whole; the first one is split only because it can never fit.
            if (end === 0) end = index
            break
        }
        end = groupEnd
    }
    return { entries: entries.slice(0, end), truncated: end < entries.length }
}
